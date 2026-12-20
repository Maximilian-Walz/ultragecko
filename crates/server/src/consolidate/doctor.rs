//! "Library doctor": the fix rules applied to one chart.
//!
//! Edits are made line by line on the decoded text, so a chart changes only
//! where a rule applies (header order, number formats and everything else
//! stay as written). The parser's corrections (shortened overlapping notes,
//! moved line breaks) and lost duet markers are written as line edits too;
//! the result is verified by parsing it again: the voices must come out
//! exactly as the parser read the original. If that fails (relative-mode
//! files, unusual layouts), the chart is serialised in full by core's writer
//! instead, which is guaranteed to parse back to the same song.

use std::collections::{BTreeMap, HashMap};

use ultragecko_core::song::{self, DiagnosticKind, FormatVersion, TextEncoding};

use super::{
    model::{Eol, Fix, Rules},
    mojibake,
};
use crate::library::text::song_id;

/// The application-specific origin header (spec: application name + hyphen).
pub use crate::library::scan::ORIGIN_HEADER;

/// What to do with a media header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaChange {
    /// Set the value (`rule` names the reason).
    Set { value: String, rule: &'static str },
    /// Remove the header line.
    Drop { rule: &'static str },
}

/// Inputs of [`fix_chart`] besides the bytes.
#[derive(Default)]
pub struct ChartEdit<'a> {
    pub rules: Rules,
    /// Header key (uppercase, e.g. `MP3`) → change.
    pub media: BTreeMap<String, MediaChange>,
    /// New `#VIDEOGAP` value (when a video was taken from another copy).
    pub video_gap: Option<String>,
    /// Origins to record (in order).
    pub origins: Vec<String>,
    /// Canonical spelling per `(field, lowercased value)` for `#GENRE`/`#EDITION`.
    pub case_map: Option<&'a HashMap<(String, String), String>>,
}

/// Result of [`fix_chart`].
#[derive(Clone, Debug)]
pub struct ChartOut {
    pub bytes: Vec<u8>,
    pub text: String,
    pub fixes: Vec<Fix>,
    /// The output differs from the input bytes.
    pub changed: bool,
}

/// Conservative `#LANGUAGE` mapping (case-insensitive) to English names.
pub fn map_language(v: &str) -> Option<&'static str> {
    let k = v.trim().to_lowercase();
    Some(match k.as_str() {
        "english" | "englisch" | "engl" | "eng" | "en" | "inglés" | "ingles" | "anglais"
        | "inglese" | "engels" => "English",
        "german" | "deutsch" | "detusch" | "deutch" | "deutsh" | "duetsch" | "deusch" | "ger"
        | "de" | "deu" | "allemand" | "alemán" | "aleman" | "tedesco" | "duits" => "German",
        "french" | "französisch" | "franzoesisch" | "franzosisch" | "français" | "francais"
        | "fr" | "francés" | "frances" => "French",
        "spanish" | "spanisch" | "español" | "espanol" | "es" | "espagnol" => "Spanish",
        "italian" | "italienisch" | "italiano" | "italien" | "it" => "Italian",
        "dutch" | "niederländisch" | "niederlaendisch" | "holländisch" | "nederlands" => "Dutch",
        "swedish" | "schwedisch" | "svenska" => "Swedish",
        "norwegian" | "norwegisch" | "norsk" => "Norwegian",
        "danish" | "dänisch" | "daenisch" | "dansk" => "Danish",
        "finnish" | "finnisch" | "suomi" => "Finnish",
        "polish" | "polnisch" | "polski" => "Polish",
        "portuguese" | "portugiesisch" | "português" | "portugues" => "Portuguese",
        "russian" | "russisch" => "Russian",
        "japanese" | "japanisch" => "Japanese",
        "korean" | "koreanisch" => "Korean",
        "latin" | "latein" => "Latin",
        "turkish" | "türkisch" | "tuerkisch" => "Turkish",
        "greek" | "griechisch" => "Greek",
        "czech" | "tschechisch" => "Czech",
        "hungarian" | "ungarisch" => "Hungarian",
        "croatian" | "kroatisch" => "Croatian",
        "instrumental" => "Instrumental",
        _ => return None,
    })
}

/// Splits like the parser: CRLF, CR and LF end a line.
fn split_lines(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        match rest.find(['\r', '\n']) {
            Some(i) => {
                out.push(rest[..i].to_string());
                let skip = if rest[i..].starts_with("\r\n") { 2 } else { 1 };
                rest = &rest[i + skip..];
            }
            None => {
                out.push(rest.to_string());
                rest = "";
            }
        }
    }
    out
}

/// The dominant line ending of a text.
fn detect_eol(text: &str) -> &'static str {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    let cr = text.matches('\r').count() - crlf;
    if crlf >= lf && crlf >= cr && crlf > 0 {
        "\r\n"
    } else if cr > lf {
        "\r"
    } else {
        "\n"
    }
}

fn eol_name(e: &str) -> &'static str {
    match e {
        "\r\n" => "CRLF",
        "\r" => "CR",
        _ => "LF",
    }
}

/// Byte ranges of the three numbers of a note line and the text start.
fn note_fields(line: &str) -> Option<([(usize, usize); 3], usize)> {
    let first = line.trim_start();
    let off = line.len() - first.len();
    let c = first.chars().next()?;
    if !matches!(c, ':' | '*' | 'F' | 'R' | 'G') {
        return None;
    }
    let b = line.as_bytes();
    let mut i = off + 1;
    let mut ranges = [(0, 0); 3];
    for (n, slot) in ranges.iter_mut().enumerate() {
        let ws_start = i;
        while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
            i += 1;
        }
        if n > 0 && i == ws_start {
            return None;
        }
        let s = i;
        if i < b.len() && (b[i] == b'-' || b[i] == b'+') {
            i += 1;
        }
        let d = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == d {
            return None;
        }
        *slot = (s, i);
    }
    // Exactly one separator before the text.
    let text_start = if i < b.len() { i + 1 } else { i };
    Some((ranges, text_start))
}

fn int_at(line: &str, r: (usize, usize)) -> Option<i64> {
    line[r.0..r.1].trim_start_matches('+').parse().ok()
}

/// Range of the first number of a line break (`- 12` or `-12 4`).
fn break_number(line: &str) -> Option<(usize, usize)> {
    let t = line.trim_start();
    let off = line.len() - t.len();
    if !t.starts_with('-') {
        return None;
    }
    let b = line.as_bytes();
    let mut i = off + 1;
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    let s = i;
    if i < b.len() && (b[i] == b'-' || b[i] == b'+') {
        i += 1;
    }
    let d = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    (i > d).then_some((s, i))
}

fn is_header(line: &str) -> bool {
    line.trim_start().starts_with('#')
}

fn header_kv(line: &str) -> Option<(String, String)> {
    let rest = line.trim_start().strip_prefix('#')?;
    let colon = rest.find(':')?;
    Some((
        rest[..colon].trim().to_ascii_uppercase(),
        rest[colon + 1..].trim().to_string(),
    ))
}

/// Index of the first body line (after the leading header/blank lines).
fn body_start(lines: &[String]) -> usize {
    lines
        .iter()
        .position(|l| !l.trim().is_empty() && !is_header(l))
        .unwrap_or(lines.len())
}

fn first_number_after(msg: &str, marker: &str) -> Option<i64> {
    let i = msg.find(marker)? + marker.len();
    let rest = msg[i..].trim_start();
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '-'))
        .unwrap_or(rest.len());
    rest[..end].parse().ok()
}

/// Tries to express the parser's corrections and lost duet markers as line
/// edits. Returns the new lines and the fix records, or `None` if the
/// result does not parse back to the same voices.
fn line_corrections(
    lines: &[String],
    parsed: &song::ParsedSong,
    want_corr: bool,
    want_duet: bool,
) -> Option<(Vec<String>, Vec<Fix>)> {
    let mut out: Vec<String> = lines.to_vec();
    let mut fixes = Vec::new();
    let mut insert: Vec<(usize, String)> = Vec::new();
    let mut delete: Vec<usize> = Vec::new();
    for d in &parsed.diagnostics {
        let Some(line_no) = d.line else { continue };
        let idx = line_no.checked_sub(1)?;
        match d.kind {
            DiagnosticKind::OverlappingNotes if want_corr && d.message.contains("shortened") => {
                let (cur, _) = note_fields(lines.get(idx)?)?;
                let start = int_at(&lines[idx], cur[0])?;
                // The previous note of the same voice: nearest note line above.
                let mut j = idx;
                let prev = loop {
                    j = j.checked_sub(1)?;
                    let l = &lines[j];
                    let t = l.trim_start();
                    if t.is_empty() || t.starts_with('-') {
                        continue;
                    }
                    break j;
                };
                let (pr, _) = note_fields(&out[prev])?;
                let pstart = int_at(&out[prev], pr[0])?;
                let new_dur = start - pstart;
                if new_dur <= 0 {
                    return None;
                }
                let before = out[prev].clone();
                let mut l = before.clone();
                l.replace_range(pr[1].0..pr[1].1, &new_dur.to_string());
                out[prev] = l.clone();
                fixes.push(Fix {
                    rule: "parser_corrections".into(),
                    before: format!("line {}: {before}", prev + 1),
                    after: format!("line {}: {l} (overlapped the next note)", prev + 1),
                });
            }
            DiagnosticKind::MisplacedLineBreak
                if want_corr && d.message.contains("moved to beat") =>
            {
                let moved = first_number_after(&d.message, "moved to beat")?;
                let r = break_number(lines.get(idx)?)?;
                let before = out[idx].clone();
                let mut l = before.clone();
                l.replace_range(r.0..r.1, &moved.to_string());
                out[idx] = l.clone();
                fixes.push(Fix {
                    rule: "parser_corrections".into(),
                    before: format!("line {}: {before}", idx + 1),
                    after: format!("line {}: {l}", idx + 1),
                });
            }
            DiagnosticKind::ImplicitDuet if want_duet => {
                let first_body = body_start(lines);
                insert.push((first_body, "P1".into()));
                insert.push((idx, "P2".into()));
                // Line breaks directly before the restart belong to neither voice.
                let mut j = idx;
                while j > first_body {
                    j -= 1;
                    let t = lines[j].trim();
                    if t.is_empty() {
                        continue;
                    }
                    if t.starts_with('-') {
                        delete.push(j);
                        continue;
                    }
                    break;
                }
                fixes.push(Fix {
                    rule: "explicit_duet".into(),
                    before: "no voice markers; the notes restart once (a duet whose P1/P2 \
                             markers were lost)"
                        .into(),
                    after: format!(
                        "P1 before line {}, P2 before line {}",
                        first_body + 1,
                        idx + 1
                    ),
                });
            }
            _ => {}
        }
    }
    if fixes.is_empty() {
        return None;
    }
    let mut result = Vec::with_capacity(out.len() + insert.len());
    for (i, l) in out.into_iter().enumerate() {
        for (_, m) in insert.iter().filter(|(at, _)| *at == i) {
            result.push(m.clone());
        }
        if !delete.contains(&i) {
            result.push(l);
        }
    }
    let reparsed = song::parse_str(&result.join("\n"));
    (reparsed.song.voices == parsed.song.voices).then_some((result, fixes))
}

/// The header line with a new value; the key is kept as written.
fn set_header(line: &str, value: &str) -> String {
    let t = line.trim_start();
    let colon = t.find(':').unwrap_or(t.len());
    format!("{}:{value}", &t[..colon])
}

fn encoding_name(e: TextEncoding) -> &'static str {
    match e {
        TextEncoding::Utf8 => "UTF-8",
        TextEncoding::Utf8Bom => "UTF-8 with BOM",
        TextEncoding::Utf16Le => "UTF-16 LE",
        TextEncoding::Utf16Be => "UTF-16 BE",
        TextEncoding::Windows1252 => "Windows-1252",
        TextEncoding::Windows1250 => "Windows-1250",
    }
}

/// Whether the chart uses legacy relative beats (`#RELATIVE:YES`).
fn is_relative(lines: &[String]) -> bool {
    lines.iter().any(|l| {
        header_kv(l).is_some_and(|(k, v)| {
            k == "RELATIVE" && matches!(v.to_ascii_uppercase().as_str(), "YES" | "ON" | "TRUE")
        })
    })
}

/// Applies the rules to one chart.
pub fn fix_chart(raw: &[u8], edit: &ChartEdit) -> ChartOut {
    let rules = &edit.rules;
    let decoded = song::decode(raw);
    let text = decoded.text.clone();
    let orig_eol = detect_eol(&text);
    let parsed = song::parse_str(&text);
    let mut fixes: Vec<Fix> = Vec::new();
    let mut lines = split_lines(&text);

    // Parser corrections and lost duet markers.
    let has_corr = parsed.diagnostics.iter().any(|d| {
        (d.kind == DiagnosticKind::OverlappingNotes && d.message.contains("shortened"))
            || (d.kind == DiagnosticKind::MisplacedLineBreak && d.message.contains("moved to beat"))
    });
    let has_duet = parsed
        .diagnostics
        .iter()
        .any(|d| d.kind == DiagnosticKind::ImplicitDuet);
    let want_corr = rules.parser_corrections && has_corr;
    let want_duet = rules.explicit_duet && has_duet;
    if want_corr || want_duet {
        let attempt = if is_relative(&lines) {
            None
        } else {
            line_corrections(&lines, &parsed, want_corr, want_duet)
        };
        match attempt {
            Some((l, f)) => {
                lines = l;
                fixes.extend(f);
            }
            None if rules.parser_corrections => {
                let n = parsed
                    .diagnostics
                    .iter()
                    .filter(|d| {
                        matches!(
                            d.kind,
                            DiagnosticKind::OverlappingNotes
                                | DiagnosticKind::MisplacedLineBreak
                                | DiagnosticKind::ImplicitDuet
                                | DiagnosticKind::Deprecated
                                | DiagnosticKind::Voice
                        )
                    })
                    .count();
                lines = split_lines(&parsed.song.to_txt());
                fixes.push(Fix {
                    rule: "parser_corrections".into(),
                    before: format!(
                        "{n} parser correction(s) that cannot be written as line edits"
                    ),
                    after: "chart written in full by the serializer (same notes as the game plays)"
                        .into(),
                });
            }
            None => {}
        }
    }

    // Headers.
    let body = body_start(&lines);
    let mut out: Vec<Option<String>> = lines.iter().cloned().map(Some).collect();
    let mut comment_idx = None;
    let mut video_idx = None;
    let mut videogap_done = false;
    let mut origin_done = false;
    let mut version_note: Option<String> = None;
    let mut last_header = None;
    let mut seen_keys: Vec<String> = Vec::new();
    for (i, slot) in out.iter_mut().enumerate().take(body) {
        let Some(line) = slot.clone() else { continue };
        if !is_header(&line) {
            continue;
        }
        last_header = Some(i);
        let Some((key, value)) = header_kv(&line) else {
            continue;
        };
        seen_keys.push(key.clone());
        let mut new_value = value.clone();
        let mut rule = "";
        match key.as_str() {
            "ENCODING" if rules.utf8 => {
                fixes.push(Fix {
                    rule: "utf8".into(),
                    before: line.clone(),
                    after: "(removed: the file is written as UTF-8)".into(),
                });
                *slot = None;
                continue;
            }
            "VERSION" if rules.invalid_version => {
                if FormatVersion::parse(&value).is_none() {
                    let parts: Vec<&str> = value.split('.').collect();
                    if parts.len() == 2 && parts.iter().all(|p| p.parse::<u32>().is_ok()) {
                        new_value = format!("{value}.0");
                        rule = "invalid_version";
                    } else {
                        version_note = Some(value.clone());
                        fixes.push(Fix {
                            rule: "invalid_version".into(),
                            before: line.clone(),
                            after: format!(
                                "#COMMENT gets \"#VERSION: {value}\" (not a format version)"
                            ),
                        });
                        *slot = None;
                        continue;
                    }
                }
            }
            "COMMENT" => comment_idx = Some(i),
            "VIDEO" => video_idx = Some(i),
            "VIDEOGAP" => {
                if let Some(g) = &edit.video_gap {
                    new_value = g.clone();
                    rule = "combine";
                    videogap_done = true;
                }
            }
            "LANGUAGE" if rules.language => {
                let mapped: Vec<String> = value
                    .split(',')
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(|v| map_language(v).map_or_else(|| v.to_string(), str::to_owned))
                    .collect();
                let mut dedup = Vec::new();
                for m in mapped {
                    if !dedup.contains(&m) {
                        dedup.push(m);
                    }
                }
                let joined = dedup.join(", ");
                let orig_norm = value
                    .split(',')
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .collect::<Vec<_>>()
                    .join(", ");
                if joined != orig_norm {
                    new_value = joined;
                    rule = "language";
                }
            }
            "GENRE" | "EDITION" if rules.metadata_case => {
                if let Some(map) = edit.case_map {
                    let field = key.to_lowercase();
                    let vals: Vec<String> = value
                        .split(',')
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(|v| {
                            map.get(&(field.clone(), case_key(v)))
                                .cloned()
                                .unwrap_or_else(|| v.to_string())
                        })
                        .collect();
                    let joined = vals.join(", ");
                    let orig_norm = value
                        .split(',')
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .collect::<Vec<_>>()
                        .join(", ");
                    if joined != orig_norm {
                        new_value = joined;
                        rule = "metadata_case";
                    }
                }
            }
            k if k == ORIGIN_HEADER => {
                if rules.origin_header && !edit.origins.is_empty() {
                    let mut all = edit.origins.clone();
                    for v in value.split(',').map(str::trim).filter(|v| !v.is_empty()) {
                        if !all.iter().any(|a| a.eq_ignore_ascii_case(v)) {
                            all.push(v.to_string());
                        }
                    }
                    new_value = all.join(", ");
                    rule = "origin_header";
                }
                origin_done = true;
            }
            _ => {}
        }
        if let Some(change) = edit.media.get(&key) {
            match change {
                MediaChange::Set { value: v, rule: r } => {
                    if *v != value {
                        new_value = v.clone();
                        rule = r;
                    }
                }
                MediaChange::Drop { rule: r } => {
                    fixes.push(Fix {
                        rule: (*r).into(),
                        before: line.clone(),
                        after: "(removed: file not found)".into(),
                    });
                    *slot = None;
                    continue;
                }
            }
        } else if rules.mojibake
            && rule.is_empty()
            && !matches!(
                key.as_str(),
                "MP3" | "AUDIO" | "VIDEO" | "COVER" | "BACKGROUND" | "VOCALS" | "INSTRUMENTAL"
            )
            && let Some(r) = mojibake::repair(&new_value)
        {
            new_value = r;
            rule = "mojibake";
        }
        if !rule.is_empty() && new_value != value {
            let after = set_header(&line, &new_value);
            fixes.push(Fix {
                rule: rule.into(),
                before: line.clone(),
                after: after.clone(),
            });
            *slot = Some(after);
        }
    }
    // Insertions after the header block.
    let mut extra_after: Vec<(usize, String)> = Vec::new();
    if let Some(v) = version_note {
        let note = format!("#VERSION: {v}");
        match comment_idx.and_then(|i| out[i].clone()) {
            Some(c) => {
                let i = comment_idx.unwrap_or(0);
                let (_, cv) = header_kv(&c).unwrap_or_default();
                out[i] = Some(set_header(&c, &format!("{cv} | {note}")));
            }
            None => extra_after.push((last_header.unwrap_or(0), format!("#COMMENT:{note}"))),
        }
    }
    // Media headers to add (e.g. a cover taken from another copy).
    for (key, change) in &edit.media {
        let MediaChange::Set { value, rule } = change else {
            continue;
        };
        let alias = match key.as_str() {
            "AUDIO" => Some("MP3"),
            "MP3" => Some("AUDIO"),
            _ => None,
        };
        if seen_keys.contains(key) || alias.is_some_and(|a| seen_keys.iter().any(|k| k == a)) {
            continue;
        }
        if key == "AUDIO" {
            continue; // #MP3 is added instead, for older players
        }
        let at = if key == "VIDEOGAP" { video_idx } else { None };
        let l = format!("#{key}:{value}");
        fixes.push(Fix {
            rule: (*rule).into(),
            before: format!("(no #{key})"),
            after: l.clone(),
        });
        extra_after.push((at.or(last_header).unwrap_or(0), l));
    }
    if let (Some(g), false) = (&edit.video_gap, videogap_done) {
        let at = video_idx.or(last_header).unwrap_or(0);
        extra_after.push((at, format!("#VIDEOGAP:{g}")));
        fixes.push(Fix {
            rule: "combine".into(),
            before: "(no #VIDEOGAP)".into(),
            after: format!("#VIDEOGAP:{g}"),
        });
    }
    if rules.origin_header && !origin_done && !edit.origins.is_empty() {
        let l = format!("#{ORIGIN_HEADER}:{}", edit.origins.join(", "));
        fixes.push(Fix {
            rule: "origin_header".into(),
            before: "(none)".into(),
            after: l.clone(),
        });
        extra_after.push((last_header.unwrap_or(0), l));
    }

    // Lyrics.
    let mut lyric_fixes = 0usize;
    let mut lyric_examples = Vec::new();
    if rules.mojibake {
        for slot in out.iter_mut().skip(body) {
            let Some(line) = slot.as_ref() else { continue };
            let Some((_, ts)) = note_fields(line) else {
                continue;
            };
            if ts >= line.len() {
                continue;
            }
            if let Some(r) = mojibake::repair(&line[ts..]) {
                let new = format!("{}{}", &line[..ts], r);
                lyric_fixes += 1;
                if lyric_examples.len() < 3 {
                    lyric_examples.push((line.clone(), new.clone()));
                }
                *slot = Some(new);
            }
        }
    }
    if lyric_fixes > 0 {
        let (b, a): (Vec<_>, Vec<_>) = lyric_examples.into_iter().unzip();
        fixes.push(Fix {
            rule: "mojibake".into(),
            before: format!("{lyric_fixes} lyric line(s), e.g. {}", b.join(" / ")),
            after: a.join(" / "),
        });
    }

    let mut final_lines: Vec<String> = Vec::with_capacity(out.len() + extra_after.len());
    for (i, l) in out.into_iter().enumerate() {
        if let Some(l) = l {
            final_lines.push(l);
        }
        for (_, e) in extra_after.iter().filter(|(at, _)| *at == i) {
            final_lines.push(e.clone());
        }
    }
    if final_lines.is_empty() {
        final_lines.extend(extra_after.into_iter().map(|(_, l)| l));
    }
    let eol = match rules.eol {
        Eol::Lf => "\n",
        Eol::Crlf => "\r\n",
        Eol::Keep => orig_eol,
    };
    let mut new_text = final_lines.join(eol);
    new_text.push_str(eol);

    let content_changed = !fixes.is_empty();
    let enc_changed = decoded.encoding != TextEncoding::Utf8;
    if enc_changed && rules.utf8 {
        fixes.push(Fix {
            rule: "utf8".into(),
            before: format!("encoding {}", encoding_name(decoded.encoding)),
            after: "UTF-8 without BOM".into(),
        });
    }
    let bytes = if !content_changed && !rules.utf8 && rules.eol == Eol::Keep {
        raw.to_vec()
    } else if !content_changed && !(enc_changed && rules.utf8) && eol == orig_eol {
        // Nothing to do: keep the exact bytes (also the trailing newline style).
        raw.to_vec()
    } else {
        new_text.as_bytes().to_vec()
    };
    if eol != orig_eol && bytes != raw && text.contains(['\r', '\n']) {
        fixes.push(Fix {
            rule: "eol".into(),
            before: eol_name(orig_eol).into(),
            after: eol_name(eol).into(),
        });
    }
    let changed = bytes != raw;
    let text = if changed { new_text } else { text };
    debug_assert!(!song_id(&text).is_empty());
    ChartOut {
        bytes,
        text,
        fixes,
        changed,
    }
}

/// Key for case-only metadata comparisons.
pub fn case_key(v: &str) -> String {
    v.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> Rules {
        Rules::default()
    }

    fn fix(text: &str, edit: &ChartEdit) -> ChartOut {
        fix_chart(text.as_bytes(), edit)
    }

    fn base_edit() -> ChartEdit<'static> {
        ChartEdit {
            rules: rules(),
            ..Default::default()
        }
    }

    const CLEAN: &str = "#TITLE:Song\n#ARTIST:Band\n#MP3:a.mp3\n#BPM:300\n#GAP:0\n\
                         : 0 4 0 la\n- 6\n: 8 4 0 la\nE\n";

    #[test]
    fn clean_file_is_untouched() {
        let mut e = base_edit();
        e.rules.origin_header = false;
        let o = fix(CLEAN, &e);
        assert!(!o.changed, "{:?}", o.fixes);
        assert!(o.fixes.is_empty());
    }

    #[test]
    fn blank_and_body_lines_do_not_panic() {
        let t = "#TITLE:x\n\n#ARTIST:y\n#MP3:a.mp3\n#BPM:300\n\n: 0 6 0 la\n: 4 2 0 la\n\nE\n";
        let o = fix(t, &base_edit());
        assert!(o.text.contains(": 0 4 0 la"));
    }

    #[test]
    fn utf8_and_eol() {
        let raw = b"#TITLE:M\xFCller\r\n#ENCODING:CP1252\r\n#ARTIST:x\r\n#MP3:a.mp3\r\n#BPM:300\r\n: 0 4 0 la\r\nE\r\n";
        let mut e = base_edit();
        e.rules.origin_header = false;
        let o = fix_chart(raw, &e);
        assert!(o.changed);
        let s = String::from_utf8(o.bytes.clone()).unwrap();
        assert!(s.starts_with("#TITLE:Müller\n#ARTIST:x\n"), "{s}");
        assert!(!s.contains('\r') && !s.contains("ENCODING"));
        let rules: Vec<&str> = o.fixes.iter().map(|f| f.rule.as_str()).collect();
        assert!(
            rules.contains(&"utf8") && rules.contains(&"eol"),
            "{rules:?}"
        );
        // CRLF policy.
        e.rules.eol = Eol::Crlf;
        let s = String::from_utf8(fix_chart(raw, &e).bytes).unwrap();
        assert!(s.contains("#ARTIST:x\r\n"));
        // Rules off: bytes unchanged.
        e.rules.utf8 = false;
        e.rules.eol = Eol::Keep;
        assert_eq!(fix_chart(raw, &e).bytes, raw.to_vec());
    }

    #[test]
    fn mojibake_in_headers_and_lyrics() {
        let t = "#TITLE:FÃ¼r Elise\n#ARTIST:BeyoncÃ©\n#MP3:FÃ¼r.mp3\n#BPM:300\n\
                 : 0 4 0 GrÃ¼\n: 4 4 0 ÃŸe \n: 8 4 0 Müller\nE\n";
        let mut e = base_edit();
        e.rules.origin_header = false;
        let o = fix(t, &e);
        assert!(
            o.text.contains("#TITLE:Für Elise\n#ARTIST:Beyoncé\n"),
            "{}",
            o.text
        );
        assert!(
            o.text.contains("#MP3:FÃ¼r.mp3"),
            "media names are not touched"
        );
        assert!(
            o.text
                .contains(": 0 4 0 Grü\n: 4 4 0 ße \n: 8 4 0 Müller\n")
        );
        e.rules.mojibake = false;
        assert!(!fix(t, &e).changed);
    }

    #[test]
    fn language_and_case_and_version() {
        let mut map = HashMap::new();
        map.insert(("genre".to_string(), "pop".to_string()), "Pop".to_string());
        let t = "#VERSION:1,00 (by Cuba)\n#TITLE:x\n#ARTIST:y\n#LANGUAGE:Englisch, Detusch\n\
                 #GENRE:POP\n#MP3:a.mp3\n#BPM:300\n: 0 4 0 la\nE\n";
        let e = ChartEdit {
            rules: rules(),
            case_map: Some(&map),
            origins: vec!["Juno".into(), "Felix".into()],
            ..Default::default()
        };
        let o = fix(t, &e);
        assert!(o.text.contains("#LANGUAGE:English, German\n"), "{}", o.text);
        assert!(o.text.contains("#GENRE:Pop\n"));
        assert!(!o.text.lines().any(|l| l.starts_with("#VERSION")));
        assert!(o.text.contains("#COMMENT:#VERSION: 1,00 (by Cuba)\n"));
        assert!(o.text.contains("#ULTRAGECKO-ORIGIN:Juno, Felix\n"));
        let p = song::parse_str(&o.text);
        assert!(p.is_playable());
        assert!(
            !p.diagnostics
                .iter()
                .any(|d| d.kind == DiagnosticKind::Version)
        );
        assert_eq!(
            p.song.headers.extra_value(ORIGIN_HEADER),
            Some("Juno, Felix")
        );
        // Lenient version is completed; existing comment is extended.
        let t2 =
            "#VERSION:1.0\n#COMMENT:hi\n#TITLE:x\n#ARTIST:y\n#MP3:a.mp3\n#BPM:300\n: 0 4 0 la\nE\n";
        let o2 = fix(t2, &base_edit());
        assert!(
            o2.text.starts_with("#VERSION:1.0.0\n#COMMENT:hi\n"),
            "{}",
            o2.text
        );
        let t3 =
            "#VERSION:abc\n#COMMENT:hi\n#TITLE:x\n#ARTIST:y\n#MP3:a.mp3\n#BPM:300\n: 0 4 0 la\nE\n";
        assert!(
            fix(t3, &base_edit())
                .text
                .contains("#COMMENT:hi | #VERSION: abc\n")
        );
        // Existing origin header is merged.
        let t4 =
            "#TITLE:x\n#ARTIST:y\n#ULTRAGECKO-ORIGIN:Rosa\n#MP3:a.mp3\n#BPM:300\n: 0 4 0 la\nE\n";
        let o4 = fix(t4, &e);
        assert!(
            o4.text.contains("#ULTRAGECKO-ORIGIN:Juno, Felix, Rosa\n"),
            "{}",
            o4.text
        );
    }

    #[test]
    fn media_changes() {
        let t = "#TITLE:x\n#ARTIST:y\n#MP3:A.MP3\n#VIDEO:gone.avi\n#COVER:c.jpg\n#BPM:300\n: 0 4 0 la\nE\n";
        let mut e = base_edit();
        e.rules.origin_header = false;
        e.media.insert(
            "MP3".into(),
            MediaChange::Set {
                value: "y - x.mp3".into(),
                rule: "naming",
            },
        );
        e.media.insert(
            "VIDEO".into(),
            MediaChange::Drop {
                rule: "drop_missing_media",
            },
        );
        e.video_gap = None;
        let o = fix(t, &e);
        assert!(o.text.contains("#MP3:y - x.mp3\n") && !o.text.contains("VIDEO"));
        assert!(o.fixes.iter().any(|f| f.rule == "drop_missing_media"));
        // Borrowed video with its gap.
        let mut e2 = base_edit();
        e2.rules.origin_header = false;
        e2.media.insert(
            "VIDEO".into(),
            MediaChange::Set {
                value: "v.mp4".into(),
                rule: "combine",
            },
        );
        e2.video_gap = Some("1.5".into());
        let o2 = fix(t, &e2);
        assert!(
            o2.text.contains("#VIDEO:v.mp4\n#VIDEOGAP:1.5\n"),
            "{}",
            o2.text
        );
    }

    #[test]
    fn parser_corrections_as_line_edits() {
        // Note at beat 0 lasts 6 beats but the next one starts at 4; the
        // break at 3 is inside the next note's line start.
        let t = "#TITLE:x\n#ARTIST:y\n#MP3:a.mp3\n#BPM:300\n: 0 6 0 la\n: 4 2 0 la\n- 5\n: 10 2 0 la\nE\n";
        let orig = song::parse_str(t);
        let mut e = base_edit();
        e.rules.origin_header = false;
        let o = fix(t, &e);
        assert!(
            o.text.contains(": 0 4 0 la\n: 4 2 0 la\n- 6\n"),
            "{}",
            o.text
        );
        let re = song::parse_str(&o.text);
        assert_eq!(re.song.voices, orig.song.voices);
        assert!(!re.diagnostics.iter().any(|d| matches!(
            d.kind,
            DiagnosticKind::OverlappingNotes | DiagnosticKind::MisplacedLineBreak
        )));
        e.rules.parser_corrections = false;
        assert!(!fix(t, &e).changed);
    }

    #[test]
    fn implicit_duet_gets_markers() {
        let mut t = String::from("#TITLE:x\n#ARTIST:y\n#MP3:a.mp3\n#BPM:300\n");
        for part in 0..2 {
            for i in 0..10 {
                t.push_str(&format!(": {} 2 0 la{part}\n", i * 4));
                if i % 3 == 2 {
                    t.push_str(&format!("- {}\n", i * 4 + 3));
                }
            }
            if part == 0 {
                t.push_str("- 40\n");
            }
        }
        t.push_str("E\n");
        let orig = song::parse_str(&t);
        assert!(orig.song.is_duet());
        let mut e = base_edit();
        e.rules.origin_header = false;
        let o = fix(&t, &e);
        assert!(o.text.contains("#BPM:300\nP1\n: 0 2 0 la0"), "{}", o.text);
        assert!(o.text.contains("la0\nP2\n: 0 2 0 la1"), "{}", o.text);
        let re = song::parse_str(&o.text);
        assert_eq!(re.song.voices, orig.song.voices);
        assert!(
            !re.diagnostics
                .iter()
                .any(|d| d.kind == DiagnosticKind::ImplicitDuet)
        );
        assert!(o.fixes.iter().any(|f| f.rule == "explicit_duet"));
        e.rules.explicit_duet = false;
        e.rules.parser_corrections = false;
        assert!(!fix(&t, &e).changed);
    }

    #[test]
    fn relative_mode_falls_back_to_full_rewrite() {
        let t = "#TITLE:x\n#ARTIST:y\n#MP3:a.mp3\n#BPM:300\n#RELATIVE:YES\n\
                 : 0 6 0 la\n: 4 2 0 la\n- 8 8\n: 0 2 0 la\nE\n";
        let orig = song::parse_str(t);
        let o = fix(t, &base_edit());
        let re = song::parse_str(&o.text);
        assert_eq!(re.song.voices, orig.song.voices);
        assert!(!o.text.contains("RELATIVE"));
        assert!(o.fixes.iter().any(|f| f.after.contains("serializer")));
    }
}
