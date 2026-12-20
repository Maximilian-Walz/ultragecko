//! Tolerant UltraStar `.txt` parser.

use std::collections::{BTreeMap, BTreeSet};

use super::diagnostics::{Diagnostic, DiagnosticKind as K, Severity};
use super::encoding::{self, TextEncoding};
use super::headers::{FormatVersion, Headers, parse_decimal, split_multi};
use super::model::{Line, Note, NoteKind, Song, Voice};
use super::validate::{SourceMap, check};

/// The outcome of parsing: the song plus everything noticed on the way.
#[derive(Clone, Debug, PartialEq)]
pub struct ParsedSong {
    /// The song model (as complete as the input allowed).
    pub song: Song,
    /// Diagnostics from decoding, parsing and validation, roughly in file order.
    pub diagnostics: Vec<Diagnostic>,
    /// The detected text encoding.
    pub encoding: TextEncoding,
}

impl ParsedSong {
    /// Strict verdict: `true` when no diagnostic has [`Severity::Error`].
    pub fn is_playable(&self) -> bool {
        !self
            .diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error)
    }

    /// Diagnostics with severity [`Severity::Error`].
    pub fn errors(&self) -> impl Iterator<Item = &Diagnostic> {
        self.diagnostics
            .iter()
            .filter(|d| d.severity == Severity::Error)
    }

    /// Diagnostics with severity [`Severity::Warning`].
    pub fn warnings(&self) -> impl Iterator<Item = &Diagnostic> {
        self.diagnostics
            .iter()
            .filter(|d| d.severity == Severity::Warning)
    }
}

/// Parses the raw bytes of a song file (any supported encoding, see
/// [`encoding::decode`]). Never panics; problems are reported as diagnostics.
pub fn parse(bytes: &[u8]) -> ParsedSong {
    parse_decoded(bytes).0
}

/// Like [`parse`], but also returns the decoded text (BOM removed) that the
/// diagnostics' line numbers refer to, so callers that need the text too
/// (hashing, display, raw download) do not have to decode a second time.
/// The text is exactly [`decode`](encoding::decode)`(bytes).text`.
pub fn parse_decoded(bytes: &[u8]) -> (ParsedSong, String) {
    let decoded = encoding::decode(bytes);
    let mut parsed = parse_text(&decoded.text);
    let mut diagnostics = decoded.diagnostics;
    diagnostics.append(&mut parsed.diagnostics);
    let parsed = ParsedSong {
        song: parsed.song,
        diagnostics,
        encoding: decoded.encoding,
    };
    (parsed, decoded.text)
}

/// Parses already-decoded text. A leading BOM character is ignored.
/// `#ENCODING` headers have no effect here.
pub fn parse_str(text: &str) -> ParsedSong {
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    parse_text(text)
}

/// Splits on CRLF, CR and LF; yields 1-based line numbers.
fn split_lines(text: &str) -> impl Iterator<Item = (usize, &str)> {
    let mut rest = text;
    let mut no = 0usize;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        no += 1;
        let (line, next) = match rest.find(['\r', '\n']) {
            Some(i) => {
                let skip = if rest[i..].starts_with("\r\n") { 2 } else { 1 };
                (&rest[..i], &rest[i + skip..])
            }
            None => (rest, ""),
        };
        rest = next;
        Some((no, line))
    })
}

struct VoiceBuild {
    /// The last line is the one currently being filled.
    lines: Vec<Line>,
    note_lines: Vec<Vec<usize>>,
    break_lines: Vec<Option<usize>>,
    /// Relative-mode offset.
    rel: i64,
}

impl VoiceBuild {
    fn new() -> Self {
        Self {
            lines: vec![Line::default()],
            note_lines: vec![Vec::new()],
            break_lines: vec![None],
            rel: 0,
        }
    }
}

struct Parser {
    headers: Headers,
    diags: Vec<Diagnostic>,
    seen: BTreeSet<&'static str>,
    legacy_duet_names: Vec<(u8, String)>,
    relative: bool,
    body_started: bool,
    voices: BTreeMap<u8, VoiceBuild>,
    current_voice: u8,
    /// A `P` voice marker line was seen (valid or not).
    saw_voice_marker: bool,
}

/// Beats the parser accepts (and therefore may produce): the `i32` range.
/// Computed beats (relative mode, implicit break positions) outside it are
/// rejected so that serialized output always parses back identically.
fn in_beat_range(beat: i64) -> bool {
    i32::try_from(beat).is_ok()
}

/// Reads an optionally signed integer that fits in `i32`; returns it and the rest.
fn take_int(s: &str) -> Option<(i32, &str)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    if matches!(bytes.first(), Some(b'-' | b'+')) {
        i = 1;
    }
    let digits_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return None;
    }
    let v = s[..i].parse::<i32>().ok()?;
    Some((v, &s[i..]))
}

/// Strips one or more whitespace characters; `None` if there are none.
fn take_ws(s: &str) -> Option<&str> {
    let t = s.trim_start();
    (t.len() < s.len()).then_some(t)
}

/// Parses `<start> <duration> <pitch> <text>` (after the note type).
/// Returns the numbers, the text and whether the text was missing entirely.
fn parse_note_fields(s: &str) -> Option<(i32, i32, i32, &str, bool)> {
    let s = s.trim_start();
    let (start, s) = take_int(s)?;
    let (dur, s) = take_int(take_ws(s)?)?;
    let (pitch, s) = take_int(take_ws(s)?)?;
    let mut chars = s.chars();
    match chars.next() {
        None => Some((start, dur, pitch, "", true)),
        // exactly one separator; everything else (including spaces) is text
        Some(c) if c.is_whitespace() => Some((start, dur, pitch, chars.as_str(), false)),
        Some(_) => None,
    }
}

fn parse_lenient_version(v: &str) -> Option<FormatVersion> {
    let mut parts = v.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(FormatVersion {
        major,
        minor,
        patch: 0,
    })
}

fn parse_bool(v: &str) -> Option<bool> {
    match v.to_ascii_uppercase().as_str() {
        "ON" | "YES" | "TRUE" => Some(true),
        "OFF" | "NO" | "FALSE" => Some(false),
        _ => None,
    }
}

impl Parser {
    fn diag(&mut self, line: usize, sev: Severity, kind: K, msg: impl Into<String>) {
        self.diags.push(Diagnostic::new(Some(line), sev, kind, msg));
    }

    fn keep_extra(&mut self, key: &str, value: &str) {
        self.headers.extra.push((key.to_owned(), value.to_owned()));
    }

    /// Records that a typed header was set; `false` (and the raw header kept)
    /// if it had been set before.
    fn first_time(&mut self, no: usize, key: &'static str, value: &str) -> bool {
        if self.seen.insert(key) {
            return true;
        }
        self.diag(
            no,
            Severity::Warning,
            K::DuplicateHeader,
            format!("duplicate #{key}; the first occurrence is used"),
        );
        self.keep_extra(key, value);
        false
    }

    fn header_line(&mut self, no: usize, line: &str) {
        let rest = &line.trim_start()[1..];
        let Some(colon) = rest.find(':') else {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                "header line without ':' ignored",
            );
            return;
        };
        let key = rest[..colon].trim().to_ascii_uppercase();
        let value = rest[colon + 1..].trim();
        if key.is_empty() {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                "header line without a key ignored",
            );
            return;
        }
        if self.body_started {
            self.diag(
                no,
                Severity::Warning,
                K::HeaderInBody,
                format!("#{key} appears after the notes started"),
            );
        }
        if value.is_empty() {
            return; // an empty value is equivalent to an absent header
        }
        self.apply_header(no, &key, value);
    }

    fn set_string(&mut self, no: usize, key: &'static str, value: &str) {
        if !self.first_time(no, key, value) {
            return;
        }
        let h = &mut self.headers;
        let slot = match key {
            "TITLE" => &mut h.title,
            "ARTIST" => &mut h.artist,
            "AUDIO" => &mut h.audio,
            "MP3" => &mut h.mp3,
            "VIDEO" => &mut h.video,
            "COVER" => &mut h.cover,
            "BACKGROUND" => &mut h.background,
            "VOCALS" => &mut h.vocals,
            "INSTRUMENTAL" => &mut h.instrumental,
            "PROVIDEDBY" => &mut h.provided_by,
            "COMMENT" => &mut h.comment,
            "RENDITION" => &mut h.rendition,
            "AUDIOURL" => &mut h.audio_url,
            "VIDEOURL" => &mut h.video_url,
            "COVERURL" => &mut h.cover_url,
            "BACKGROUNDURL" => &mut h.background_url,
            _ => unreachable!("set_string called with non-string key"),
        };
        *slot = Some(value.to_owned());
    }

    fn set_decimal(&mut self, no: usize, key: &'static str, value: &str) {
        let parsed = parse_decimal(value).filter(|v| key != "BPM" || *v > 0.0);
        let Some(v) = parsed else {
            // BPM and GAP problems are reported (as errors) by validation.
            if key != "BPM" && key != "GAP" {
                self.diag(
                    no,
                    Severity::Warning,
                    K::InvalidHeaderValue,
                    format!("invalid number in #{key}:{value}; kept as raw header"),
                );
            }
            self.keep_extra(key, value);
            return;
        };
        if !self.first_time(no, key, value) {
            return;
        }
        let h = &mut self.headers;
        let slot = match key {
            "BPM" => &mut h.bpm,
            "GAP" => &mut h.gap,
            "VIDEOGAP" => &mut h.video_gap,
            "START" => &mut h.start,
            "END" => &mut h.end,
            "PREVIEWSTART" => &mut h.preview_start,
            "MEDLEYSTART" => &mut h.medley_start,
            "MEDLEYEND" => &mut h.medley_end,
            _ => unreachable!("set_decimal called with non-decimal key"),
        };
        *slot = Some(v);
    }

    fn set_multi(&mut self, no: usize, key: &'static str, value: &str) {
        let values = split_multi(value);
        if values.is_empty() || !self.first_time(no, key, value) {
            return;
        }
        let h = &mut self.headers;
        let slot = match key {
            "LANGUAGE" => &mut h.language,
            "GENRE" => &mut h.genre,
            "EDITION" => &mut h.edition,
            "CREATOR" => &mut h.creator,
            "TAGS" => &mut h.tags,
            _ => unreachable!("set_multi called with non-multi key"),
        };
        *slot = values;
    }

    fn apply_header(&mut self, no: usize, key: &str, value: &str) {
        match key {
            "VERSION" => {
                let v = FormatVersion::parse(value).or_else(|| {
                    let lenient = parse_lenient_version(value);
                    if lenient.is_some() {
                        self.diag(
                            no,
                            Severity::Warning,
                            K::Version,
                            format!("#VERSION:{value} should be major.minor.patch"),
                        );
                    }
                    lenient
                });
                match v {
                    // invalid values are reported by validation
                    None => self.keep_extra("VERSION", value),
                    Some(v) => {
                        if self.first_time(no, "VERSION", value) {
                            self.headers.version = Some(v);
                        }
                    }
                }
            }
            "TITLE" => self.set_string(no, "TITLE", value),
            "ARTIST" => self.set_string(no, "ARTIST", value),
            "AUDIO" => self.set_string(no, "AUDIO", value),
            "MP3" => self.set_string(no, "MP3", value),
            "VIDEO" => self.set_string(no, "VIDEO", value),
            "COVER" => self.set_string(no, "COVER", value),
            "BACKGROUND" => self.set_string(no, "BACKGROUND", value),
            "VOCALS" => self.set_string(no, "VOCALS", value),
            "INSTRUMENTAL" => self.set_string(no, "INSTRUMENTAL", value),
            "PROVIDEDBY" => self.set_string(no, "PROVIDEDBY", value),
            "COMMENT" => self.set_string(no, "COMMENT", value),
            "RENDITION" => self.set_string(no, "RENDITION", value),
            "AUDIOURL" => self.set_string(no, "AUDIOURL", value),
            "VIDEOURL" => self.set_string(no, "VIDEOURL", value),
            "COVERURL" => self.set_string(no, "COVERURL", value),
            "BACKGROUNDURL" => self.set_string(no, "BACKGROUNDURL", value),
            "BPM" => self.set_decimal(no, "BPM", value),
            "GAP" => self.set_decimal(no, "GAP", value),
            "VIDEOGAP" => self.set_decimal(no, "VIDEOGAP", value),
            "START" => self.set_decimal(no, "START", value),
            "END" => self.set_decimal(no, "END", value),
            "PREVIEWSTART" => self.set_decimal(no, "PREVIEWSTART", value),
            "MEDLEYSTART" => self.set_decimal(no, "MEDLEYSTART", value),
            "MEDLEYEND" => self.set_decimal(no, "MEDLEYEND", value),
            "LANGUAGE" => self.set_multi(no, "LANGUAGE", value),
            "GENRE" => self.set_multi(no, "GENRE", value),
            "EDITION" => self.set_multi(no, "EDITION", value),
            "CREATOR" => self.set_multi(no, "CREATOR", value),
            "TAGS" => self.set_multi(no, "TAGS", value),
            "MEDLEYSTARTBEAT" | "MEDLEYENDBEAT" => {
                let key: &'static str = if key == "MEDLEYSTARTBEAT" {
                    "MEDLEYSTARTBEAT"
                } else {
                    "MEDLEYENDBEAT"
                };
                let Some(v) = parse_decimal(value).filter(|v| v.abs() < 1e12) else {
                    self.diag(
                        no,
                        Severity::Warning,
                        K::InvalidHeaderValue,
                        format!("invalid beat in #{key}:{value}; kept as raw header"),
                    );
                    self.keep_extra(key, value);
                    return;
                };
                if v.fract() != 0.0 {
                    self.diag(
                        no,
                        Severity::Warning,
                        K::InvalidHeaderValue,
                        format!("#{key}:{value} is not an integer; rounded"),
                    );
                }
                if self.first_time(no, key, value) {
                    let slot = if key == "MEDLEYSTARTBEAT" {
                        &mut self.headers.medley_start_beat
                    } else {
                        &mut self.headers.medley_end_beat
                    };
                    // |v| < 1e12, so the cast is exact after rounding
                    *slot = Some(v.round() as i64);
                }
            }
            "YEAR" => match value.parse::<i32>() {
                Ok(y) => {
                    if self.first_time(no, "YEAR", value) {
                        self.headers.year = Some(y);
                    }
                }
                Err(_) => {
                    self.diag(
                        no,
                        Severity::Warning,
                        K::InvalidHeaderValue,
                        format!("invalid #YEAR:{value}; kept as raw header"),
                    );
                    self.keep_extra("YEAR", value);
                }
            },
            "CALCMEDLEY" => match parse_bool(value) {
                Some(b) => {
                    if self.first_time(no, "CALCMEDLEY", value) {
                        self.headers.calc_medley = Some(b);
                    }
                }
                None => {
                    self.diag(
                        no,
                        Severity::Warning,
                        K::InvalidHeaderValue,
                        format!("invalid #CALCMEDLEY:{value}; kept as raw header"),
                    );
                    self.keep_extra("CALCMEDLEY", value);
                }
            },
            "RELATIVE" => {
                // Never kept as a raw header: re-emitting it would change the
                // meaning of the (already absolute) beats.
                match parse_bool(value) {
                    Some(true) if self.body_started => {
                        self.diag(
                            no,
                            Severity::Error,
                            K::Deprecated,
                            "#RELATIVE:YES after the notes started cannot be honoured; ignored",
                        );
                    }
                    Some(true) => {
                        self.diag(
                            no,
                            Severity::Info,
                            K::Deprecated,
                            "legacy relative mode (#RELATIVE:YES); beats converted to absolute",
                        );
                        self.relative = true;
                    }
                    Some(false) => {}
                    None => self.diag(
                        no,
                        Severity::Warning,
                        K::InvalidHeaderValue,
                        format!("invalid #RELATIVE:{value} ignored"),
                    ),
                }
            }
            // Handled during decoding; output is always UTF-8.
            "ENCODING" => {}
            _ => {
                if let Some(n) = voice_header_number(key, "P") {
                    let static_key = P_KEYS[usize::from(n - 1)];
                    if self.first_time(no, static_key, value) {
                        self.headers.voice_names.insert(n, value.to_owned());
                    }
                } else if let Some(n) = voice_header_number(key, "DUETSINGERP") {
                    self.diag(
                        no,
                        Severity::Info,
                        K::Deprecated,
                        format!("#{key} is deprecated; use #P{n}"),
                    );
                    self.legacy_duet_names.push((n, value.to_owned()));
                } else {
                    self.keep_extra(key, value);
                }
            }
        }
    }

    fn voice(&mut self) -> &mut VoiceBuild {
        self.voices
            .entry(self.current_voice)
            .or_insert_with(VoiceBuild::new)
    }

    fn body_line(&mut self, no: usize, line: &str) {
        let t = line.trim_start();
        let Some(first) = t.chars().next() else {
            return;
        };
        let after = &t[first.len_utf8()..];
        match first {
            'P' if after.trim_start().starts_with(|c: char| c.is_ascii_digit()) => {
                self.body_started = true;
                self.saw_voice_marker = true;
                let n = after.trim();
                match n.parse::<u8>() {
                    Ok(n @ 1..=9) => {
                        self.current_voice = n;
                        self.voice();
                    }
                    _ => self.diag(
                        no,
                        Severity::Warning,
                        K::Voice,
                        format!("invalid voice marker 'P{n}' ignored"),
                    ),
                }
            }
            '-' => self.line_break(no, after),
            'B' if parse_note_fields(after).is_none() => {
                self.body_started = true;
                self.diag(
                    no,
                    Severity::Warning,
                    K::Unsupported,
                    "variable-BPM line ('B') is not supported and was ignored",
                );
            }
            _ => self.note_line(no, first, after),
        }
    }

    fn line_break(&mut self, no: usize, after: &str) {
        let mut nums = Vec::new();
        for tok in after.split_whitespace() {
            match take_int(tok) {
                Some((v, "")) => nums.push(i64::from(v)),
                _ => {
                    self.diag(
                        no,
                        Severity::Warning,
                        K::UnparsableLine,
                        "malformed line break ignored",
                    );
                    return;
                }
            }
        }
        if nums.len() > 2 {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                "line break with more than two numbers ignored",
            );
            return;
        }
        self.body_started = true;
        let relative = self.relative;
        match (nums.len(), relative) {
            (0, _) => {
                let v2 = self.headers.version.is_some_and(|v| v.major >= 2);
                if !v2 {
                    self.diag(
                        no,
                        Severity::Warning,
                        K::MisplacedLineBreak,
                        "line break without a beat; placed at the end of the previous note",
                    );
                }
            }
            (1, true) => self.diag(
                no,
                Severity::Warning,
                K::MisplacedLineBreak,
                "relative-mode line break without offset; offset 0 assumed",
            ),
            (2, false) => self.diag(
                no,
                Severity::Warning,
                K::Deprecated,
                "second number of line break ignored (only meaningful in relative mode)",
            ),
            _ => {}
        }
        let v = self.voice();
        let open = v.lines.len() - 1;
        let beat = match nums.first() {
            Some(&b) if relative => v.rel.saturating_add(b),
            Some(&b) => b,
            None => v.lines[open].end_beat().unwrap_or(v.rel),
        };
        if relative {
            v.rel = v.rel.saturating_add(nums.get(1).copied().unwrap_or(0));
        }
        if !in_beat_range(beat) {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                format!("line break beat {beat} out of range; ignored"),
            );
            return;
        }
        if v.lines[open].notes.is_empty() {
            let msg = if open == 0 {
                "line break before the first note ignored"
            } else {
                "line break without notes since the previous one ignored"
            };
            self.diag(no, Severity::Warning, K::MisplacedLineBreak, msg);
            return;
        }
        v.lines[open].break_beat = Some(beat);
        v.break_lines[open] = Some(no);
        v.lines.push(Line::default());
        v.note_lines.push(Vec::new());
        v.break_lines.push(None);
    }

    fn note_line(&mut self, no: usize, first: char, after: &str) {
        let kind = NoteKind::from_char(first);
        let candidate = kind.is_some() || (first.is_ascii_graphic() && first != '#');
        let fields = if candidate {
            parse_note_fields(after)
        } else {
            None
        };
        let Some((start, dur, pitch, text, text_missing)) = fields else {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                "unparsable line skipped",
            );
            return;
        };
        self.body_started = true;
        let kind = kind.unwrap_or_else(|| {
            self.diag(
                no,
                Severity::Warning,
                K::UnknownNoteType,
                format!("unknown note type '{first}' treated as freestyle"),
            );
            NoteKind::Freestyle
        });
        if text_missing {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                "note without text",
            );
        }
        let mut duration = i64::from(dur);
        if duration < 0 {
            self.diag(
                no,
                Severity::Warning,
                K::NegativeDuration,
                format!("negative duration {dur} clamped to 0"),
            );
            duration = 0;
        }
        let relative = self.relative;
        let v = self.voice();
        let start_beat = if relative {
            v.rel.saturating_add(i64::from(start))
        } else {
            i64::from(start)
        };
        if !in_beat_range(start_beat) {
            self.diag(
                no,
                Severity::Warning,
                K::UnparsableLine,
                format!("note start beat {start_beat} out of range; skipped"),
            );
            return;
        }
        let v = self.voice();
        let open = v.lines.len() - 1;
        v.lines[open].notes.push(Note {
            kind,
            start_beat,
            duration,
            pitch,
            text: text.to_owned(),
        });
        v.note_lines[open].push(no);
    }

    fn finish(mut self, ended: bool) -> (Song, Vec<Diagnostic>, SourceMap) {
        if !ended {
            self.diags.push(Diagnostic::new(
                None,
                Severity::Warning,
                K::MissingEndMarker,
                "missing 'E' end marker",
            ));
        }
        for (n, name) in std::mem::take(&mut self.legacy_duet_names) {
            if let std::collections::btree_map::Entry::Vacant(e) = self.headers.voice_names.entry(n)
            {
                e.insert(name);
            } else {
                self.headers.extra.push((format!("DUETSINGERP{n}"), name));
            }
        }
        for b in self.voices.values_mut() {
            if b.lines.last().is_some_and(|l| l.notes.is_empty()) {
                b.lines.pop();
                b.note_lines.pop();
                b.break_lines.pop();
            }
        }
        self.split_implicit_duet();
        let mut voices = Vec::new();
        let mut map = SourceMap::default();
        for (number, b) in std::mem::take(&mut self.voices) {
            voices.push(Voice {
                number,
                lines: b.lines,
            });
            map.voices.push(Some((b.note_lines, b.break_lines)));
        }
        let mut song = Song {
            headers: self.headers,
            voices,
        };
        expand_legacy_both_voice(&mut song, &mut map, &mut self.diags);
        trim_partial_overlaps(&mut song, &map, &mut self.diags);
        clamp_line_breaks(&mut song, &map, &mut self.diags);
        (song, self.diags, map)
    }
}

impl Parser {
    /// Splits a marker-less voice 1 into voices 1 and 2 when
    /// [`find_implicit_duet`] recognises a duet whose `P1`/`P2` markers were
    /// lost; see there for the exact rule.
    fn split_implicit_duet(&mut self) {
        if self.saw_voice_marker || self.relative || self.voices.len() != 1 {
            return;
        }
        let Some(b) = self.voices.get_mut(&1) else {
            return;
        };
        let Some(split) = find_implicit_duet(&b.lines) else {
            return;
        };
        let (li, ni) = split.at;
        let mut second = VoiceBuild::new();
        second.lines = b.lines.split_off(li);
        second.note_lines = b.note_lines.split_off(li);
        second.break_lines = b.break_lines.split_off(li);
        if ni > 0 {
            // The restart happens inside a line: its head ends voice 1.
            let head_notes = second.lines[0].notes.drain(..ni).collect();
            let head_lines = second.note_lines[0].drain(..ni).collect();
            b.lines.push(Line {
                notes: head_notes,
                break_beat: None,
            });
            b.note_lines.push(head_lines);
            b.break_lines.push(None);
        } else if let Some(last) = b.lines.last_mut() {
            // A break between the two parts belongs to neither singer.
            last.break_beat = None;
            if let Some(slot) = b.break_lines.last_mut() {
                *slot = None;
            }
        }
        let no = second.note_lines[0].first().copied();
        self.voices.insert(2, second);
        self.diags.push(Diagnostic::new(
            no,
            Severity::Warning,
            K::ImplicitDuet,
            format!(
                "no voice markers, but the notes restart at beat {} after beat {}; \
                 parsed as a duet (notes before this line as P1, from here on as P2)",
                split.restart_beat, split.previous_beat
            ),
        ));
    }
}

/// Shortens a note that runs into the start of the next note of the same
/// voice (typically by one beat, a rounding artefact of song editors) so
/// that it ends where the next one starts. Otherwise the shared beats would
/// belong to two notes, usually of different pitch, and nobody could hit
/// both: a flawless performance could not reach the maximum score or a
/// "perfect" line. Notes starting on the same beat are left alone
/// (validation reports them). Runs last, so the serialized song has nothing
/// left to trim.
fn trim_partial_overlaps(song: &mut Song, map: &SourceMap, diags: &mut Vec<Diagnostic>) {
    for (vi, voice) in song.voices.iter_mut().enumerate() {
        let number = voice.number;
        let mut prev: Option<(usize, usize)> = None;
        for li in 0..voice.lines.len() {
            for ni in 0..voice.lines[li].notes.len() {
                if let Some((pl, pn)) = prev {
                    let start = voice.lines[li].notes[ni].start_beat;
                    let p = &mut voice.lines[pl].notes[pn];
                    let end = p.end_beat();
                    if p.start_beat < start && start < end {
                        p.duration = start - p.start_beat;
                        diags.push(Diagnostic::new(
                            map.note(vi, li, ni),
                            Severity::Warning,
                            K::OverlappingNotes,
                            format!(
                                "P{number}: note at beat {start} overlaps the previous note \
                                 (ends at beat {end}); the previous note was shortened by {} \
                                 beat(s) to end there",
                                end - start
                            ),
                        ));
                    }
                }
                prev = Some((li, ni));
            }
        }
    }
}

/// Moves a line break that lies inside or before its line's last note, or
/// after the next line has started, to the nearest beat between the end of
/// its line and the start of the next line. The break beat is when players
/// switch to the next line, so a break 50 beats too early (a typo) would
/// hide a line before it is sung, and one after the next line's start would
/// show lyrics late. Most real cases are one or two beats inside a held
/// note, which this moves to the note's end. Lines that overlap the next
/// line are left alone (validation reports them).
fn clamp_line_breaks(song: &mut Song, map: &SourceMap, diags: &mut Vec<Diagnostic>) {
    for (vi, voice) in song.voices.iter_mut().enumerate() {
        let number = voice.number;
        let starts: Vec<Option<i64>> = voice.lines.iter().map(Line::start_beat).collect();
        for (li, line) in voice.lines.iter_mut().enumerate() {
            let (Some(b), Some(lo)) = (line.break_beat, line.end_beat()) else {
                continue;
            };
            let hi = starts.get(li + 1).copied().flatten().unwrap_or(i64::MAX);
            if lo > hi || !in_beat_range(lo) {
                continue;
            }
            let moved = b.clamp(lo, hi);
            if moved == b {
                continue;
            }
            line.break_beat = Some(moved);
            let why = if b < lo {
                format!("before the end of its line (beat {lo})")
            } else {
                format!("after the next line starts (beat {hi})")
            };
            diags.push(Diagnostic::new(
                map.brk(vi, li),
                Severity::Warning,
                K::MisplacedLineBreak,
                format!("P{number}: line break at beat {b} is {why}; moved to beat {moved}"),
            ));
        }
    }
}

/// Where a marker-less file restarts: `at` is (line index, note index) of
/// the first note of the second part.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ImplicitDuetSplit {
    at: (usize, usize),
    restart_beat: i64,
    previous_beat: i64,
}

/// Minimum notes in each part of an implicit duet.
const IMPLICIT_DUET_MIN_NOTES: usize = 8;

/// Recognises the notes of a duet whose `P1`/`P2` markers were lost: the
/// second singer's part simply follows the first one in the file, so the
/// beats restart once. All of these must hold:
///
/// - the start beats are non-decreasing except for exactly one backward step,
///   which splits the notes into two parts that are each internally ordered;
/// - each part has at least [`IMPLICIT_DUET_MIN_NOTES`] notes;
/// - the second part starts within the first quarter of the first part's
///   span (a real restart, not a small slip);
/// - the parts' beat spans overlap by at least half of the shorter span, and
///   the shorter span is at least a quarter of the longer one.
///
/// Anything else (several restarts, small slips, a short fragment pasted at
/// the start) is left alone and reported as out-of-order notes.
pub(crate) fn find_implicit_duet(lines: &[Line]) -> Option<ImplicitDuetSplit> {
    let notes: Vec<(usize, usize, &Note)> = lines
        .iter()
        .enumerate()
        .flat_map(|(li, l)| l.notes.iter().enumerate().map(move |(ni, n)| (li, ni, n)))
        .collect();
    let mut restart = None;
    for (i, w) in notes.windows(2).enumerate() {
        if w[1].2.start_beat < w[0].2.start_beat {
            if restart.is_some() {
                return None;
            }
            restart = Some(i + 1);
        }
    }
    let r = restart?;
    let (a, b) = notes.split_at(r);
    if a.len() < IMPLICIT_DUET_MIN_NOTES || b.len() < IMPLICIT_DUET_MIN_NOTES {
        return None;
    }
    // Spans as i128 so that no beat values (within the i32 range plus
    // durations) can overflow.
    let span = |part: &[(usize, usize, &Note)]| -> (i128, i128) {
        let start = part.iter().map(|n| n.2.start_beat).min().unwrap_or(0);
        let end = part.iter().map(|n| n.2.end_beat()).max().unwrap_or(0);
        (i128::from(start), i128::from(end))
    };
    let (a0, a1) = span(a);
    let (b0, b1) = span(b);
    let (len_a, len_b) = (a1 - a0, b1 - b0);
    if len_a <= 0 || len_b <= 0 {
        return None;
    }
    if (b0 - a0) * 4 > len_a {
        return None;
    }
    let overlap = a1.min(b1) - a0.max(b0);
    let (short, long) = (len_a.min(len_b), len_a.max(len_b));
    if overlap * 2 < short || short * 4 < long {
        return None;
    }
    let (li, ni, first) = b[0];
    Some(ImplicitDuetSplit {
        at: (li, ni),
        restart_beat: first.start_beat,
        previous_beat: a[a.len() - 1].2.start_beat,
    })
}

const P_KEYS: [&str; 9] = ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9"];

/// `P1`..`P9` style key with the given prefix → voice number.
fn voice_header_number(key: &str, prefix: &str) -> Option<u8> {
    let rest = key.strip_prefix(prefix)?;
    match rest.as_bytes() {
        [d @ b'1'..=b'9'] => Some(d - b'0'),
        _ => None,
    }
}

/// In unversioned files, `P3` traditionally means "both singers" (Performous,
/// Vocaluxe). If an unversioned song uses `P3` without naming a third voice,
/// its lines are copied into voices 1 and 2.
fn expand_legacy_both_voice(song: &mut Song, map: &mut SourceMap, diags: &mut Vec<Diagnostic>) {
    if song.headers.version.is_some() || song.headers.voice_names.contains_key(&3) {
        return;
    }
    let Some(idx) = song.voices.iter().position(|v| v.number == 3) else {
        return;
    };
    if song.voices.iter().any(|v| v.number > 3) {
        return;
    }
    let both = song.voices.remove(idx);
    map.voices.remove(idx);
    diags.push(Diagnostic::new(
        None,
        Severity::Info,
        K::Voice,
        "legacy 'P3' (both singers) notes were copied into voices P1 and P2",
    ));
    for number in [1u8, 2] {
        let pos = match song.voices.iter().position(|v| v.number == number) {
            Some(p) => p,
            None => {
                let p = song
                    .voices
                    .iter()
                    .position(|v| v.number > number)
                    .unwrap_or(song.voices.len());
                song.voices.insert(
                    p,
                    Voice {
                        number,
                        lines: Vec::new(),
                    },
                );
                map.voices.insert(p, None);
                p
            }
        };
        let voice = &mut song.voices[pos];
        voice.lines.extend(both.lines.iter().cloned());
        voice
            .lines
            .sort_by_key(|l| l.start_beat().unwrap_or(i64::MAX));
        let n = voice.lines.len();
        for line in voice.lines.iter_mut().take(n.saturating_sub(1)) {
            if line.break_beat.is_none() {
                line.break_beat = line
                    .end_beat()
                    .filter(|&b| in_beat_range(b))
                    .or(line.start_beat());
            }
        }
        map.voices[pos] = None; // line numbers no longer line up
    }
}

fn parse_text(text: &str) -> ParsedSong {
    let mut p = Parser {
        headers: Headers::default(),
        diags: Vec::new(),
        seen: BTreeSet::new(),
        legacy_duet_names: Vec::new(),
        relative: false,
        body_started: false,
        voices: BTreeMap::new(),
        current_voice: 1,
        saw_voice_marker: false,
    };
    let mut ended = false;
    for (no, line) in split_lines(text) {
        let t = line.trim_start();
        if t.is_empty() {
            continue;
        }
        if t.starts_with('#') {
            p.header_line(no, line);
            continue;
        }
        if t.starts_with('E') && t[1..].chars().all(char::is_whitespace) {
            ended = true;
            break; // everything after E is ignored
        }
        p.body_line(no, line);
    }
    if p.relative && p.headers.version.is_some_and(|v| v.major >= 1) {
        p.diags.push(Diagnostic::new(
            None,
            Severity::Warning,
            K::Deprecated,
            "#RELATIVE is not allowed in versioned files; converted anyway",
        ));
    }
    let (song, mut diagnostics, map) = p.finish(ended);
    diagnostics.extend(check(&song, Some(&map)));
    ParsedSong {
        song,
        diagnostics,
        encoding: TextEncoding::Utf8,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_text_spaces_preserved() {
        assert_eq!(
            parse_note_fields(" 0 4 5  World "),
            Some((0, 4, 5, " World ", false))
        );
        assert_eq!(parse_note_fields(" 0 4 -2 ~"), Some((0, 4, -2, "~", false)));
        assert_eq!(
            parse_note_fields(" 0\t4\t0\tx"),
            Some((0, 4, 0, "x", false))
        );
        assert_eq!(parse_note_fields(" 0 4 0"), Some((0, 4, 0, "", true)));
        assert_eq!(parse_note_fields(" 0 4 0 "), Some((0, 4, 0, "", false)));
        assert_eq!(parse_note_fields(" 0 4 0x"), None);
        assert_eq!(parse_note_fields(" 0 4"), None);
        assert_eq!(parse_note_fields(" 1.5 4 0 a"), None);
        assert_eq!(parse_note_fields(" 99999999999 4 0 a"), None);
    }

    #[test]
    fn line_splitting() {
        let v: Vec<_> = split_lines("a\r\nb\rc\n\nd").collect();
        assert_eq!(v, vec![(1, "a"), (2, "b"), (3, "c"), (4, ""), (5, "d")]);
    }

    #[test]
    fn simple_song() {
        let p = parse_str(
            "#TITLE:T\n#ARTIST:A\n#MP3:a.mp3\n#BPM:300\n#GAP:1000\n: 0 4 0 Hel\n: 4 4 2 lo \n- 10\n* 12 4 4 world\nE\n",
        );
        assert!(p.is_playable(), "{:?}", p.diagnostics);
        assert!(p.diagnostics.is_empty(), "{:?}", p.diagnostics);
        let v = &p.song.voices[0];
        assert_eq!(v.lines.len(), 2);
        assert_eq!(v.lines[0].break_beat, Some(10));
        assert_eq!(v.lines[0].text(), "Hello ");
        assert_eq!(v.lines[1].notes[0].kind, NoteKind::Golden);
    }

    #[test]
    fn computed_beats_stay_in_range() {
        let cases = [
            "#RELATIVE:yes\n: 0 1 0 a\n- 0 2000000000\n: 0 1 0 b\n- 0 2000000000\n: 0 1 0 c\n- 5\nE\n",
            ": 2000000000 2000000000 0 x\n-\n: 0 1 0 y\nE\n",
            "P1\n: 2147483647 2000000000 0 x\nP3\n: 0 1 0 y\nE\n",
        ];
        for text in cases {
            let first = parse_str(text);
            let again = parse_str(&first.song.to_txt());
            assert_eq!(again.song, first.song, "{text}");
        }
    }

    #[test]
    fn relative_mode() {
        let p = parse_str(
            "#TITLE:T\n#ARTIST:A\n#MP3:a\n#BPM:100\n#RELATIVE:yes\n: 0 2 0 a\n: 2 2 0 b\n- 5 6\n: 0 2 0 c\n- 4 4\n: 1 2 0 d\nE\n",
        );
        let notes: Vec<i64> = p.song.voices[0].notes().map(|n| n.start_beat).collect();
        assert_eq!(notes, vec![0, 2, 6, 11]);
        let breaks: Vec<_> = p.song.voices[0]
            .lines
            .iter()
            .map(|l| l.break_beat)
            .collect();
        assert_eq!(breaks, vec![Some(5), Some(10), None]);
    }
}
