//! Loudness of song audio files, so the game can play every song at about
//! the same volume.
//!
//! The file is decoded in full with pure-Rust decoders (Symphonia for MP3,
//! AAC-LC, Vorbis, FLAC and PCM in MP3, ADTS, MP4/M4A, Ogg, WebM/Matroska,
//! FLAC and WAV containers; `symphonia-opus` for Opus; `aac-decoder` for
//! HE-AAC, which Symphonia's AAC decoder refuses) and measured with the
//! `ebur128` crate:
//!
//! - **Integrated loudness** per ITU-R BS.1770-4 / EBU R128 (K-weighted,
//!   400 ms blocks, absolute gate at −70 LUFS, relative gate at −10 LU), in
//!   LUFS. A mono file counts as dual mono (both speakers play it, as the
//!   browser does), so it measures 3 dB louder than BS.1770's single channel.
//! - **True peak** (4× oversampled, the R128 peak measure) in dBTP over all
//!   channels: the browser resamples to the output rate, which reconstructs
//!   peaks between samples, so the true peak is what a gain must keep below
//!   full scale.
//!
//! Tags (ReplayGain, R128_TRACK_GAIN, iTunes Sound Check) are ignored: the
//! measurement is authoritative and the same for every format.

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::OnceLock,
};

use ebur128::{Channel, EbuR128, Mode};
use symphonia::core::{
    codecs::{
        CodecParameters,
        audio::{AudioDecoder, AudioDecoderOptions, well_known::CODEC_ID_AAC},
        registry::CodecRegistry,
    },
    errors::Error as SymError,
    formats::{FormatOptions, FormatReader, TrackType, probe::Hint},
    io::{MediaSourceStream, MediaSourceStreamOptions, ReadOnlySource},
    meta::MetadataOptions,
};

/// A measured audio file.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Loudness {
    /// Integrated loudness, LUFS.
    pub lufs: f64,
    /// True peak over all channels, dBTP (may be above 0 for clipped masters).
    pub peak_db: f64,
    /// How long the file plays; `None` when it was not decoded to its end
    /// or too much of it is damaged to tell.
    pub audio_ms: Option<f64>,
}

/// Result of [`measure`].
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Measured(Loudness),
    /// Decoded, but below the absolute gate throughout (silence) or shorter
    /// than one 400 ms block: there is no loudness to even out.
    Silent,
    /// No decoder for this container or codec.
    Unsupported(String),
    /// The file could not be read or decoded.
    Failed(String),
    /// `keep_going` returned `false`.
    Stopped,
}

impl Outcome {
    /// Short name stored in the index (`media.loudness_note`); `None` when measured.
    pub fn note(&self) -> Option<&'static str> {
        match self {
            Self::Measured(_) => None,
            Self::Silent => Some("silent"),
            Self::Unsupported(_) => Some("unsupported"),
            Self::Failed(_) => Some("failed"),
            Self::Stopped => Some("stopped"),
        }
    }
}

/// Audio beyond this length is not measured (a song is a few minutes; this
/// bounds the work for a mislabelled hour-long file). The loudness of the
/// first 20 minutes stands for the whole.
const MAX_SECONDS: u64 = 20 * 60;
/// `keep_going` is asked about this often (seconds of decoded audio).
const CHECK_EVERY_SECONDS: u64 = 2;
/// More undecodable packets than this in a row end the decoding.
const MAX_BAD_PACKETS: u32 = 64;
/// A file whose decoding breaks off (a damaged stretch the decoder cannot
/// resynchronise after) is measured up to there if it got this far.
const MIN_PARTIAL_SECONDS: u64 = 30;
/// More packets than this left out (about half a second): the length is unknown.
const MAX_BAD_FOR_LENGTH: u32 = 20;

fn codecs() -> &'static CodecRegistry {
    static REGISTRY: OnceLock<CodecRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let mut r = CodecRegistry::new();
        symphonia::default::register_enabled_codecs(&mut r);
        r.register_audio_decoder::<symphonia_opus::OpusDecoder>();
        r
    })
}

/// Symphonia's decoder for the track, or for AAC it refuses (HE-AAC, more
/// than two channels) the `aac-decoder` one.
fn make_decoder(
    params: &symphonia::core::codecs::audio::AudioCodecParameters,
) -> Result<Box<dyn AudioDecoder>, SymError> {
    let opts = AudioDecoderOptions::default();
    match codecs().make_audio_decoder(params, &opts) {
        Ok(d) => Ok(d),
        Err(e) if params.codec == CODEC_ID_AAC => {
            if let Ok(d) = aac_decoder_symphonia::AacDecoder::try_new(params, &opts) {
                return Ok(Box::new(d));
            }
            // An AudioSpecificConfig cut short after its last field (seen in
            // DASH-style MP4 files; ffmpeg reads them): the missing bits are
            // flags that are 0 in such files.
            let mut padded = params.clone();
            if let Some(extra) = &mut padded.extra_data {
                let mut v = extra.to_vec();
                v.extend_from_slice(&[0, 0]);
                *extra = v.into_boxed_slice();
            }
            aac_decoder_symphonia::AacDecoder::try_new(&padded, &opts)
                .map(|d| Box::new(d) as Box<dyn AudioDecoder>)
                .map_err(|_| e)
        }
        Err(e) => Err(e),
    }
}

/// Measures the audio file at `path`. `keep_going` is called every couple of
/// seconds of decoded audio (it may block, to pause the measurement); when it
/// returns `false` the measurement stops with [`Outcome::Stopped`].
pub fn measure(path: &Path, keep_going: &mut dyn FnMut() -> bool) -> Outcome {
    let first = measure_opened(open_probed(path), keep_going);
    // An MP3 whose ID3v2 tag the probe trips over (seen: a tag the probe
    // reads as another format, or not at all): MPEG audio after the tag.
    if matches!(first, Outcome::Unsupported(_) | Outcome::Failed(_))
        && let Some(start) = id3v2_end(path)
    {
        let again = measure_opened(open_mpeg_after(path, start), keep_going);
        if matches!(
            again,
            Outcome::Measured(_) | Outcome::Silent | Outcome::Stopped
        ) {
            return again;
        }
    }
    first
}

type Opened = Result<Box<dyn FormatReader>, Outcome>;

/// The container reader Symphonia's probe picks for the file.
fn open_probed(path: &Path) -> Opened {
    let file = File::open(path).map_err(|e| Outcome::Failed(format!("cannot open: {e}")))?;
    let mss = MediaSourceStream::new(Box::new(file), MediaSourceStreamOptions::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| match e {
            SymError::Unsupported(what) => Outcome::Unsupported(what.to_string()),
            e => Outcome::Failed(format!("reading the container: {e}")),
        })
}

/// The MPEG audio reader on the file from byte `start` on.
fn open_mpeg_after(path: &Path, start: u64) -> Opened {
    let mut file = File::open(path).map_err(|e| Outcome::Failed(format!("cannot open: {e}")))?;
    file.seek(SeekFrom::Start(start))
        .map_err(|e| Outcome::Failed(format!("cannot read: {e}")))?;
    let mss = MediaSourceStream::new(
        Box::new(ReadOnlySource::new(file)),
        MediaSourceStreamOptions::default(),
    );
    symphonia::default::formats::MpaReader::try_new(mss, FormatOptions::default())
        .map(|r| Box::new(r) as Box<dyn FormatReader>)
        .map_err(|e| Outcome::Unsupported(format!("not MPEG audio after the ID3 tag: {e}")))
}

/// Where an ID3v2 tag at the start of the file ends, if there is one.
fn id3v2_end(path: &Path) -> Option<u64> {
    let mut head = [0u8; 10];
    File::open(path).ok()?.read_exact(&mut head).ok()?;
    if &head[..3] != b"ID3" {
        return None;
    }
    let size = head[6..10]
        .iter()
        .fold(0u64, |acc, &b| (acc << 7) | u64::from(b & 0x7F));
    Some(10 + size + if head[5] & 0x10 != 0 { 10 } else { 0 })
}

fn measure_opened(opened: Opened, keep_going: &mut dyn FnMut() -> bool) -> Outcome {
    let mut format = match opened {
        Ok(f) => f,
        Err(outcome) => return outcome,
    };
    let Some(track) = format.first_track_known_codec(TrackType::Audio) else {
        return Outcome::Unsupported("no audio track with a known codec".into());
    };
    let track_id = track.id;
    let Some(CodecParameters::Audio(params)) = &track.codec_params else {
        return Outcome::Unsupported("no audio track".into());
    };
    let mut decoder = match make_decoder(params) {
        Ok(d) => d,
        Err(SymError::Unsupported(what)) => return Outcome::Unsupported(what.to_string()),
        Err(e) => return Outcome::Failed(format!("starting the decoder: {e}")),
    };

    let mut meter: Option<(EbuR128, u32, u32)> = None; // (meter, channels, rate)
    let mut samples: Vec<f32> = Vec::new();
    let mut frames: u64 = 0;
    let mut next_check: u64 = 0;
    let mut bad_in_a_row = 0u32;
    let mut bad = 0u32;
    let mut to_end = false;
    // Enough decoded to stand for the file when the rest is damaged?
    let enough = |meter: &Option<(EbuR128, u32, u32)>, frames: u64| {
        meter
            .as_ref()
            .is_some_and(|(_, _, rate)| frames >= MIN_PARTIAL_SECONDS * u64::from(*rate))
    };
    loop {
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => {
                to_end = true;
                break;
            }
            // A truncated file: measure what is there.
            Err(SymError::IoError(_)) if meter.is_some() => break,
            Err(SymError::ResetRequired) => break,
            Err(_) if enough(&meter, frames) => break,
            Err(e) => return Outcome::Failed(format!("reading the audio: {e}")),
        };
        if packet.track_id != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => {
                bad_in_a_row = 0;
                d
            }
            Err(SymError::DecodeError(e)) => {
                // Players skip a corrupt frame; so does the measurement.
                bad_in_a_row += 1;
                bad += 1;
                if bad_in_a_row > MAX_BAD_PACKETS {
                    if enough(&meter, frames) {
                        break;
                    }
                    return Outcome::Failed(format!("decoding the audio: {e}"));
                }
                continue;
            }
            Err(SymError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) if enough(&meter, frames) => break,
            Err(SymError::Unsupported(what)) => return Outcome::Unsupported(what.to_string()),
            Err(e) => return Outcome::Failed(format!("decoding the audio: {e}")),
        };
        let n = decoded.frames();
        if n == 0 {
            continue;
        }
        let channels = decoded.spec().channels().count() as u32;
        let rate = decoded.spec().rate();
        let (m, _, _) = match &mut meter {
            Some((m, c, r)) if *c == channels && *r == rate => meter.as_mut().expect("set"),
            Some(_) => {
                return Outcome::Unsupported("the audio format changes within the file".into());
            }
            None => {
                let mut m = match EbuR128::new(channels, rate, Mode::I | Mode::TRUE_PEAK) {
                    Ok(m) => m,
                    Err(e) => {
                        return Outcome::Unsupported(format!(
                            "{channels} channels at {rate} Hz: {e}"
                        ));
                    }
                };
                if channels == 1 {
                    let _ = m.set_channel(0, Channel::DualMono);
                }
                meter.insert((m, channels, rate))
            }
        };
        decoded.copy_to_vec_interleaved(&mut samples);
        if let Err(e) = m.add_frames_f32(&samples) {
            return Outcome::Failed(format!("measuring: {e}"));
        }
        frames += n as u64;
        if frames >= next_check {
            if !keep_going() {
                return Outcome::Stopped;
            }
            next_check = frames + CHECK_EVERY_SECONDS * u64::from(rate);
        }
        if frames >= MAX_SECONDS * u64::from(rate) {
            break;
        }
    }
    let Some((m, channels, rate)) = meter else {
        return Outcome::Failed("no audio decoded".into());
    };
    let lufs = match m.loudness_global() {
        Ok(l) if l.is_finite() => l,
        Ok(_) => return Outcome::Silent,
        Err(e) => return Outcome::Failed(format!("measuring: {e}")),
    };
    let peak = (0..channels)
        .filter_map(|c| m.true_peak(c).ok())
        .fold(0.0f64, f64::max);
    if peak <= 0.0 {
        return Outcome::Silent;
    }
    Outcome::Measured(Loudness {
        lufs,
        peak_db: 20.0 * peak.log10(),
        audio_ms: (to_end && bad <= MAX_BAD_FOR_LENGTH)
            .then(|| frames as f64 * 1000.0 / f64::from(rate)),
    })
}

/// Lowers the calling thread's scheduling priority, for background passes
/// (Linux: nice 10 for this thread only; Windows: lowest thread priority;
/// elsewhere nothing, the pass is bounded by its thread count alone).
pub(crate) fn lower_thread_priority() {
    #[cfg(target_os = "linux")]
    // SAFETY: plain syscalls on the calling thread; failure only leaves the
    // priority as it was. On Linux the nice value is per thread.
    unsafe {
        let tid = libc::gettid();
        let _ = libc::setpriority(libc::PRIO_PROCESS, tid as libc::id_t, 10);
    }
    #[cfg(windows)]
    // SAFETY: GetCurrentThread returns a pseudo handle valid on this thread.
    unsafe {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_LOWEST,
        };
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_LOWEST);
    }
}

/// Hands memory freed by a background pass (decode buffers, images) back to
/// the system (glibc: `malloc_trim`; elsewhere nothing). Called when a
/// loudness or thumbnail pass ends, so the server's resident memory does
/// not stay at the passes' peak for the rest of the session.
pub(crate) fn release_free_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: malloc_trim only returns free heap pages to the kernel; it is
    // thread-safe and has no preconditions.
    unsafe {
        let _ = libc::malloc_trim(0);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Writes a 16-bit PCM WAV file of `channels` channels at `rate` Hz.
    pub(crate) fn write_wav(path: &Path, rate: u32, channels: u16, samples: &[f32]) {
        let data_len = (samples.len() * 2) as u32;
        let mut b = Vec::with_capacity(44 + data_len as usize);
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data_len).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&channels.to_le_bytes());
        b.extend_from_slice(&rate.to_le_bytes());
        b.extend_from_slice(&(rate * u32::from(channels) * 2).to_le_bytes());
        b.extend_from_slice(&(channels * 2).to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data_len.to_le_bytes());
        for s in samples {
            b.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
        }
        std::fs::write(path, b).unwrap();
    }

    /// Interleaved sine of `amplitude` (full scale 1.0) in every channel.
    pub(crate) fn sine(
        rate: u32,
        channels: u16,
        freq: f64,
        amplitude: f64,
        seconds: f64,
    ) -> Vec<f32> {
        let n = (f64::from(rate) * seconds) as usize;
        let mut out = Vec::with_capacity(n * usize::from(channels));
        for i in 0..n {
            let v = (amplitude
                * (2.0 * std::f64::consts::PI * freq * i as f64 / f64::from(rate)).sin())
                as f32;
            for _ in 0..channels {
                out.push(v);
            }
        }
        out
    }

    fn measured(path: &Path) -> Loudness {
        match measure(path, &mut || true) {
            Outcome::Measured(l) => l,
            other => panic!("{}: {other:?}", path.display()),
        }
    }

    fn db(x: f64) -> f64 {
        10f64.powf(x / 20.0)
    }

    /// BS.1770: a 997 Hz sine of peak A dBFS in both channels has a mean
    /// square of A − 3.01 dB per channel, A dB summed over the two; the
    /// K-filter's +0.69 dB at 997 Hz cancels the −0.691 offset, so it reads
    /// A LUFS. A mono file counts as dual mono, so it reads the same.
    #[test]
    fn sine_levels_and_formats() {
        let dir = tempfile::tempdir().unwrap();
        for (rate, channels, level) in [
            (48_000, 2, -20.0),
            (44_100, 2, -20.0),
            (44_100, 2, -6.0),
            (48_000, 1, -23.0),
            (44_100, 1, -12.0),
        ] {
            let path = dir.path().join(format!("s{rate}-{channels}-{level}.wav"));
            write_wav(
                &path,
                rate,
                channels,
                &sine(rate, channels, 997.0, db(level), 10.0),
            );
            let l = measured(&path);
            assert!(
                (l.lufs - level).abs() < 0.1,
                "{rate} Hz, {channels} ch, {level} dBFS: {} LUFS",
                l.lufs
            );
            assert!((l.peak_db - level).abs() < 0.2, "peak {}", l.peak_db);
        }
    }

    #[test]
    fn silence_and_short_files() {
        let dir = tempfile::tempdir().unwrap();
        let silent = dir.path().join("silent.wav");
        write_wav(&silent, 44_100, 2, &vec![0.0; 44_100 * 2 * 3]);
        assert_eq!(measure(&silent, &mut || true), Outcome::Silent);
        // 0.2 s: shorter than one 400 ms gating block.
        let short = dir.path().join("short.wav");
        write_wav(&short, 44_100, 2, &sine(44_100, 2, 997.0, 0.5, 0.2));
        assert_eq!(measure(&short, &mut || true), Outcome::Silent);
        // Just over one block measures.
        let block = dir.path().join("block.wav");
        write_wav(&block, 48_000, 2, &sine(48_000, 2, 997.0, db(-20.0), 0.5));
        assert!((measured(&block).lufs + 20.0).abs() < 0.2);
    }

    #[test]
    fn unreadable_and_unknown_files() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            measure(&dir.path().join("missing.mp3"), &mut || true),
            Outcome::Failed(_)
        ));
        let junk = dir.path().join("junk.mp3");
        std::fs::write(&junk, vec![0x42u8; 50_000]).unwrap();
        assert!(matches!(
            measure(&junk, &mut || true),
            Outcome::Unsupported(_) | Outcome::Failed(_)
        ));
    }

    /// Every container/codec the game meets, encoded by ffmpeg from a WAV of
    /// a known level: each decodes and measures within 0.3 LU of the source
    /// (the true peak within 1.5 dB: lossy coding moves the peaks).
    /// Skipped (with a note) where ffmpeg is not installed: the game does not
    /// need it, only this test's fixtures do. HE-AAC has no encoder in stock
    /// ffmpeg; it was checked against ffmpeg's meter on real files
    /// (`docs/performance.md`).
    #[test]
    fn decodes_each_format() {
        let ffmpeg = |args: &[&str]| {
            std::process::Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error", "-y"])
                .args(args)
                .stdout(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
        };
        if ffmpeg(&["-version"]).is_err() {
            eprintln!("decodes_each_format: ffmpeg not installed; skipped");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src.wav");
        write_wav(&src, 44_100, 2, &sine(44_100, 2, 997.0, db(-18.0), 6.0));
        let src_s = src.to_str().unwrap();
        let cases: &[(&str, &[&str], Option<&str>)] = &[
            ("a.mp3", &["-c:a", "libmp3lame", "-b:a", "192k"], None),
            ("a.m4a", &["-c:a", "aac", "-b:a", "160k"], None),
            // AAC in an .mp3-named MP4 with a video track (as some songs have).
            (
                "v.mp4",
                &["-c:a", "aac", "-b:a", "160k", "-c:v", "mpeg4", "-shortest"],
                Some("color=c=black:s=64x64:r=10"),
            ),
            ("a.ogg", &["-c:a", "libvorbis", "-q:a", "5"], None),
            ("a.opus", &["-c:a", "libopus", "-b:a", "128k"], None),
            ("a.webm", &["-c:a", "libopus", "-b:a", "128k"], None),
            ("a.flac", &["-c:a", "flac"], None),
        ];
        for (name, codec, video) in cases {
            let out = dir.path().join(name);
            let mut args: Vec<&str> = vec!["-i", src_s];
            if let Some(v) = video {
                args.extend(["-f", "lavfi", "-i", v, "-map", "0:a", "-map", "1:v"]);
            }
            args.extend(codec.iter().copied());
            args.push(out.to_str().unwrap());
            assert!(ffmpeg(&args).unwrap(), "ffmpeg could not make {name}");
            let l = measured(&out);
            assert!((l.lufs + 18.0).abs() < 0.3, "{name}: {} LUFS", l.lufs);
            // Lossy codecs overshoot a little at the peaks.
            assert!((l.peak_db + 18.0).abs() < 1.5, "{name}: peak {}", l.peak_db);
        }
        // MP3 inside a RIFF/WAVE file: no decoder, so not measured (the song
        // plays at its own level).
        let mp3wav = dir.path().join("mp3.wav");
        assert!(ffmpeg(&["-i", src_s, "-c:a", "libmp3lame", mp3wav.to_str().unwrap()]).unwrap());
        assert!(matches!(
            measure(&mp3wav, &mut || true),
            Outcome::Unsupported(_)
        ));
    }

    #[test]
    fn stops_when_asked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("long.wav");
        write_wav(&path, 44_100, 2, &sine(44_100, 2, 440.0, 0.3, 10.0));
        let mut calls = 0;
        let outcome = measure(&path, &mut || {
            calls += 1;
            calls < 2
        });
        assert_eq!(outcome, Outcome::Stopped);
        assert_eq!(calls, 2);
    }
}
