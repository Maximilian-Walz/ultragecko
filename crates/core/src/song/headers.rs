//! Song header (`#KEY:VALUE`) model.

use std::collections::BTreeMap;
use std::fmt;

/// A `#VERSION` value (`major.minor.patch`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FormatVersion {
    /// Major version. 1 is the published specification; 2 is an unpublished draft.
    pub major: u32,
    /// Minor version (1.0.0, 1.1.0 and 1.2.0 share all semantics relevant here).
    pub minor: u32,
    /// Patch version (always 0 so far).
    pub patch: u32,
}

impl FormatVersion {
    /// Version 1.0.0.
    pub const V1_0_0: Self = Self {
        major: 1,
        minor: 0,
        patch: 0,
    };
    /// Version 1.1.0 (equivalent to 1.0.0 according to the specification).
    pub const V1_1_0: Self = Self {
        major: 1,
        minor: 1,
        patch: 0,
    };
    /// Version 1.2.0 (adds metadata headers such as `#AUDIOURL`; same units as 1.0.0).
    pub const V1_2_0: Self = Self {
        major: 1,
        minor: 2,
        patch: 0,
    };

    /// Parses `major.minor.patch`. Returns `None` for anything else.
    pub fn parse(s: &str) -> Option<Self> {
        let mut parts = s.trim().split('.');
        let mut next = || -> Option<u32> {
            let p = parts.next()?;
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            p.parse().ok()
        };
        let v = Self {
            major: next()?,
            minor: next()?,
            patch: next()?,
        };
        if parts.next().is_some() {
            None
        } else {
            Some(v)
        }
    }
}

impl fmt::Display for FormatVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Unit conventions of the time-valued headers, which depend on the format version.
///
/// | Header | `Legacy` (unversioned, 1.x) | `V2` (2.x draft) |
/// |---|---|---|
/// | `#BPM` | quarter beats: one beat = 60 / (BPM × 4) s | one beat = 60 / BPM s |
/// | `#GAP` | ms | ms |
/// | `#START` | seconds | ms |
/// | `#END` | ms | ms |
/// | `#PREVIEWSTART` | seconds | ms |
/// | `#VIDEOGAP` | seconds | ms |
/// | `#MEDLEYSTARTBEAT`/`#MEDLEYENDBEAT` | beats | beats (not in spec) |
/// | `#MEDLEYSTART`/`#MEDLEYEND` | ms (not in spec) | ms |
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TimeUnits {
    /// Unversioned files and every 1.x version.
    Legacy,
    /// Major version 2 (unpublished draft specification).
    V2,
}

/// All header values of a song.
///
/// Known headers are typed. Numeric time values are stored *as written* in the
/// file's units (see [`TimeUnits`]); use the `*_ms` helpers on
/// [`Song`](super::Song) to get milliseconds. Empty header values are treated
/// as absent, as the specification requires.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Headers {
    /// `#VERSION`; `None` for unversioned (legacy) files.
    pub version: Option<FormatVersion>,
    /// `#TITLE`.
    pub title: Option<String>,
    /// `#ARTIST`.
    pub artist: Option<String>,
    /// `#AUDIO` (1.0.0+, preferred over `#MP3`).
    pub audio: Option<String>,
    /// `#MP3` (legacy audio reference).
    pub mp3: Option<String>,
    /// `#BPM` as written (UltraStar BPM; see [`TimeUnits`]).
    pub bpm: Option<f64>,
    /// `#GAP` in milliseconds from audio start to beat 0.
    pub gap: Option<f64>,
    /// `#VIDEO`.
    pub video: Option<String>,
    /// `#VIDEOGAP` (seconds for legacy/1.x, ms for 2.x).
    pub video_gap: Option<f64>,
    /// `#COVER`.
    pub cover: Option<String>,
    /// `#BACKGROUND`.
    pub background: Option<String>,
    /// `#VOCALS` (a-cappella track).
    pub vocals: Option<String>,
    /// `#INSTRUMENTAL` (karaoke track).
    pub instrumental: Option<String>,
    /// `#START` (seconds for legacy/1.x, ms for 2.x).
    pub start: Option<f64>,
    /// `#END` (ms).
    pub end: Option<f64>,
    /// `#PREVIEWSTART` (seconds for legacy/1.x, ms for 2.x).
    pub preview_start: Option<f64>,
    /// `#MEDLEYSTARTBEAT` (beats).
    pub medley_start_beat: Option<i64>,
    /// `#MEDLEYENDBEAT` (beats).
    pub medley_end_beat: Option<i64>,
    /// `#MEDLEYSTART` (ms, 2.x).
    pub medley_start: Option<f64>,
    /// `#MEDLEYEND` (ms, 2.x).
    pub medley_end: Option<f64>,
    /// `#CALCMEDLEY`: `Some(false)` for `OFF`/`NO` (do not auto-detect a medley).
    pub calc_medley: Option<bool>,
    /// `#LANGUAGE`, comma-separated values.
    pub language: Vec<String>,
    /// `#GENRE`, comma-separated values.
    pub genre: Vec<String>,
    /// `#EDITION`, comma-separated values.
    pub edition: Vec<String>,
    /// `#CREATOR`, comma-separated values.
    pub creator: Vec<String>,
    /// `#TAGS`, comma-separated values.
    pub tags: Vec<String>,
    /// `#YEAR`.
    pub year: Option<i32>,
    /// Voice names from `#P1`…`#P9` (or legacy `#DUETSINGERP1`/`#DUETSINGERP2`), keyed by voice number.
    pub voice_names: BTreeMap<u8, String>,
    /// `#PROVIDEDBY`.
    pub provided_by: Option<String>,
    /// `#COMMENT`.
    pub comment: Option<String>,
    /// `#RENDITION`.
    pub rendition: Option<String>,
    /// `#AUDIOURL`.
    pub audio_url: Option<String>,
    /// `#VIDEOURL`.
    pub video_url: Option<String>,
    /// `#COVERURL`.
    pub cover_url: Option<String>,
    /// `#BACKGROUNDURL`.
    pub background_url: Option<String>,
    /// Unknown, application-specific, deprecated-but-unhandled, duplicate or
    /// unparsable headers, in file order, as `(UPPERCASE KEY, value)`.
    /// Written back unchanged after the known headers.
    pub extra: Vec<(String, String)>,
}

impl Headers {
    /// The unit conventions implied by `#VERSION`.
    pub fn time_units(&self) -> TimeUnits {
        match self.version {
            Some(v) if v.major >= 2 => TimeUnits::V2,
            _ => TimeUnits::Legacy,
        }
    }

    /// The audio file: `#AUDIO` if present, else `#MP3`.
    pub fn audio_file(&self) -> Option<&str> {
        self.audio.as_deref().or(self.mp3.as_deref())
    }

    /// Looks up an [`extra`](Self::extra) header by (case-insensitive) key; first match.
    pub fn extra_value(&self, key: &str) -> Option<&str> {
        self.extra
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.as_str())
    }
}

/// Parses a decimal header number, accepting `.` or `,` as decimal separator
/// and surrounding whitespace. Rejects NaN and infinities.
pub(crate) fn parse_decimal(s: &str) -> Option<f64> {
    let s = s.trim();
    if s.is_empty() || s.len() > 64 {
        return None;
    }
    let mut seen_sep = false;
    let mut normalized = String::with_capacity(s.len());
    for (i, c) in s.chars().enumerate() {
        match c {
            '0'..='9' => normalized.push(c),
            '-' | '+' if i == 0 => normalized.push(c),
            '.' | ',' if !seen_sep => {
                seen_sep = true;
                normalized.push('.');
            }
            _ => return None,
        }
    }
    let v: f64 = normalized.parse().ok()?;
    v.is_finite().then_some(v)
}

/// Splits a multi-value header on commas, trimming and dropping empty items.
pub(crate) fn split_multi(s: &str) -> Vec<String> {
    s.split(',')
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Formats a number for output: integers without fraction, otherwise the
/// shortest representation that round-trips, with `.` as separator.
pub(crate) fn format_number(v: f64) -> String {
    if v == 0.0 {
        return "0".into(); // also normalises -0
    }
    format!("{v}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_comma_and_point() {
        assert_eq!(parse_decimal("120,5"), Some(120.5));
        assert_eq!(parse_decimal(" 120.25 "), Some(120.25));
        assert_eq!(parse_decimal("-1,5"), Some(-1.5));
        assert_eq!(parse_decimal("300"), Some(300.0));
        assert_eq!(parse_decimal("1,2,3"), None);
        assert_eq!(parse_decimal("abc"), None);
        assert_eq!(parse_decimal(""), None);
        assert_eq!(parse_decimal("1e5"), None);
    }

    #[test]
    fn version_parse() {
        assert_eq!(FormatVersion::parse("1.1.0"), Some(FormatVersion::V1_1_0));
        assert_eq!(FormatVersion::parse("1.0"), None);
        assert_eq!(FormatVersion::parse("1.0.0.0"), None);
        assert_eq!(FormatVersion::parse("v1.0.0"), None);
        assert_eq!(FormatVersion::V1_2_0.to_string(), "1.2.0");
    }

    #[test]
    fn multi_values() {
        assert_eq!(
            split_multi(" Pop, Rock ,,Schlager"),
            vec!["Pop", "Rock", "Schlager"]
        );
    }

    #[test]
    fn number_format() {
        assert_eq!(format_number(120.0), "120");
        assert_eq!(format_number(120.5), "120.5");
        assert_eq!(format_number(-0.0), "0");
    }
}
