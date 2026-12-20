//! Problems found while decoding, parsing or validating a song.

use std::fmt;

/// How serious a [`Diagnostic`] is.
///
/// Ordered from least to most severe, so `severity >= Severity::Warning`
/// selects warnings and errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Severity {
    /// Purely informational (e.g. a deprecated header was understood and converted).
    Info,
    /// The file deviates from the specification but the song is still playable.
    Warning,
    /// The song cannot be played reliably. Any error makes
    /// [`ParsedSong::is_playable`](super::ParsedSong::is_playable) return `false`.
    Error,
}

/// Machine-readable category of a [`Diagnostic`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum DiagnosticKind {
    /// The bytes were not valid UTF-8, or the declared encoding was inconsistent.
    Encoding,
    /// A line could not be understood and was skipped.
    UnparsableLine,
    /// A required header (`#BPM`, `#TITLE`, `#ARTIST`, `#MP3`/`#AUDIO`) is missing.
    MissingRequiredHeader,
    /// A known header has a value that could not be interpreted; the raw
    /// header is kept in [`Headers::extra`](super::Headers::extra).
    InvalidHeaderValue,
    /// A header occurs more than once; the first occurrence wins and later ones
    /// are kept in [`Headers::extra`](super::Headers::extra).
    DuplicateHeader,
    /// A deprecated or legacy header or syntax was encountered.
    Deprecated,
    /// A header line appears after the body started.
    HeaderInBody,
    /// `#VERSION` names a major version this parser does not support (error),
    /// is a draft or abbreviated version (warning), or is not a format version
    /// at all, in which case the file is read as unversioned (warning).
    Version,
    /// The file has no `E` end marker.
    MissingEndMarker,
    /// A note type character other than `:`, `*`, `F`, `R`, `G` was replaced by freestyle.
    UnknownNoteType,
    /// A note has a negative duration (clamped to 0).
    NegativeDuration,
    /// A note has zero duration.
    ZeroDuration,
    /// A note or line break has a negative start beat.
    NegativeBeat,
    /// A note starts before the previous note of the same voice.
    NotesOutOfOrder,
    /// A note starts before the previous note of the same voice has ended.
    OverlappingNotes,
    /// A line break is badly placed (inside a note, before its own notes,
    /// after the next line starts, or repeated / without notes).
    MisplacedLineBreak,
    /// The song or one of its voices contains no notes.
    NoNotes,
    /// A voice marker (`P1`…`P9`) is malformed, or a duet voice lacks its `#Pn` name.
    Voice,
    /// A line type that is understood but not supported (e.g. legacy `B` variable-BPM lines).
    Unsupported,
    /// A file without voice markers whose notes restart once from near the
    /// beginning was split into two voices (an implicit duet whose `P1`/`P2`
    /// markers were lost).
    ImplicitDuet,
}

impl DiagnosticKind {
    /// Every kind, in declaration order.
    pub const ALL: [Self; 20] = [
        Self::Encoding,
        Self::UnparsableLine,
        Self::MissingRequiredHeader,
        Self::InvalidHeaderValue,
        Self::DuplicateHeader,
        Self::Deprecated,
        Self::HeaderInBody,
        Self::Version,
        Self::MissingEndMarker,
        Self::UnknownNoteType,
        Self::NegativeDuration,
        Self::ZeroDuration,
        Self::NegativeBeat,
        Self::NotesOutOfOrder,
        Self::OverlappingNotes,
        Self::MisplacedLineBreak,
        Self::NoNotes,
        Self::Voice,
        Self::Unsupported,
        Self::ImplicitDuet,
    ];

    /// Stable `snake_case` name, e.g. `"missing_end_marker"`. Suitable for
    /// APIs and databases; it never changes for an existing kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Encoding => "encoding",
            Self::UnparsableLine => "unparsable_line",
            Self::MissingRequiredHeader => "missing_required_header",
            Self::InvalidHeaderValue => "invalid_header_value",
            Self::DuplicateHeader => "duplicate_header",
            Self::Deprecated => "deprecated",
            Self::HeaderInBody => "header_in_body",
            Self::Version => "version",
            Self::MissingEndMarker => "missing_end_marker",
            Self::UnknownNoteType => "unknown_note_type",
            Self::NegativeDuration => "negative_duration",
            Self::ZeroDuration => "zero_duration",
            Self::NegativeBeat => "negative_beat",
            Self::NotesOutOfOrder => "notes_out_of_order",
            Self::OverlappingNotes => "overlapping_notes",
            Self::MisplacedLineBreak => "misplaced_line_break",
            Self::NoNotes => "no_notes",
            Self::Voice => "voice",
            Self::Unsupported => "unsupported",
            Self::ImplicitDuet => "implicit_duet",
        }
    }
}

impl fmt::Display for DiagnosticKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Error of [`DiagnosticKind::from_str`](std::str::FromStr::from_str): the
/// name is not one of [`DiagnosticKind::as_str`]'s.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnknownDiagnosticKind(pub String);

impl fmt::Display for UnknownDiagnosticKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "unknown diagnostic kind {:?}", self.0)
    }
}

impl std::error::Error for UnknownDiagnosticKind {}

impl std::str::FromStr for DiagnosticKind {
    type Err = UnknownDiagnosticKind;

    /// Parses a name produced by [`DiagnosticKind::as_str`] (exact match).
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::ALL
            .into_iter()
            .find(|k| k.as_str() == s)
            .ok_or_else(|| UnknownDiagnosticKind(s.to_owned()))
    }
}

impl Severity {
    /// Stable lowercase name: `"info"`, `"warning"` or `"error"`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warning => "warning",
            Self::Error => "error",
        }
    }
}

/// A single problem, with the 1-based source line when it is known.
#[derive(Clone, Debug, PartialEq)]
pub struct Diagnostic {
    /// 1-based line number in the decoded text, if the problem is tied to a line.
    pub line: Option<usize>,
    /// Severity.
    pub severity: Severity,
    /// Category.
    pub kind: DiagnosticKind,
    /// Human-readable English description.
    pub message: String,
}

impl Diagnostic {
    pub(crate) fn new(
        line: Option<usize>,
        severity: Severity,
        kind: DiagnosticKind,
        message: impl Into<String>,
    ) -> Self {
        Self {
            line,
            severity,
            kind,
            message: message.into(),
        }
    }
}

impl fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let sev = self.severity.as_str();
        match self.line {
            Some(l) => write!(f, "{sev} (line {l}): {}", self.message),
            None => write!(f, "{sev}: {}", self.message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Same rule the server used before `as_str` existed (Debug name in snake_case).
    fn camel_to_snake(s: &str) -> String {
        let mut out = String::new();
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

    #[test]
    fn kind_names_are_snake_case_debug_names_and_round_trip() {
        for k in DiagnosticKind::ALL {
            assert_eq!(k.as_str(), camel_to_snake(&format!("{k:?}")));
            assert_eq!(k.as_str().parse::<DiagnosticKind>(), Ok(k));
            assert_eq!(k.to_string(), k.as_str());
        }
        let mut names: Vec<_> = DiagnosticKind::ALL.iter().map(|k| k.as_str()).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), DiagnosticKind::ALL.len());
        assert!("MissingEndMarker".parse::<DiagnosticKind>().is_err());
        assert_eq!(Severity::Warning.as_str(), "warning");
    }
}
