//! Song tags: everything that describes a chart's *version* is a tag shown
//! after the artist, and the displayed title is only the song's name.
//!
//! Computed at scan time from the chart's own headers (stored in the index):
//!
//! - the **display title**: `#TITLE` without trailing duet markers
//!   (`[DUET]`, `(Duett)`), version markers (`(Live)`, `(Radio Edit)`), junk
//!   markers (`[VIDEO]`, `[Karaoke]`) and featured artists (`(feat. X)`,
//!   ` ft. X`), see [`clean_title`];
//! - the **display artist**: `#ARTIST`, plus `feat. X` when the title named
//!   featured artists and the artist does not ([`display_artist`]);
//! - the **version tags**: `#RENDITION` if present (format specification
//!   v1.1, section A.16: "allows a song to be precisely associated with a
//!   specific recording", examples "live", "radio edit", "extended
//!   version"), else the version markers of the title;
//! - the **group key** of same-song charts ([`group_key`]): artist and
//!   display title folded, without featured artists, a leading "The" and
//!   punctuation.
//!
//! - the **"known from" tag**: the `#ULTRAGECKO-FROM` header (a film,
//!   musical, show or event), unless the artist is that name already
//!   ([`from_name`]).
//!
//! Computed per request among the charts of a group ([`song_tags`]): the
//! language or the length when nothing else tells two charts apart.
//!
//! `#EDITION` is never a tag: in real libraries it names game discs and song
//! packs. Files are never changed.
//!
//! Not done (and where it would go): a language tag on songs without a
//! same-song chart (a rule in [`song_tags`] that does not look at `others`).

use crate::{
    api::types::{SongTag, TagKind},
    consolidate::{doctor::map_language, identity::norm},
    library::text::fold,
};

/// What a bracketed part at the end of a title means.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Marker {
    /// `[DUET]`, `(Duett)`: hidden (the duet tag comes from the voices).
    Duet,
    /// `[VIDEO]`, `(Karaoke)`: hidden, says nothing about the song.
    Junk,
    /// `(Live)`, `(Radio Edit)`, `(Club Remix)`: hidden, becomes a tag with this text.
    Version(String),
    /// `(feat. X)`: hidden, moves to the artist line; ignored when grouping.
    Featuring,
    /// Anything else (`(Part II)`, `(500 Miles)`): part of the title.
    Title,
}

/// A title split into what to show and what its markers said.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CleanTitle {
    /// The title without the hidden markers.
    pub display: String,
    /// Display texts of the version markers, in title order.
    pub versions: Vec<String>,
    /// The title had a duet marker.
    pub duet_marker: bool,
    /// Featured artists named in the title (`(feat. X)`, ` ft. X`), as written.
    pub featuring: Vec<String>,
}

/// Lowercase markers that start a featured-artist tail inside a name.
const FEAT_INLINE: [&str; 5] = [" feat. ", " feat ", " ft. ", " ft ", " featuring "];

/// The featured artists of a `feat. X` text: without the `feat.` word.
fn feat_name(inner: &str) -> String {
    let t = inner.trim();
    let mut parts = t.splitn(2, char::is_whitespace);
    let first = parts.next().unwrap_or("").to_lowercase();
    if ["feat.", "feat", "ft.", "ft", "featuring"].contains(&first.as_str()) {
        parts.next().unwrap_or("").trim().to_string()
    } else {
        t.to_string()
    }
}

/// Where an unbracketed ` feat. X` tail starts in `s`, and X.
fn feat_tail(s: &str) -> Option<(usize, String)> {
    let lowered = s.to_lowercase();
    for marker in FEAT_INLINE {
        // Lowercasing can change byte lengths; cut only where both agree.
        if let Some(i) = lowered.find(marker)
            && s.is_char_boundary(i)
            && s[i..].to_lowercase().starts_with(marker)
        {
            let x = feat_name(&s[i..]);
            if !x.is_empty() {
                return Some((i, x));
            }
        }
    }
    None
}

const DUET: &[&str] = &[
    "duet",
    "duett",
    "duetto",
    "dueto",
    "duet version",
    "duett version",
    "duettversion",
];

const JUNK: &[&str] = &[
    "video",
    "music video",
    "official video",
    "official music video",
    "videoclip",
    "mv",
    "karaoke",
    "karaoke version",
    "hd",
    "hq",
    "lyrics",
    "ultrastar",
];

/// Version markers that are a whole bracket content.
const VERSION_EXACT: &[&str] = &[
    "live",
    "unplugged",
    "acoustic",
    "edit",
    "radio edit",
    "extended",
    "demo",
    "instrumental",
    "a cappella",
    "a capella",
    "acappella",
    "acapella",
    "remix",
    "remaster",
    "remastered",
];

/// Version markers that end a bracket content after other words:
/// `<X> remix`, `<X> mix`, `<X> version`, `<X> edit`, `<X> remaster(ed)`,
/// `<X> unplugged`, `<X> demo`.
const VERSION_SUFFIX: &[&str] = &[
    "remix",
    "mix",
    "version",
    "edit",
    "remaster",
    "remastered",
    "unplugged",
    "demo",
];

/// At most this many words before a suffix (longer text is a subtitle).
const MAX_SUFFIX_WORDS: usize = 5;

/// Words written in lower case inside a version tag (proper names keep
/// their case: "Robin Schulz remix", "English version").
const LOWER_WORDS: &[&str] = &[
    "live",
    "unplugged",
    "acoustic",
    "edit",
    "radio",
    "extended",
    "demo",
    "instrumental",
    "a",
    "cappella",
    "capella",
    "acappella",
    "acapella",
    "remix",
    "mix",
    "version",
    "remaster",
    "remastered",
    "short",
    "long",
    "single",
    "album",
    "original",
    "club",
    "dance",
    "video",
    "at",
    "in",
    "from",
    "on",
];

/// Bracket content folded for matching: accents and case folded, `-` and
/// `_` as spaces, whitespace collapsed, a trailing `.` dropped.
fn match_key(inner: &str) -> String {
    let f = fold(&inner.replace(['-', '_', '\u{2010}', '\u{2013}'], " "));
    f.trim_end_matches('.').trim().to_string()
}

/// Classifies the content of one bracketed part.
pub fn classify(inner: &str) -> Marker {
    let k = match_key(inner);
    if k.is_empty() {
        return Marker::Title;
    }
    if ["feat. ", "feat ", "ft. ", "ft ", "featuring "]
        .iter()
        .any(|p| k.starts_with(p))
    {
        return Marker::Featuring;
    }
    if DUET.contains(&k.as_str()) {
        return Marker::Duet;
    }
    if JUNK.contains(&k.as_str()) {
        return Marker::Junk;
    }
    if is_version(&k) {
        return Marker::Version(version_text(inner));
    }
    Marker::Title
}

fn is_version(k: &str) -> bool {
    if VERSION_EXACT.contains(&k) {
        return true;
    }
    let words: Vec<&str> = k.split(' ').collect();
    // "Live at Wembley", "Live in Paris", "Remastered 2011".
    if words.len() >= 3 && words[0] == "live" && ["at", "in", "from", "on"].contains(&words[1]) {
        return true;
    }
    if words.len() == 2 && matches!(words[0], "remastered" | "remaster") && is_year(words[1]) {
        return true;
    }
    let last = words[words.len() - 1];
    words.len() >= 2
        && words.len() <= MAX_SUFFIX_WORDS + 1
        && VERSION_SUFFIX.contains(&last)
        && !words.contains(&"feat")
        && !words.contains(&"feat.")
}

fn is_year(w: &str) -> bool {
    w.len() == 4 && w.bytes().all(|b| b.is_ascii_digit())
}

/// The tag text of a version marker: whitespace collapsed, vocabulary words
/// in lower case, other words as written (an all-caps marker is lowered
/// first), the first letter upper case. `(RADIO EDIT)` → `Radio edit`,
/// `(Phats & Small Remix)` → `Phats & Small remix`.
pub fn version_text(inner: &str) -> String {
    let collapsed = inner.split_whitespace().collect::<Vec<_>>().join(" ");
    let letters: Vec<char> = collapsed.chars().filter(|c| c.is_alphabetic()).collect();
    let all_caps = letters.len() > 1 && letters.iter().all(|c| !c.is_lowercase());
    let base = if all_caps {
        collapsed.to_lowercase()
    } else {
        collapsed
    };
    let words: Vec<String> = base
        .split(' ')
        .map(|word| {
            word.split('-')
                .map(|w| {
                    let bare = fold(w.trim_matches(|c: char| !c.is_alphanumeric()));
                    if LOWER_WORDS.contains(&bare.as_str()) {
                        w.to_lowercase()
                    } else {
                        w.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join("-")
        })
        .collect();
    sentence_start(&words.join(" "))
}

/// The text with its first letter in upper case, the rest unchanged.
pub fn sentence_start(s: &str) -> String {
    let s = s.trim();
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// The bracketed parts at the end of `s` (`(…)` or `[…]`, nesting counted),
/// last first, as `(byte offset of the opening bracket, content)`. A part
/// that would leave nothing before it is not taken: a title that is only a
/// bracket stays a title.
fn trailing_groups(s: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut end = s.trim_end().len();
    loop {
        let t = &s[..end];
        let Some(close) = t.chars().last() else { break };
        let open_ch = match close {
            ')' => '(',
            ']' => '[',
            _ => break,
        };
        let mut depth = 0usize;
        let mut open_at = None;
        for (i, c) in t.char_indices().rev() {
            if c == close {
                depth += 1;
            } else if c == open_ch {
                depth -= 1;
                if depth == 0 {
                    open_at = Some(i);
                    break;
                }
            }
        }
        let Some(open) = open_at else { break };
        if s[..open].trim().is_empty() {
            break;
        }
        out.push((open, &t[open + 1..t.len() - 1]));
        end = s[..open].trim_end().len();
    }
    out
}

/// Splits a title into its display form and what its trailing markers say.
/// Only bracketed parts at the end count; duet, version, junk and
/// featured-artist markers among them are removed, every other part stays in
/// place; an unbracketed ` feat. X` tail is removed too.
pub fn clean_title(title: &str) -> CleanTitle {
    let out = with_inline_feat(clean_title_markers(title));
    if out.display.is_empty() {
        // Nothing but markers: keep the title as written.
        return CleanTitle {
            display: title.trim().to_string(),
            ..out
        };
    }
    out
}

/// The bracket markers part of [`clean_title`].
fn clean_title_markers(title: &str) -> CleanTitle {
    let groups = trailing_groups(title);
    let mut out = CleanTitle::default();
    if groups.is_empty() {
        out.display = title.trim().to_string();
        return out;
    }
    // Rebuild from the first trailing group on, title order.
    let head_end = groups.last().map_or(title.len(), |g| g.0);
    let mut display = title[..head_end].trim_end().to_string();
    let mut versions = Vec::new();
    let mut stripped = false;
    for (open, inner) in groups.iter().rev() {
        match classify(inner) {
            Marker::Duet => {
                out.duet_marker = true;
                stripped = true;
            }
            Marker::Junk => stripped = true,
            Marker::Version(v) => {
                versions.push(v);
                stripped = true;
            }
            Marker::Featuring => {
                out.featuring.push(feat_name(inner));
                stripped = true;
            }
            Marker::Title => {
                let close = open + 1 + inner.len() + 1;
                display.push(' ');
                display.push_str(&title[*open..close]);
            }
        }
    }
    out.display = if stripped {
        display.trim().to_string()
    } else {
        title.trim().to_string()
    };
    out.versions = versions;
    out
}

/// [`clean_title_markers`], then an unbracketed ` feat. X` tail of what is
/// left moves to [`CleanTitle::featuring`] too.
fn with_inline_feat(mut out: CleanTitle) -> CleanTitle {
    if let Some((i, x)) = feat_tail(&out.display) {
        out.display.truncate(i);
        out.display = out.display.trim_end().to_string();
        out.featuring.push(x);
    }
    out
}

/// The version tags of a chart: `#RENDITION` if it has one (sentence case),
/// else the title's version markers.
pub fn version_tags(rendition: Option<&str>, clean: &CleanTitle) -> Vec<String> {
    match rendition.map(str::trim).filter(|r| !r.is_empty()) {
        Some(r) => vec![sentence_start(
            &r.split_whitespace().collect::<Vec<_>>().join(" "),
        )],
        None => clean.versions.clone(),
    }
}

/// Removes featured-artist parts: `(feat. X)`, `[ft. X]` at the end and an
/// unbracketed ` feat. X` / ` ft. X` / ` featuring X` tail.
fn without_featuring(s: &str) -> String {
    let groups = trailing_groups(s);
    let mut kept = s.to_string();
    if !groups.is_empty() {
        let head_end = groups.last().map_or(s.len(), |g| g.0);
        kept = s[..head_end].trim_end().to_string();
        for (open, inner) in groups.iter().rev() {
            if classify(inner) != Marker::Featuring {
                kept.push(' ');
                kept.push_str(&s[*open..open + 1 + inner.len() + 1]);
            }
        }
    }
    let lowered = kept.to_lowercase();
    for marker in [" feat. ", " feat ", " ft. ", " ft ", " featuring "] {
        // Lowercasing can change byte lengths; cut only where both agree.
        if let Some(i) = lowered.find(marker)
            && kept.is_char_boundary(i)
            && kept[i..].to_lowercase().starts_with(marker)
        {
            kept.truncate(i);
            break;
        }
    }
    kept
}

/// The artist line: `#ARTIST`, plus ` feat. X` for featured artists named
/// in the title (unless the artist names featured artists itself), and the
/// featured artists as written (from the artist, else the title; empty if
/// none). Without an artist the line is just `feat. X`.
pub fn display_artist(artist: &str, clean: &CleanTitle) -> (String, String) {
    let artist = artist.trim();
    if let Some((_, x)) = feat_tail(artist) {
        return (artist.to_string(), x);
    }
    if clean.featuring.is_empty() {
        return (artist.to_string(), String::new());
    }
    let x = clean.featuring.join(" & ");
    let line = if artist.is_empty() {
        format!("feat. {x}")
    } else {
        format!("{artist} feat. {x}")
    };
    (line, x)
}

/// The `#ULTRAGECKO-FROM` name to show as a tag ("Known from …"): trimmed,
/// `None` when empty or when the artist is that name already (folded, a
/// leading "The" ignored).
pub fn from_name(from: Option<&str>, artist: &str) -> Option<String> {
    let f = from.map(str::trim).filter(|f| !f.is_empty())?;
    let key = |s: &str| without_the(norm(s));
    (key(f) != key(&without_featuring(artist))).then(|| f.to_string())
}

/// The text of a "known from" tag: `Known from Frozen`. ("From …" alone would
/// read like the origin, whose library a song came from.)
pub fn from_text(name: &str) -> String {
    format!("Known from {name}")
}

fn without_the(s: String) -> String {
    match s.strip_prefix("the ") {
        Some(rest) if !rest.is_empty() => rest.to_string(),
        _ => s,
    }
}

/// The key of same-song charts: artist and display title, each folded
/// (case, accents), punctuation and apostrophes ignored (`&` = `and`),
/// featured artists and a leading "The" removed. `display_title` is
/// [`CleanTitle::display`], so the stripped markers do not count either.
pub fn group_key(artist: &str, display_title: &str) -> String {
    let a = without_the(norm(&without_featuring(artist)));
    let t = without_the(norm(&without_featuring(display_title)));
    format!("{a}\u{1}{t}")
}

/// What [`song_tags`] needs of a chart.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TagFacts {
    pub duet: bool,
    /// Version tags (see [`version_tags`]).
    pub versions: Vec<String>,
    /// [`from_name`].
    pub from: Option<String>,
    /// Featured artists as shown on the artist line ([`display_artist`]).
    pub featuring: String,
    /// `#LANGUAGE` values.
    pub languages: Vec<String>,
    /// End of the last note.
    pub length_ms: Option<f64>,
}

/// A `#LANGUAGE` value as a plain English language name where known
/// (`Deutsch`, `de` → `German`), else as written with a capital first letter.
pub fn language_name(v: &str) -> String {
    map_language(v).map_or_else(|| sentence_start(v), str::to_owned)
}

/// `#LANGUAGE` values that say nothing about the language.
const NO_LANGUAGE: &[&str] = &["", "other", "others", "unknown", "none", "-", "?", "n/a"];

/// The chart's languages, mapped and folded, sorted; empty when unknown.
fn language_key(f: &TagFacts) -> Vec<String> {
    let mut k: Vec<String> = f
        .languages
        .iter()
        .map(|l| fold(&language_name(l)))
        .filter(|l| !NO_LANGUAGE.contains(&l.as_str()))
        .collect();
    k.sort();
    k.dedup();
    k
}

fn versions_key(f: &TagFacts) -> Vec<String> {
    f.versions.iter().map(|v| fold(v)).collect()
}

/// `m:ss`.
pub fn length_text(ms: f64) -> String {
    let secs = (ms / 1000.0).round() as u64;
    format!("{}:{:02}", secs / 60, secs % 60)
}

/// The tags of a chart among the other charts of its group (`others`: the
/// listed charts with the same [`group_key`], not this one):
///
/// 1. `Duet` on every chart with two or more voices;
/// 2. its version tags;
/// 3. "Known from …" ([`from_text`]);
/// 4. if another chart has the same duet flag, versions and "known from",
///    the language when both are known and differ, and the length (`m:ss`)
///    when one of them is still alike: same (or unknown) language and the
///    same featured artists (different featured artists show on the artist
///    line already).
pub fn song_tags(me: &TagFacts, others: &[TagFacts]) -> Vec<SongTag> {
    let mut tags = Vec::new();
    if me.duet {
        tags.push(SongTag {
            kind: TagKind::Duet,
            text: "Duet".into(),
        });
    }
    for v in &me.versions {
        tags.push(SongTag {
            kind: TagKind::Version,
            text: v.clone(),
        });
    }
    if let Some(f) = &me.from {
        tags.push(SongTag {
            kind: TagKind::From,
            text: from_text(f),
        });
    }
    let mine = versions_key(me);
    let from_key = |f: &TagFacts| f.from.as_deref().map(fold);
    let alike: Vec<&TagFacts> = others
        .iter()
        .filter(|o| o.duet == me.duet && versions_key(o) == mine && from_key(o) == from_key(me))
        .collect();
    if alike.is_empty() {
        return tags;
    }
    // Charts tell apart by language only when both languages are known.
    let lang = language_key(me);
    let differs = |o: &TagFacts| {
        let theirs = language_key(o);
        !lang.is_empty() && !theirs.is_empty() && theirs != lang
    };
    if alike.iter().any(|o| differs(o)) {
        let mut names: Vec<String> = Vec::new();
        for l in &me.languages {
            let n = language_name(l);
            if NO_LANGUAGE.contains(&fold(&n).as_str()) {
                continue;
            }
            if !names.iter().any(|x| fold(x) == fold(&n)) {
                names.push(n);
            }
        }
        tags.push(SongTag {
            kind: TagKind::Language,
            text: names.join(", "),
        });
    }
    let feat = norm(&me.featuring);
    if alike
        .iter()
        .any(|o| !differs(o) && norm(&o.featuring) == feat)
        && let Some(ms) = me.length_ms.filter(|ms| ms.is_finite() && *ms >= 0.0)
    {
        tags.push(SongTag {
            kind: TagKind::Length,
            text: length_text(ms),
        });
    }
    tags
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clean(t: &str) -> (String, Vec<String>, bool) {
        let c = clean_title(t);
        (c.display, c.versions, c.duet_marker)
    }

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn titles_lose_trailing_markers_only() {
        for (title, display, versions, duet) in [
            ("Slow Blink [DUET]", "Slow Blink", &[][..], true),
            ("Slow Blink (Duet)", "Slow Blink", &[], true),
            ("Slow Blink [Duett]", "Slow Blink", &[], true),
            ("Slow Blink(duet)", "Slow Blink", &[], true),
            ("Paper Moon (Live)", "Paper Moon", &["Live"], false),
            ("Paper Moon (live)", "Paper Moon", &["Live"], false),
            ("Paper Moon (LIVE) [DUET]", "Paper Moon", &["Live"], true),
            ("Paper Moon [VIDEO]", "Paper Moon", &[], false),
            ("Paper Moon [Karaoke]", "Paper Moon", &[], false),
            (
                "Paper Moon (Radio Edit)",
                "Paper Moon",
                &["Radio edit"],
                false,
            ),
            (
                "Paper Moon (Radio-Edit)",
                "Paper Moon",
                &["Radio-edit"],
                false,
            ),
            (
                "Paper Moon (RADIO EDIT)",
                "Paper Moon",
                &["Radio edit"],
                false,
            ),
            (
                "Paper Moon (Kip Vale Radio Edit)",
                "Paper Moon",
                &["Kip Vale radio edit"],
                false,
            ),
            (
                "Paper Moon (Phats & Small Remix)",
                "Paper Moon",
                &["Phats & Small remix"],
                false,
            ),
            (
                "Paper Moon (Speedy Mix)",
                "Paper Moon",
                &["Speedy mix"],
                false,
            ),
            (
                "Paper Moon (Weltmeister Version)",
                "Paper Moon",
                &["Weltmeister version"],
                false,
            ),
            (
                "Paper Moon (English Version)",
                "Paper Moon",
                &["English version"],
                false,
            ),
            (
                "Paper Moon (Extended Version)",
                "Paper Moon",
                &["Extended version"],
                false,
            ),
            ("Paper Moon (Acoustic)", "Paper Moon", &["Acoustic"], false),
            (
                "Paper Moon (Unplugged)",
                "Paper Moon",
                &["Unplugged"],
                false,
            ),
            (
                "Paper Moon (MTV Unplugged)",
                "Paper Moon",
                &["MTV unplugged"],
                false,
            ),
            (
                "Paper Moon (A Cappella)",
                "Paper Moon",
                &["A cappella"],
                false,
            ),
            (
                "Paper Moon (Instrumental)",
                "Paper Moon",
                &["Instrumental"],
                false,
            ),
            ("Paper Moon (Demo)", "Paper Moon", &["Demo"], false),
            (
                "Paper Moon (Short Version)",
                "Paper Moon",
                &["Short version"],
                false,
            ),
            (
                "Paper Moon (Remastered)",
                "Paper Moon",
                &["Remastered"],
                false,
            ),
            (
                "Paper Moon (Remastered 2011)",
                "Paper Moon",
                &["Remastered 2011"],
                false,
            ),
            (
                "Paper Moon (2011 Remaster)",
                "Paper Moon",
                &["2011 remaster"],
                false,
            ),
            (
                "Paper Moon (Live at the Harbour)",
                "Paper Moon",
                &["Live at the Harbour"],
                false,
            ),
            (
                "Paper Moon (Live) (Acoustic)",
                "Paper Moon",
                &["Live", "Acoustic"],
                false,
            ),
            // Not markers: part of the title.
            ("Paper Moon (Part II)", "Paper Moon (Part II)", &[], false),
            (
                "Paper Moon (500 Miles)",
                "Paper Moon (500 Miles)",
                &[],
                false,
            ),
            (
                "Paper Moon (Live Is Life)",
                "Paper Moon (Live Is Life)",
                &[],
                false,
            ),
            ("Paper Moon (Mix)", "Paper Moon (Mix)", &[], false),
            ("(I've Had) the Night", "(I've Had) the Night", &[], false),
            ("(Untitled)", "(Untitled)", &[], false),
            ("[Live]", "[Live]", &[], false),
            ("Snow ((Hey Oh))", "Snow ((Hey Oh))", &[], false),
            ("Snow (Hey (Oh)) [DUET]", "Snow (Hey (Oh))", &[], true),
            (
                "Lanterns (Live) Tonight",
                "Lanterns (Live) Tonight",
                &[],
                false,
            ),
            ("Broken (feat. Kip) [DUET]", "Broken", &[], true),
            ("Broken (Live) [feat. Kip]", "Broken", &["Live"], false),
            ("Broken feat. Kip Vale", "Broken", &[], false),
            (
                "Broken (Part II) [Live]",
                "Broken (Part II)",
                &["Live"],
                false,
            ),
            ("Unbalanced (Live", "Unbalanced (Live", &[], false),
            ("Unbalanced Live)", "Unbalanced Live)", &[], false),
            // Non-ASCII.
            ("Straße (Live)", "Straße", &["Live"], false),
            ("Ünïcödé [DUETT]", "Ünïcödé", &[], true),
            ("春の歌 (Live)", "春の歌", &["Live"], false),
            (
                "Canción (Versión Española)",
                "Canción (Versión Española)",
                &[],
                false,
            ),
            (
                "Canción (Spanish Version)",
                "Canción",
                &["Spanish version"],
                false,
            ),
            ("  Spaces  [DUET]  ", "Spaces", &[], true),
        ] {
            assert_eq!(
                clean(title),
                (display.to_string(), s(versions), duet),
                "{title}"
            );
        }
    }

    #[test]
    fn rendition_wins_over_title_markers() {
        let c = clean_title("Paper Moon (Live)");
        assert_eq!(
            version_tags(Some("live (Malmö 2024)"), &c),
            s(&["Live (Malmö 2024)"])
        );
        assert_eq!(version_tags(Some("  "), &c), s(&["Live"]));
        assert_eq!(version_tags(None, &clean_title("Paper Moon")), s(&[]));
    }

    #[test]
    fn group_keys_are_loose() {
        let k = |a: &str, t: &str| group_key(a, &clean_title(t).display);
        let base = k("The Placeholders", "California Dreaming'");
        assert_eq!(base, k("Placeholders", "california dreaming"));
        assert_eq!(
            base,
            k("PLACEHOLDERS feat. Kip", "California Dreaming [DUET]")
        );
        assert_eq!(base, k("The Placeholders", "California Dreaming (Live)"));
        assert_eq!(
            base,
            k("The Placeholders", "California Dreaming (feat. Kip Vale)")
        );
        assert_eq!(
            base,
            k("The Placeholders ft. Kip", "California Dreaming ft. Kip")
        );
        assert_eq!(base, k("The Placeholders", "California-Dreaming!"));
        assert_ne!(base, k("The Placeholders", "California Dreaming (Part II)"));
        assert_ne!(base, k("Other Band", "California Dreaming"));
        assert_eq!(k("Kip & Vale", "Ça va"), k("Kip and Vale", "Ca Va"));
        assert_eq!(k("Beyoncé", "Halo"), k("BEYONCE", "Halo"));
        // "The" alone is a name, not an article.
        assert_ne!(k("The", "x"), k("", "x"));
        // Feat. in a non-ASCII title.
        assert_eq!(k("Ä", "Größe FEAT. Ö"), k("Ä", "Größe"));
    }

    fn f(duet: bool, versions: &[&str], languages: &[&str], ms: Option<f64>) -> TagFacts {
        TagFacts {
            duet,
            versions: s(versions),
            languages: s(languages),
            length_ms: ms,
            ..Default::default()
        }
    }

    fn texts(t: &[SongTag]) -> Vec<String> {
        t.iter().map(|t| t.text.clone()).collect()
    }

    #[test]
    fn tags_tell_same_song_charts_apart() {
        let solo = f(false, &[], &["English"], Some(192_400.0));
        let duet = f(true, &[], &["English"], Some(185_000.0));
        // Duet on every duet, alone or not.
        assert_eq!(texts(&song_tags(&duet, &[])), s(&["Duet"]));
        assert_eq!(
            texts(&song_tags(&duet, std::slice::from_ref(&solo))),
            s(&["Duet"])
        );
        assert_eq!(
            texts(&song_tags(&solo, std::slice::from_ref(&duet))),
            s(&[])
        );
        assert_eq!(song_tags(&duet, &[])[0].kind, TagKind::Duet);
        // Versions always.
        let live = f(false, &["Live"], &["English"], Some(300_000.0));
        assert_eq!(texts(&song_tags(&live, &[])), s(&["Live"]));
        assert_eq!(
            texts(&song_tags(&live, std::slice::from_ref(&solo))),
            s(&["Live"])
        );
        // Same duet flag and versions: language when it differs.
        let es = f(false, &[], &["Español"], Some(200_000.0));
        let en = f(false, &[], &["english"], Some(201_000.0));
        assert_eq!(
            texts(&song_tags(&es, std::slice::from_ref(&en))),
            s(&["Spanish"])
        );
        assert_eq!(
            texts(&song_tags(&en, std::slice::from_ref(&es))),
            s(&["English"])
        );
        assert_eq!(
            song_tags(&es, std::slice::from_ref(&en))[0].kind,
            TagKind::Language
        );
        // Else the length.
        let two = f(true, &[], &["English"], Some(61_000.0));
        assert_eq!(
            texts(&song_tags(&duet, std::slice::from_ref(&two))),
            s(&["Duet", "3:05"])
        );
        assert_eq!(
            song_tags(&duet, std::slice::from_ref(&two))[1].kind,
            TagKind::Length
        );
        // Language and length when both are needed.
        let en2 = f(false, &[], &["English"], Some(65_000.0));
        assert_eq!(
            texts(&song_tags(&en, &[es.clone(), en2.clone()])),
            s(&["English", "3:21"])
        );
        // Unknown language (also on the other chart): no language tag, the
        // length instead; no length known: nothing.
        let none = f(false, &[], &["Other"], None);
        assert_eq!(texts(&song_tags(&none, std::slice::from_ref(&en))), s(&[]));
        assert_eq!(
            texts(&song_tags(&en, std::slice::from_ref(&none))),
            s(&["3:21"])
        );
        assert_eq!(
            texts(&song_tags(&none, std::slice::from_ref(&none))),
            s(&[])
        );
        // Language names are compared after mapping.
        let de1 = f(false, &[], &["Deutsch"], Some(1000.0));
        let de2 = f(false, &[], &["German"], Some(2000.0));
        assert_eq!(
            texts(&song_tags(&de1, std::slice::from_ref(&de2))),
            s(&["0:01"])
        );
        assert_eq!(language_name("klingon"), "Klingon");
        // Known from: always shown, and a chart known from somewhere else is not alike.
        let film = TagFacts {
            from: Some("Ice Palace".into()),
            ..de1.clone()
        };
        assert_eq!(texts(&song_tags(&film, &[])), s(&["Known from Ice Palace"]));
        assert_eq!(song_tags(&film, &[])[0].kind, TagKind::From);
        assert_eq!(
            texts(&song_tags(&film, std::slice::from_ref(&de2))),
            s(&["Known from Ice Palace"])
        );
        // Different featured artists show on the artist line: no length needed.
        let kip = TagFacts {
            featuring: "Kip".into(),
            ..de1.clone()
        };
        let vale = TagFacts {
            featuring: "Vale".into(),
            ..de2.clone()
        };
        assert_eq!(texts(&song_tags(&kip, std::slice::from_ref(&vale))), s(&[]));
        assert_eq!(texts(&song_tags(&kip, std::slice::from_ref(&de2))), s(&[]));
    }

    #[test]
    fn featured_artists_move_to_the_artist_line() {
        let line = |a: &str, t: &str| {
            let c = clean_title(t);
            let (artist, feat) = display_artist(a, &c);
            (c.display, artist, feat)
        };
        let t = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        assert_eq!(
            line("Mona", "Glow (feat. Kip Vale)"),
            t("Glow", "Mona feat. Kip Vale", "Kip Vale")
        );
        assert_eq!(
            line("Mona", "Glow [ft. Kip]"),
            t("Glow", "Mona feat. Kip", "Kip")
        );
        assert_eq!(
            line("Mona", "Glow Featuring Kip & Vale"),
            t("Glow", "Mona feat. Kip & Vale", "Kip & Vale")
        );
        assert_eq!(
            line("Mona", "Glow (Part II) [feat. Kip] [DUET]"),
            t("Glow (Part II)", "Mona feat. Kip", "Kip")
        );
        // The artist names them already: as written.
        assert_eq!(
            line("Mona feat. Kip", "Glow (feat. Kip)"),
            t("Glow", "Mona feat. Kip", "Kip")
        );
        assert_eq!(
            line("Mona Ft. Kip", "Glow"),
            t("Glow", "Mona Ft. Kip", "Kip")
        );
        // No artist; a title that is only a featuring part; words that only look alike.
        assert_eq!(line("", "Glow (feat. Kip)"), t("Glow", "feat. Kip", "Kip"));
        assert_eq!(line("Mona", "feat. Kip"), t("feat. Kip", "Mona", ""));
        assert_eq!(
            line("Mona", "Left Feathers"),
            t("Left Feathers", "Mona", "")
        );
        assert_eq!(
            line("Mona", "Soft (Featherweight)"),
            t("Soft (Featherweight)", "Mona", "")
        );
    }

    #[test]
    fn known_from_names() {
        assert_eq!(
            from_name(Some(" Ice Palace "), "Mona"),
            Some("Ice Palace".into())
        );
        assert_eq!(from_name(Some("Ice Palace"), "The Ice Palace"), None);
        assert_eq!(from_name(Some("ice palace"), "Ice Palace feat. Kip"), None);
        assert_eq!(from_name(Some(""), "Mona"), None);
        assert_eq!(from_name(None, "Mona"), None);
        assert_eq!(from_text("Ice Palace"), "Known from Ice Palace");
    }
}
