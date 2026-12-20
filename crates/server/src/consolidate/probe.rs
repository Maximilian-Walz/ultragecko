//! File hashing and media probing (ffprobe), cached across runs in the plan
//! directory (`cache/files.jsonl`, keyed by path, size and mtime).

use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::model::{FileStamp, MediaFacts, Playability};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Entry {
    path: PathBuf,
    size: u64,
    mtime_ns: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    facts: Option<MediaFacts>,
}

/// Cache of hashes and probe results.
pub struct Cache {
    map: Mutex<HashMap<PathBuf, Entry>>,
    out: Mutex<Option<BufWriter<File>>>,
}

pub fn stamp_of(meta: &std::fs::Metadata) -> FileStamp {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i64);
    FileStamp {
        size: meta.len(),
        mtime_ns,
    }
}

impl Cache {
    /// Opens (or creates) the cache file. `None` path: memory only.
    pub fn open(path: Option<&Path>) -> anyhow::Result<Self> {
        let mut map = HashMap::new();
        let mut out = None;
        if let Some(path) = path {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            if let Ok(f) = File::open(path) {
                for line in BufReader::new(f).lines() {
                    let Ok(line) = line else { break };
                    if let Ok(e) = serde_json::from_str::<Entry>(&line) {
                        let slot: &mut Entry = map.entry(e.path.clone()).or_default();
                        if slot.size != e.size || slot.mtime_ns != e.mtime_ns {
                            *slot = e;
                        } else {
                            if e.sha256.is_some() {
                                slot.sha256 = e.sha256;
                            }
                            if e.facts.is_some() {
                                slot.facts = e.facts;
                            }
                        }
                    }
                }
            }
            let f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)?;
            out = Some(BufWriter::new(f));
        }
        Ok(Self {
            map: Mutex::new(map),
            out: Mutex::new(out),
        })
    }

    fn get(&self, path: &Path, stamp: &FileStamp) -> Option<Entry> {
        let map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.get(path)
            .filter(|e| e.size == stamp.size && e.mtime_ns == stamp.mtime_ns)
            .cloned()
    }

    fn put(&self, e: Entry) {
        if let Some(out) = self.out.lock().unwrap_or_else(|e| e.into_inner()).as_mut()
            && let Ok(line) = serde_json::to_string(&e)
        {
            let _ = writeln!(out, "{line}");
        }
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        let slot = map.entry(e.path.clone()).or_default();
        if slot.size != e.size || slot.mtime_ns != e.mtime_ns {
            *slot = e;
        } else {
            if e.sha256.is_some() {
                slot.sha256 = e.sha256;
            }
            if e.facts.is_some() {
                slot.facts = e.facts;
            }
        }
    }

    pub fn flush(&self) {
        if let Some(out) = self.out.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            let _ = out.flush();
        }
    }

    /// SHA-256 of the file (cached).
    pub fn sha256(&self, path: &Path, stamp: &FileStamp) -> std::io::Result<String> {
        if let Some(h) = self.get(path, stamp).and_then(|e| e.sha256) {
            return Ok(h);
        }
        let h = hash_file(path)?;
        self.put(Entry {
            path: path.to_path_buf(),
            size: stamp.size,
            mtime_ns: stamp.mtime_ns,
            sha256: Some(h.clone()),
            facts: None,
        });
        Ok(h)
    }

    /// ffprobe facts (cached). `tail` also decodes the last seconds to find
    /// truncated files.
    pub fn facts(&self, path: &Path, stamp: &FileStamp, tail: bool) -> MediaFacts {
        if let Some(f) = self.get(path, stamp).and_then(|e| e.facts) {
            return f;
        }
        let mut f = ffprobe(path);
        if tail
            && f.error.is_none()
            && f.tail_error.is_none()
            && (f.video_codec.is_some() || f.audio_codec.is_some())
        {
            f.tail_error = tail_check(path);
        }
        self.put(Entry {
            path: path.to_path_buf(),
            size: stamp.size,
            mtime_ns: stamp.mtime_ns,
            sha256: None,
            facts: Some(f.clone()),
        });
        f
    }
}

/// SHA-256 of a file as lowercase hex.
pub fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut f = File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

fn num<T: std::str::FromStr>(v: &serde_json::Value) -> Option<T> {
    match v {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.to_string().parse().ok(),
        _ => None,
    }
}

/// Runs ffprobe and extracts the facts.
pub fn ffprobe(path: &Path) -> MediaFacts {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .output();
    let out = match out {
        Ok(o) => o,
        Err(e) => {
            return MediaFacts {
                error: Some(format!("cannot run ffprobe: {e}")),
                ..Default::default()
            };
        }
    };
    let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let format = &json["format"];
    let mut f = MediaFacts {
        container: format["format_name"].as_str().unwrap_or("").to_string(),
        duration_s: num(&format["duration"]),
        bit_rate: num(&format["bit_rate"]),
        ..Default::default()
    };
    if let Some(streams) = json["streams"].as_array() {
        for s in streams {
            let attached = s["disposition"]["attached_pic"].as_i64() == Some(1);
            match s["codec_type"].as_str() {
                Some("video") if !attached && f.video_codec.is_none() => {
                    f.video_codec = s["codec_name"].as_str().map(str::to_owned);
                    f.width = s["width"].as_u64().map(|v| v as u32);
                    f.height = s["height"].as_u64().map(|v| v as u32);
                    f.interlaced =
                        matches!(s["field_order"].as_str(), Some("tt" | "bb" | "tb" | "bt"));
                }
                Some("audio") if f.audio_codec.is_none() => {
                    f.audio_codec = s["codec_name"].as_str().map(str::to_owned);
                    f.audio_bit_rate = num(&s["bit_rate"]);
                }
                _ => {}
            }
        }
    }
    // A file shorter than its own header says (e.g. a VBR MP3 whose Xing
    // header counts all frames, cut off by an interrupted copy).
    let size: Option<f64> = num(&format["size"]);
    if let (Some(size), Some(rate), Some(dur)) =
        (size, f.audio_bit_rate.or(f.bit_rate), f.duration_s)
    {
        let expected = rate as f64 * dur / 8.0;
        if f.container == "mp3" && expected > 64_000.0 && size < expected * 0.9 {
            f.tail_error = Some(format!(
                "file is {:.0}% of the size its header implies ({size:.0} of {expected:.0} bytes)",
                size * 100.0 / expected
            ));
        }
    }
    if !out.status.success() || (f.container.is_empty() && !stderr.is_empty()) {
        f.error = Some(if stderr.is_empty() {
            "ffprobe failed".into()
        } else {
            stderr.lines().last().unwrap_or("").to_string()
        });
    }
    f
}

/// Decodes the last 3 seconds; returns the first error lines, if any.
fn tail_check(path: &Path) -> Option<String> {
    let out = Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-hide_banner",
            "-v",
            "error",
            "-sseof",
            "-3",
            "-i",
        ])
        .arg(path)
        .args(["-map", "0:v:0?", "-map", "0:a:0?", "-f", "null", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .output()
        .ok()?;
    let err = String::from_utf8_lossy(&out.stderr);
    let lines: Vec<&str> = err.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.is_empty() && out.status.success() {
        None
    } else {
        Some(
            lines
                .iter()
                .take(3)
                .copied()
                .collect::<Vec<_>>()
                .join(" | "),
        )
    }
}

/// A strong sign that the file was cut off: shorter than its own header
/// says (see [`ffprobe`]).
pub fn truncation(f: &MediaFacts) -> Option<&str> {
    f.tail_error
        .as_deref()
        .filter(|e| e.starts_with("file is "))
}

/// Decoder messages from decoding the last seconds (weak signal).
pub fn decode_warnings(f: &MediaFacts) -> Option<&str> {
    f.tail_error
        .as_deref()
        .filter(|e| !e.starts_with("file is "))
}

/// Media that cannot be trusted to be complete.
pub fn incomplete(f: &MediaFacts) -> bool {
    f.error.is_some() || truncation(f).is_some()
}

/// Lossless audio codecs.
pub fn is_lossless(codec: &str) -> bool {
    codec == "flac" || codec.starts_with("pcm_") || codec == "alac"
}

/// Whether Chromium can play an audio file with these facts.
pub fn audio_playability(f: &MediaFacts) -> Playability {
    if f.error.is_some() {
        return Playability::None;
    }
    let Some(codec) = f.audio_codec.as_deref() else {
        return Playability::None;
    };
    let container_ok = [
        "mp3", "mp4", "mov", "m4a", "ogg", "webm", "matroska", "flac", "wav", "aac",
    ]
    .iter()
    .any(|c| f.container.split(',').any(|x| x == *c));
    let codec_ok =
        matches!(codec, "mp3" | "aac" | "vorbis" | "opus" | "flac") || codec.starts_with("pcm_");
    if container_ok && codec_ok {
        Playability::Playable
    } else {
        Playability::NeedsConversion
    }
}

/// Whether Chromium can play a video file with these facts.
pub fn video_playability(f: &MediaFacts) -> Playability {
    if f.error.is_some() {
        return Playability::None;
    }
    let Some(codec) = f.video_codec.as_deref() else {
        return Playability::None;
    };
    if is_image_codec(codec) {
        return Playability::None;
    }
    let container_ok = ["mp4", "mov", "webm", "matroska"]
        .iter()
        .any(|c| f.container.split(',').any(|x| x == *c));
    let codec_ok = matches!(codec, "h264" | "vp8" | "vp9" | "av1");
    if container_ok && codec_ok {
        Playability::Playable
    } else {
        Playability::NeedsConversion
    }
}

/// Whether the video stream can be copied into MP4 without re-encoding.
pub fn video_remuxable(f: &MediaFacts) -> bool {
    matches!(f.video_codec.as_deref(), Some("h264"))
}

pub fn is_image_codec(codec: &str) -> bool {
    matches!(codec, "mjpeg" | "png" | "bmp" | "gif" | "webp" | "tiff")
}

/// File extensions treated as media for probing.
pub fn media_kind_of_ext(ext: &str) -> Option<&'static str> {
    let e = ext.to_ascii_lowercase();
    Some(match e.as_str() {
        "mp3" | "ogg" | "opus" | "m4a" | "aac" | "flac" | "wav" | "wma" | "mp2" => "audio",
        "mp4" | "m4v" | "avi" | "mkv" | "webm" | "mpg" | "mpeg" | "flv" | "wmv" | "mov"
        | "divx" | "ts" | "vob" | "3gp" => "video",
        "jpg" | "jpeg" | "png" | "bmp" | "gif" | "webp" => "image",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(container: &str, v: Option<&str>, a: Option<&str>) -> MediaFacts {
        MediaFacts {
            container: container.into(),
            video_codec: v.map(Into::into),
            audio_codec: a.map(Into::into),
            ..Default::default()
        }
    }

    #[test]
    fn playability() {
        use Playability::{NeedsConversion, Playable};
        assert_eq!(
            audio_playability(&facts("mp3", None, Some("mp3"))),
            Playable
        );
        assert_eq!(
            audio_playability(&facts("mp3", None, Some("mp2"))),
            NeedsConversion
        );
        assert_eq!(
            audio_playability(&facts("ogg", None, Some("vorbis"))),
            Playable
        );
        assert_eq!(
            audio_playability(&facts("asf", None, Some("wmav2"))),
            NeedsConversion
        );
        assert_eq!(
            video_playability(&facts("mov,mp4,m4a,3gp,3g2,mj2", Some("h264"), Some("aac"))),
            Playable
        );
        assert_eq!(
            video_playability(&facts("avi", Some("mpeg4"), None)),
            NeedsConversion
        );
        assert_eq!(
            video_playability(&facts("avi", Some("h264"), None)),
            NeedsConversion
        );
        assert_eq!(
            video_playability(&facts("matroska,webm", Some("vp9"), None)),
            Playable
        );
        assert_eq!(
            video_playability(&facts("mov,mp4", Some("hevc"), None)),
            NeedsConversion
        );
        assert_eq!(
            video_playability(&facts("mpeg", Some("mpeg1video"), None)),
            NeedsConversion
        );
        let mut broken = facts("mov,mp4", Some("h264"), None);
        broken.error = Some("moov atom not found".into());
        assert_eq!(video_playability(&broken), Playability::None);
    }
}
