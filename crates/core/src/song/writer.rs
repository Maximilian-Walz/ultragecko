//! Serializer producing spec-conformant UTF-8 text.

use std::fmt::Write as _;

use super::headers::format_number;
use super::model::Song;
use super::parser::find_implicit_duet;

/// Removes line terminators that would break the line structure.
fn one_line(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
}

fn header(out: &mut String, key: &str, value: &str) {
    let value = one_line(value);
    let value = value.trim();
    if !value.is_empty() {
        let _ = writeln!(out, "#{key}:{value}");
    }
}

impl Song {
    /// Serializes the song as UTF-8 UltraStar text (no BOM, LF line endings).
    ///
    /// Known headers come first in a conventional order (`#VERSION` first),
    /// followed by [`Headers::extra`](super::Headers::extra) in their original
    /// order. Beats are always absolute (`#RELATIVE` is never written) and
    /// `#ENCODING` is dropped. Voice markers are written only for duets (or a
    /// single voice numbered other than 1, or one whose notes would otherwise
    /// be read as an implicit duet). Note text is written verbatim
    /// after exactly one space. A non-final line without
    /// [`break_beat`](super::Line::break_beat) gets a marker at its end beat;
    /// lines without notes are skipped.
    ///
    /// For any input `x`, `parse(serialize(parse(x)).song == parse(x).song`.
    pub fn to_txt(&self) -> String {
        let h = &self.headers;
        let mut out = String::new();
        if let Some(v) = h.version {
            header(&mut out, "VERSION", &v.to_string());
        }
        let opt = |out: &mut String, key: &str, v: &Option<String>| {
            if let Some(v) = v {
                header(out, key, v);
            }
        };
        let num = |out: &mut String, key: &str, v: Option<f64>| {
            if let Some(v) = v.filter(|v| v.is_finite()) {
                header(out, key, &format_number(v));
            }
        };
        let multi = |out: &mut String, key: &str, v: &[String]| {
            let joined = v
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", ");
            header(out, key, &joined);
        };
        opt(&mut out, "TITLE", &h.title);
        opt(&mut out, "ARTIST", &h.artist);
        opt(&mut out, "RENDITION", &h.rendition);
        multi(&mut out, "LANGUAGE", &h.language);
        multi(&mut out, "EDITION", &h.edition);
        multi(&mut out, "GENRE", &h.genre);
        multi(&mut out, "TAGS", &h.tags);
        if let Some(y) = h.year {
            header(&mut out, "YEAR", &y.to_string());
        }
        multi(&mut out, "CREATOR", &h.creator);
        opt(&mut out, "MP3", &h.mp3);
        opt(&mut out, "AUDIO", &h.audio);
        opt(&mut out, "AUDIOURL", &h.audio_url);
        opt(&mut out, "VOCALS", &h.vocals);
        opt(&mut out, "INSTRUMENTAL", &h.instrumental);
        opt(&mut out, "COVER", &h.cover);
        opt(&mut out, "COVERURL", &h.cover_url);
        opt(&mut out, "BACKGROUND", &h.background);
        opt(&mut out, "BACKGROUNDURL", &h.background_url);
        opt(&mut out, "VIDEO", &h.video);
        opt(&mut out, "VIDEOURL", &h.video_url);
        num(&mut out, "VIDEOGAP", h.video_gap);
        num(&mut out, "START", h.start);
        num(&mut out, "END", h.end);
        num(&mut out, "PREVIEWSTART", h.preview_start);
        if let Some(b) = h.medley_start_beat {
            header(&mut out, "MEDLEYSTARTBEAT", &b.to_string());
        }
        if let Some(b) = h.medley_end_beat {
            header(&mut out, "MEDLEYENDBEAT", &b.to_string());
        }
        num(&mut out, "MEDLEYSTART", h.medley_start);
        num(&mut out, "MEDLEYEND", h.medley_end);
        if let Some(c) = h.calc_medley {
            header(&mut out, "CALCMEDLEY", if c { "ON" } else { "OFF" });
        }
        num(&mut out, "BPM", h.bpm);
        num(&mut out, "GAP", h.gap);
        for (n, name) in &h.voice_names {
            header(&mut out, &format!("P{n}"), name);
        }
        opt(&mut out, "PROVIDEDBY", &h.provided_by);
        opt(&mut out, "COMMENT", &h.comment);
        for (k, v) in &h.extra {
            let key = one_line(k).replace(':', "").trim().to_ascii_uppercase();
            if !key.is_empty() {
                header(&mut out, &key, v);
            }
        }

        // An empty voice also needs its marker, or it would vanish on re-parse.
        let markers = self.voices.len() > 1
            || self
                .voices
                .iter()
                .any(|v| v.number != 1 || v.lines.iter().all(|l| l.notes.is_empty()))
            // A single voice whose notes restart like a duet without markers
            // must keep its explicit P1, or it would be split on re-parse.
            || self
                .voices
                .first()
                .is_some_and(|v| find_implicit_duet(&v.lines).is_some());
        for voice in &self.voices {
            if markers {
                let _ = writeln!(out, "P{}", voice.number);
            }
            let lines: Vec<_> = voice.lines.iter().filter(|l| !l.notes.is_empty()).collect();
            for (i, line) in lines.iter().enumerate() {
                for n in &line.notes {
                    let _ = writeln!(
                        out,
                        "{} {} {} {} {}",
                        n.kind.as_char(),
                        n.start_beat,
                        n.duration,
                        n.pitch,
                        one_line(&n.text)
                    );
                }
                let is_last = i + 1 == lines.len();
                match (line.break_beat, is_last) {
                    (Some(b), _) => {
                        let _ = writeln!(out, "- {b}");
                    }
                    (None, false) => {
                        let b = line.end_beat().unwrap_or_default();
                        let _ = writeln!(out, "- {b}");
                    }
                    (None, true) => {}
                }
            }
        }
        out.push_str("E\n");
        out
    }
}
