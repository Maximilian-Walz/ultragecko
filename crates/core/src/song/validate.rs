//! Semantic checks shared by the parser and by editors ([`Song::validate`]).

use super::diagnostics::{Diagnostic, DiagnosticKind as K, Severity};
use super::model::Song;

/// Source line numbers for notes and line breaks, indexed like `Song::voices`.
/// `None` for a voice whose structure no longer matches the file.
#[derive(Default)]
pub(crate) struct SourceMap {
    #[allow(clippy::type_complexity)]
    pub voices: Vec<Option<(Vec<Vec<usize>>, Vec<Option<usize>>)>>,
}

impl SourceMap {
    pub(crate) fn note(&self, v: usize, l: usize, n: usize) -> Option<usize> {
        self.voices.get(v)?.as_ref()?.0.get(l)?.get(n).copied()
    }
    pub(crate) fn brk(&self, v: usize, l: usize) -> Option<usize> {
        *self.voices.get(v)?.as_ref()?.1.get(l)?
    }
}

pub(crate) fn check(song: &Song, map: Option<&SourceMap>) -> Vec<Diagnostic> {
    let empty = SourceMap::default();
    let map = map.unwrap_or(&empty);
    let mut out = Vec::new();
    let mut push = |line: Option<usize>, sev, kind, msg: String| {
        out.push(Diagnostic::new(line, sev, kind, msg))
    };
    let h = &song.headers;

    match h.version {
        Some(v) if v.major == 2 => push(
            None,
            Severity::Warning,
            K::Version,
            format!("format version {v} is an unpublished draft; parsed with 2.x semantics"),
        ),
        Some(v) if v.major != 1 => push(
            None,
            Severity::Error,
            K::Version,
            format!("unsupported format version {v}"),
        ),
        Some(_) => {}
        None => {
            // Not a format version at all (e.g. a creator's own revision
            // note such as `1,00 (by Cuba)`): read the file as unversioned.
            // The raw value is kept in `extra` and written back unchanged.
            if let Some(raw) = h.extra_value("VERSION") {
                push(
                    None,
                    Severity::Warning,
                    K::Version,
                    format!(
                        "#VERSION:{raw} is not a format version (major.minor.patch); \
                         read as an unversioned legacy file"
                    ),
                );
            }
        }
    }
    match h.bpm {
        Some(b) if b.is_finite() && b > 0.0 => {}
        Some(b) => push(
            None,
            Severity::Error,
            K::InvalidHeaderValue,
            format!("invalid #BPM:{b}"),
        ),
        None => match h.extra_value("BPM") {
            Some(raw) => push(
                None,
                Severity::Error,
                K::InvalidHeaderValue,
                format!("invalid #BPM:{raw}"),
            ),
            None => push(
                None,
                Severity::Error,
                K::MissingRequiredHeader,
                "missing #BPM".into(),
            ),
        },
    }
    if let Some(g) = h.gap.filter(|g| !g.is_finite()) {
        push(
            None,
            Severity::Error,
            K::InvalidHeaderValue,
            format!("invalid #GAP:{g}"),
        );
    } else if h.gap.is_none()
        && let Some(raw) = h.extra_value("GAP")
    {
        push(
            None,
            Severity::Error,
            K::InvalidHeaderValue,
            format!("invalid #GAP:{raw}"),
        );
    }
    if h.audio_file().is_none() {
        push(
            None,
            Severity::Error,
            K::MissingRequiredHeader,
            "missing audio file (#AUDIO or #MP3)".into(),
        );
    }
    if h.title.is_none() {
        push(
            None,
            Severity::Warning,
            K::MissingRequiredHeader,
            "missing #TITLE".into(),
        );
    }
    if h.artist.is_none() {
        push(
            None,
            Severity::Warning,
            K::MissingRequiredHeader,
            "missing #ARTIST".into(),
        );
    }

    if song.note_count() == 0 {
        push(
            None,
            Severity::Error,
            K::NoNotes,
            "the song contains no notes".into(),
        );
        return out;
    }
    let duet = song.is_duet() || song.voices.iter().any(|v| v.number != 1);
    for (vi, voice) in song.voices.iter().enumerate() {
        let p = voice.number;
        if voice.notes().next().is_none() {
            push(
                None,
                Severity::Warning,
                K::NoNotes,
                format!("voice P{p} has no notes"),
            );
        }
        if duet && !h.voice_names.contains_key(&p) {
            push(
                None,
                Severity::Warning,
                K::Voice,
                format!("voice P{p} has no #P{p} name header"),
            );
        }
        let mut prev: Option<(i64, i64)> = None; // (start, end) of the previous note
        for (li, line) in voice.lines.iter().enumerate() {
            for (ni, note) in line.notes.iter().enumerate() {
                let at = map.note(vi, li, ni);
                if note.start_beat < 0 {
                    push(
                        at,
                        Severity::Warning,
                        K::NegativeBeat,
                        format!("P{p}: note starts at negative beat {}", note.start_beat),
                    );
                }
                if note.duration == 0 {
                    push(
                        at,
                        Severity::Warning,
                        K::ZeroDuration,
                        format!("P{p}: note at beat {} has zero duration", note.start_beat),
                    );
                } else if note.duration < 0 {
                    push(
                        at,
                        Severity::Error,
                        K::NegativeDuration,
                        format!(
                            "P{p}: note at beat {} has negative duration",
                            note.start_beat
                        ),
                    );
                }
                if let Some((ps, pe)) = prev {
                    if note.start_beat < ps {
                        push(
                            at,
                            Severity::Error,
                            K::NotesOutOfOrder,
                            format!(
                                "P{p}: note at beat {} starts before the previous note (beat {ps})",
                                note.start_beat
                            ),
                        );
                    } else if note.start_beat < pe {
                        push(
                            at,
                            Severity::Warning,
                            K::OverlappingNotes,
                            format!(
                                "P{p}: note at beat {} overlaps the previous note (ends at beat {pe})",
                                note.start_beat
                            ),
                        );
                    }
                }
                prev = Some((note.start_beat, note.end_beat()));
            }
            let (Some(b), Some(last)) = (line.break_beat, line.notes.last()) else {
                continue;
            };
            let at = map.brk(vi, li);
            if b < last.start_beat {
                push(
                    at,
                    Severity::Warning,
                    K::MisplacedLineBreak,
                    format!("P{p}: line break at beat {b} is before the last note of its line"),
                );
            } else if b < last.end_beat() {
                push(
                    at,
                    Severity::Warning,
                    K::MisplacedLineBreak,
                    format!("P{p}: line break at beat {b} is inside a note"),
                );
            }
            if let Some(next) = voice.lines.get(li + 1).and_then(|l| l.start_beat())
                && b > next
            {
                push(
                    at,
                    Severity::Warning,
                    K::MisplacedLineBreak,
                    format!(
                        "P{p}: line break at beat {b} is after the next line starts (beat {next})"
                    ),
                );
            }
        }
    }
    out
}

impl Song {
    /// Runs all semantic checks (required headers, version, note order,
    /// overlaps, durations, line breaks, voice names) without line numbers.
    /// Use after editing; parsing already includes these checks.
    pub fn validate(&self) -> Vec<Diagnostic> {
        check(self, None)
    }

    /// Strict verdict for an (edited) song: no [`Severity::Error`] in [`validate`](Self::validate).
    pub fn is_playable(&self) -> bool {
        !self
            .validate()
            .iter()
            .any(|d| d.severity == Severity::Error)
    }
}
