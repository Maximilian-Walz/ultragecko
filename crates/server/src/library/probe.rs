//! Cheap audio format sniffing for the library scan.
//!
//! Reads at most a few dozen KiB from the start of an audio file and names its
//! container/codec from magic bytes. The point is to flag files the game's
//! decoder (Chromium's FFmpeg build) cannot play *before* the user picks the
//! song: some `.mp3` files in the wild are MPEG-1/2 Layer II (`mp2`) or
//! Layer I audio, which Chromium does not decode at all. Nothing is decoded and
//! nothing is converted here.
//!
//! MPEG audio is only accepted after two consecutive frame headers line up,
//! so random `0xFFEx` bytes in a tag or in another container are not mistaken
//! for a frame.

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

/// Bytes read for sniffing (after skipping an ID3v2 tag).
const SNIFF_BYTES: usize = 64 * 1024;

/// Result of [`probe_audio`]: a short codec/container name (see
/// [`AudioProbe::codec`]) and whether the game can decode it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AudioProbe {
    /// `mp3`, `mp2`, `mp1`, `aac` (ADTS), `mp4`, `ogg`, `flac`, `wav`,
    /// `webm`, or `unknown`.
    pub codec: &'static str,
}

impl AudioProbe {
    /// True for formats Chromium cannot decode (MPEG Layer I/II).
    pub fn needs_conversion(&self) -> bool {
        needs_conversion(self.codec)
    }
}

/// Codecs the game's decoder cannot play; they need converting first.
pub fn needs_conversion(codec: &str) -> bool {
    matches!(codec, "mp1" | "mp2")
}

/// Sniffs the audio file at `path`.
pub fn probe_audio(path: &Path) -> std::io::Result<AudioProbe> {
    let mut f = File::open(path)?;
    let mut head = [0u8; 10];
    let n = read_up_to(&mut f, &mut head)?;
    let mut start = 0u64;
    if n == 10 && &head[..3] == b"ID3" {
        // ID3v2: 10-byte header, syncsafe size, optional 10-byte footer.
        let size = head[6..10]
            .iter()
            .fold(0u64, |acc, &b| (acc << 7) | u64::from(b & 0x7F));
        let footer = if head[5] & 0x10 != 0 { 10 } else { 0 };
        start = 10 + size + footer;
    }
    f.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; SNIFF_BYTES];
    let len = read_up_to(&mut f, &mut buf)?;
    buf.truncate(len);
    Ok(AudioProbe { codec: sniff(&buf) })
}

fn read_up_to(f: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match f.read(&mut buf[filled..])? {
            0 => break,
            n => filled += n,
        }
    }
    Ok(filled)
}

/// Names the format of `buf` (the file start after any ID3v2 tag).
pub fn sniff(buf: &[u8]) -> &'static str {
    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        return "mp4";
    }
    if buf.starts_with(b"OggS") {
        return "ogg";
    }
    if buf.starts_with(b"fLaC") {
        return "flac";
    }
    if buf.len() >= 12 && buf.starts_with(b"RIFF") && &buf[8..12] == b"WAVE" {
        return "wav";
    }
    if buf.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return "webm";
    }
    mpeg_audio(buf).unwrap_or("unknown")
}

/// Finds the first pair of consecutive MPEG audio (or ADTS) frame headers.
fn mpeg_audio(buf: &[u8]) -> Option<&'static str> {
    let mut i = 0;
    while i + 4 <= buf.len() {
        if buf[i] == 0xFF
            && buf[i + 1] & 0xE0 == 0xE0
            && let Some((codec, len)) = frame_header(&buf[i..])
        {
            match buf.get(i + len..i + len + 4) {
                // The next frame must start right after this one with the
                // same version and layer.
                Some(next) => {
                    if frame_header(next).is_some_and(|(c, _)| c == codec)
                        && next[1] & 0xFE == buf[i + 1] & 0xFE
                    {
                        return Some(codec);
                    }
                }
                // Too short to confirm (tiny file): trust one header.
                None if i + len >= buf.len() && i == 0 => return Some(codec),
                None => {}
            }
        }
        i += 1;
    }
    None
}

/// Parses a 4-byte MPEG audio or ADTS header: `(codec, frame length)`.
fn frame_header(h: &[u8]) -> Option<(&'static str, usize)> {
    if h.len() < 4 || h[0] != 0xFF || h[1] & 0xE0 != 0xE0 {
        return None;
    }
    let version = (h[1] >> 3) & 0b11; // 0 = MPEG 2.5, 1 = reserved, 2 = MPEG 2, 3 = MPEG 1
    let layer = (h[1] >> 1) & 0b11; // 1 = III, 2 = II, 3 = I; 0 = ADTS (AAC)
    if layer == 0 {
        // ADTS: 12 sync bits (so the version field reads 2 or 3), layer 00;
        // frame length is 13 bits spanning bytes 3..6.
        if h[1] & 0xF0 != 0xF0 || h.len() < 6 {
            return None;
        }
        let len =
            (usize::from(h[3] & 0x03) << 11) | (usize::from(h[4]) << 3) | usize::from(h[5] >> 5);
        return (len >= 7).then_some(("aac", len));
    }
    if version == 1 {
        return None;
    }
    let bitrate_idx = usize::from(h[2] >> 4);
    let sr_idx = usize::from((h[2] >> 2) & 0b11);
    if bitrate_idx == 0 || bitrate_idx == 15 || sr_idx == 3 {
        return None; // free format / invalid
    }
    let padding = usize::from((h[2] >> 1) & 1);
    const MPEG1: [[u32; 15]; 3] = [
        [
            0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448,
        ], // I
        [
            0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
        ], // II
        [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ], // III
    ];
    const MPEG2_L1: [u32; 15] = [
        0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256,
    ];
    const MPEG2_L23: [u32; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    let layer_ix = match layer {
        3 => 0, // Layer I
        2 => 1, // Layer II
        _ => 2, // Layer III
    };
    let kbps = if version == 3 {
        MPEG1[layer_ix][bitrate_idx]
    } else if layer_ix == 0 {
        MPEG2_L1[bitrate_idx]
    } else {
        MPEG2_L23[bitrate_idx]
    };
    let sample_rate = [
        [11025, 12000, 8000],
        [0, 0, 0],
        [22050, 24000, 16000],
        [44100, 48000, 32000],
    ][usize::from(version)][sr_idx];
    let bps = kbps as usize * 1000;
    let len = match layer_ix {
        0 => (12 * bps / sample_rate + padding) * 4,
        1 => 144 * bps / sample_rate + padding,
        _ if version == 3 => 144 * bps / sample_rate + padding,
        _ => 72 * bps / sample_rate + padding,
    };
    let codec = ["mp1", "mp2", "mp3"][layer_ix];
    (len >= 4).then_some((codec, len))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two frames of silence-ish payload behind a valid header.
    fn frames(header: [u8; 4], len: usize, count: usize) -> Vec<u8> {
        let mut out = Vec::new();
        for _ in 0..count {
            out.extend_from_slice(&header);
            out.resize(out.len() + len - 4, 0x55);
        }
        out
    }

    #[test]
    fn mpeg_layers() {
        // MPEG-1 Layer III, 128 kbps, 44.1 kHz: 417 bytes per frame.
        assert_eq!(sniff(&frames([0xFF, 0xFB, 0x90, 0x00], 417, 3)), "mp3");
        // MPEG-1 Layer II, 224 kbps, 44.1 kHz (the header of the library's
        // undecodable .mp3 files): 144 * 224000 / 44100 = 731 bytes per frame.
        assert_eq!(sniff(&frames([0xFF, 0xFD, 0xB0, 0x00], 731, 3)), "mp2");
        // MPEG-2 Layer III, 64 kbps, 22.05 kHz: 72 * 64000 / 22050 = 208.
        assert_eq!(sniff(&frames([0xFF, 0xF3, 0x80, 0x00], 208, 3)), "mp3");
        // A lone sync word followed by garbage is not a frame.
        let mut junk = vec![0u8; 2000];
        junk[100] = 0xFF;
        junk[101] = 0xFB;
        junk[102] = 0x90;
        assert_eq!(sniff(&junk), "unknown");
        // Leading junk before the first frame is skipped.
        let mut padded = vec![0u8; 37];
        padded.extend(frames([0xFF, 0xFD, 0xB0, 0x00], 731, 2));
        assert_eq!(sniff(&padded), "mp2");
    }

    #[test]
    fn containers() {
        assert_eq!(sniff(b"\0\0\0\x20ftypM4A \0\0\0\0"), "mp4");
        assert_eq!(sniff(b"OggS\0\x02"), "ogg");
        assert_eq!(sniff(b"fLaC\0\0\0\x22"), "flac");
        assert_eq!(sniff(b"RIFF\x24\0\0\0WAVEfmt "), "wav");
        assert_eq!(sniff(&[0x1A, 0x45, 0xDF, 0xA3, 0x9F]), "webm");
        assert_eq!(sniff(b"audio"), "unknown");
        assert!(needs_conversion("mp2") && needs_conversion("mp1"));
        assert!(!needs_conversion("mp3") && !needs_conversion("unknown"));
    }

    #[test]
    fn id3_tag_is_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.mp3");
        let mut bytes = b"ID3\x04\x00\x00\x00\x00\x01\x00".to_vec(); // 128-byte tag
        bytes.resize(10 + 128, 0xFF); // tag body full of 0xFF must not confuse the sniffer
        bytes.extend(frames([0xFF, 0xFD, 0xB0, 0x00], 731, 2));
        std::fs::write(&path, bytes).unwrap();
        let p = probe_audio(&path).unwrap();
        assert_eq!(p.codec, "mp2");
        assert!(p.needs_conversion());
    }
}
