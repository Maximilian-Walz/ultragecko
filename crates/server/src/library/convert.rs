//! Conversions from `ultragecko_core::song` types to API JSON types.

use ultragecko_core::song::{
    Diagnostic, DiagnosticKind, Headers, NoteKind, Severity, Song, TextEncoding, TimeUnits,
};

use crate::api::types::{
    Chart, DiagnosticJson, HeadersJson, LineJson, NoteJson, TimeRangeJson, VoiceJson,
};

/// `snake_case` name of a diagnostic kind. Core's `DiagnosticKind` is
/// `#[non_exhaustive]` and has no string form, so this derives one from
/// the `Debug` name (`MissingEndMarker` → `missing_end_marker`), which also
/// covers kinds added to core later.
pub fn kind_str(kind: DiagnosticKind) -> String {
    camel_to_snake(&format!("{kind:?}"))
}

fn camel_to_snake(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for (i, c) in s.chars().enumerate() {
        if c.is_ascii_uppercase() {
            if i > 0 {
                out.push('_');
            }
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

pub fn severity_str(s: Severity) -> &'static str {
    match s {
        Severity::Info => "info",
        Severity::Warning => "warning",
        Severity::Error => "error",
    }
}

pub fn encoding_str(e: TextEncoding) -> &'static str {
    match e {
        TextEncoding::Utf8 => "utf8",
        TextEncoding::Utf8Bom => "utf8_bom",
        TextEncoding::Utf16Le => "utf16_le",
        TextEncoding::Utf16Be => "utf16_be",
        TextEncoding::Windows1252 => "windows1252",
        TextEncoding::Windows1250 => "windows1250",
    }
}

pub fn diagnostic_json(d: &Diagnostic) -> DiagnosticJson {
    DiagnosticJson {
        line: d.line,
        severity: severity_str(d.severity).to_string(),
        kind: kind_str(d.kind),
        message: d.message.clone(),
    }
}

fn note_kind_str(k: NoteKind) -> &'static str {
    match k {
        NoteKind::Normal => "normal",
        NoteKind::Golden => "golden",
        NoteKind::Freestyle => "freestyle",
        NoteKind::Rap => "rap",
        NoteKind::RapGolden => "rap_golden",
    }
}

pub fn headers_json(h: &Headers) -> HeadersJson {
    HeadersJson {
        title: h.title.clone(),
        artist: h.artist.clone(),
        audio: h.audio.clone(),
        mp3: h.mp3.clone(),
        bpm: h.bpm,
        gap: h.gap,
        video: h.video.clone(),
        video_gap: h.video_gap,
        cover: h.cover.clone(),
        background: h.background.clone(),
        vocals: h.vocals.clone(),
        instrumental: h.instrumental.clone(),
        start: h.start,
        end: h.end,
        preview_start: h.preview_start,
        medley_start_beat: h.medley_start_beat,
        medley_end_beat: h.medley_end_beat,
        medley_start: h.medley_start,
        medley_end: h.medley_end,
        calc_medley: h.calc_medley,
        language: h.language.clone(),
        genre: h.genre.clone(),
        edition: h.edition.clone(),
        creator: h.creator.clone(),
        tags: h.tags.clone(),
        year: h.year,
        voice_names: h.voice_names.clone(),
        provided_by: h.provided_by.clone(),
        comment: h.comment.clone(),
        rendition: h.rendition.clone(),
        audio_url: h.audio_url.clone(),
        video_url: h.video_url.clone(),
        cover_url: h.cover_url.clone(),
        background_url: h.background_url.clone(),
        extra: h.extra.clone(),
    }
}

/// Finite values only (JSON has no NaN/inf).
fn finite(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite())
}

/// The playable chart with beats and precomputed millisecond times.
pub fn chart(song: &Song) -> Chart {
    let timing = song.timing();
    let ms = |beat: i64| finite(timing.map(|t| t.beat_to_ms(beat as f64)));
    let voices = song
        .voices
        .iter()
        .map(|v| VoiceJson {
            number: v.number,
            name: song.voice_name(v.number).map(str::to_owned),
            lines: v
                .lines
                .iter()
                .filter_map(|line| {
                    let start_beat = line.start_beat()?;
                    let end_beat = line.end_beat()?;
                    Some(LineJson {
                        start_beat,
                        end_beat,
                        start_ms: ms(start_beat),
                        end_ms: ms(end_beat),
                        break_beat: line.break_beat,
                        break_ms: line.break_beat.and_then(ms),
                        text: line.text(),
                        notes: line
                            .notes
                            .iter()
                            .map(|n| NoteJson {
                                kind: note_kind_str(n.kind).to_string(),
                                start_beat: n.start_beat,
                                duration: n.duration,
                                pitch: n.pitch,
                                midi: n.midi_note(),
                                text: n.text.clone(),
                                start_ms: ms(n.start_beat),
                                end_ms: ms(n.end_beat()),
                            })
                            .collect(),
                    })
                })
                .collect(),
        })
        .collect();
    let range = |r: ultragecko_core::song::TimeRange| {
        (r.start_ms.is_finite() && r.end_ms.is_finite()).then_some(TimeRangeJson {
            start_ms: r.start_ms,
            end_ms: r.end_ms,
        })
    };
    Chart {
        time_units: match song.headers.time_units() {
            TimeUnits::Legacy => "legacy",
            TimeUnits::V2 => "v2",
        }
        .to_string(),
        bpm: finite(song.headers.bpm),
        ms_per_beat: finite(timing.map(|t| t.ms_per_beat())),
        gap_ms: finite(timing.map(|t| t.gap_ms())),
        start_ms: finite(song.start_ms()),
        end_ms: finite(song.end_ms()),
        video_gap_ms: finite(song.video_gap_ms()),
        preview_start_ms: finite(song.preview_start_ms()),
        medley: song.medley_range_ms().and_then(range),
        notes_range: song.notes_range_ms().and_then(range),
        voices,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snake_names() {
        assert_eq!(
            kind_str(DiagnosticKind::MissingEndMarker),
            "missing_end_marker"
        );
        assert_eq!(kind_str(DiagnosticKind::Voice), "voice");
    }
}
