//! Name-based song identity: normalised artist and title keys.
//!
//! The keys ignore case, accents and punctuation, featured artists
//! (`feat.`, `ft.`, `featuring`, `with` in brackets) and neutral bracketed
//! suffixes such as `[VIDEO]`, `(Karaoke)`, `[SingStar]` or a year. Markers
//! that make a different song (`duet`, `live`, `acoustic`, `remix`, a
//! language version, ...) are kept apart as the *variant*, so a duet or a
//! live version never counts as a duplicate of the studio solo version.

use crate::library::text::fold;

/// Normalised identity of a song by name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NameKey {
    /// Primary artists (featured artists removed), each normalised.
    pub artists: Vec<String>,
    /// Normalised base title.
    pub title: String,
    /// Sorted variant markers.
    pub variant: Vec<String>,
}

/// Lowercase, accents removed, `&` → `and`, apostrophes dropped, other
/// punctuation → space, whitespace collapsed.
pub fn norm(s: &str) -> String {
    // Apostrophe look-alikes first: NFKD turns `´` into a space + accent.
    let s: String = s
        .chars()
        .filter(|c| !matches!(c, '\'' | '’' | '`' | '´' | '‘' | 'ʼ'))
        .collect();
    let f = fold(&s);
    let mut out = String::with_capacity(f.len());
    for c in f.chars() {
        match c {
            '\'' | '’' | '`' | '´' | '‘' => {}
            '&' | '+' => out.push_str(" and "),
            c if c.is_alphanumeric() => out.push(c),
            _ => out.push(' '),
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

const FEAT: [&str; 5] = ["feat", "ft", "featuring", "duet with", "with"];

/// What a bracketed part (or ` - suffix`) of a title means.
#[derive(Debug, PartialEq, Eq)]
enum Part {
    /// Different song: keep as variant marker.
    Variant(String),
    /// Same song: ignore.
    Neutral,
    /// Featured artist: ignore.
    Featuring,
    /// Not recognised: part of the title.
    Title,
}

fn classify(inner: &str) -> Part {
    let n = norm(inner);
    if n.is_empty() {
        return Part::Neutral;
    }
    let words: Vec<&str> = n.split(' ').collect();
    let first = words[0];
    if FEAT
        .iter()
        .any(|f| n == *f || n.starts_with(&format!("{f} ")))
        || first == "featuring"
    {
        return Part::Featuring;
    }
    let has = |w: &str| words.contains(&w);
    if has("duet") || has("duett") {
        return Part::Variant("duet".into());
    }
    if has("live") || has("concert") || has("mtv") && has("unplugged") {
        return Part::Variant("live".into());
    }
    if has("acoustic") || has("unplugged") || has("akustik") {
        return Part::Variant("acoustic".into());
    }
    if has("instrumental") {
        return Part::Variant("instrumental".into());
    }
    if has("medley") {
        return Part::Variant("medley".into());
    }
    if has("remix") || has("rmx") || (has("mix") && !has("radio")) {
        return Part::Variant(format!("remix:{n}"));
    }
    const LANGS: [&str; 16] = [
        "german", "deutsch", "deutsche", "english", "englisch", "spanish", "espanol", "french",
        "francais", "italian", "italiano", "dutch", "swedish", "japanese", "polish", "russian",
    ];
    if (has("version") || has("versione") || has("fassung"))
        && words.iter().any(|w| LANGS.contains(w))
    {
        return Part::Variant(format!("lang:{n}"));
    }
    if has("extended") || has("long") || has("short") || has("christmas") || has("xmas") {
        return Part::Variant(n);
    }
    const NEUTRAL: [&str; 30] = [
        "video",
        "karaoke",
        "singstar",
        "official",
        "hd",
        "hq",
        "720p",
        "1080p",
        "explicit",
        "clean",
        "remastered",
        "remaster",
        "radio",
        "edit",
        "single",
        "album",
        "version",
        "ps2",
        "ps3",
        "sc",
        "us",
        "uk",
        "lyrics",
        "audio",
        "cover",
        "film",
        "movie",
        "musical",
        "ost",
        "dvd",
    ];
    if words.iter().all(|w| {
        NEUTRAL.contains(w) || w.chars().all(|c| c.is_ascii_digit()) || *w == "rock" || *w == "band"
    }) {
        return Part::Neutral;
    }
    Part::Title
}

/// Splits `title` into the base title and its variant markers.
pub fn split_title(title: &str) -> (String, Vec<String>) {
    let mut base = String::new();
    let mut variant = Vec::new();
    let mut rest = title;
    // Bracketed parts anywhere.
    while let Some(open) = rest.find(['(', '[', '{']) {
        let close_ch = match rest.as_bytes()[open] {
            b'(' => ')',
            b'[' => ']',
            _ => '}',
        };
        let Some(len) = rest[open + 1..].find(close_ch) else {
            break;
        };
        let inner = &rest[open + 1..open + 1 + len];
        base.push_str(&rest[..open]);
        match classify(inner) {
            Part::Variant(v) => variant.push(v),
            Part::Neutral | Part::Featuring => {}
            Part::Title => {
                base.push(' ');
                base.push_str(inner);
            }
        }
        base.push(' ');
        rest = &rest[open + 1 + len + 1..];
    }
    base.push_str(rest);
    // A ` - Live` style suffix.
    let mut base_str = base;
    if let Some(i) = base_str.rfind(" - ") {
        let suffix = base_str[i + 3..].to_string();
        match classify(&suffix) {
            Part::Variant(v) => {
                variant.push(v);
                base_str.truncate(i);
            }
            Part::Neutral | Part::Featuring if !norm(&suffix).is_empty() => base_str.truncate(i),
            _ => {}
        }
    }
    // `Title feat. X` without brackets.
    let lowered = format!(" {} ", fold(&base_str));
    for marker in [" feat. ", " feat ", " ft. ", " ft ", " featuring "] {
        if let Some(i) = lowered.find(marker) {
            // `lowered` has one extra leading space; fold keeps char
            // boundaries only for ASCII, so cut on the folded string.
            base_str = lowered[1..i].to_string();
            break;
        }
    }
    variant.sort();
    variant.dedup();
    (norm(&base_str), variant)
}

/// Primary artists of an artist header: featured artists removed, split on
/// `&`, `and`, `,`, `x`, `vs`, `with`, `+`; each normalised; a leading `the`
/// dropped.
pub fn split_artists(artist: &str) -> Vec<String> {
    let f = format!(" {} ", fold(artist));
    let mut main = f.as_str();
    for marker in [
        " feat. ",
        " feat ",
        " ft. ",
        " ft ",
        " featuring ",
        "(feat",
        "(ft",
        "[feat",
    ] {
        if let Some(i) = main.find(marker) {
            main = &main[..i];
        }
    }
    let replaced = format!(" {} ", main)
        .replace(" & ", " | ")
        .replace(" and ", " | ")
        .replace(" und ", " | ")
        .replace(", ", " | ")
        .replace(" x ", " | ")
        .replace(" vs. ", " | ")
        .replace(" vs ", " | ")
        .replace(" with ", " | ")
        .replace(" + ", " | ");
    let mut out: Vec<String> = replaced
        .split('|')
        .map(|a| {
            let n = norm(a);
            n.strip_prefix("the ").map(str::to_owned).unwrap_or(n)
        })
        .filter(|a| !a.is_empty())
        .collect();
    if out.is_empty() {
        out.push(norm(artist));
    }
    out.sort();
    out.dedup();
    out
}

/// The name key of a chart. `duet` adds the `duet` marker (a chart with
/// two voices is a different song from the solo chart of the same title).
pub fn name_key(artist: &str, title: &str, duet: bool) -> NameKey {
    let (title, mut variant) = split_title(title);
    if duet {
        variant.push("duet".into());
    }
    // A featured artist in the title is not part of the identity, but a
    // `(feat. X)` in the artist header is removed by split_artists already.
    variant.sort();
    variant.dedup();
    NameKey {
        artists: split_artists(artist),
        title,
        variant,
    }
}

impl NameKey {
    /// Keys under which this song is grouped (one per primary artist).
    pub fn group_keys(&self) -> Vec<String> {
        self.artists
            .iter()
            .map(|a| format!("{a}\u{1}{}\u{1}{}", self.title, self.variant.join(",")))
            .collect()
    }

    /// Same base title and variant, and at least one primary artist in common.
    pub fn matches(&self, other: &Self) -> bool {
        self.title == other.title
            && self.variant == other.variant
            && self.artists.iter().any(|a| other.artists.contains(a))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(a: &str, t: &str) -> NameKey {
        name_key(a, t, false)
    }

    #[test]
    fn same_song_variants_of_writing() {
        let base = key("Clean Bandit feat. Zara Larsson", "Symphony");
        for (a, t) in [
            ("Clean Bandit Ft. Zara Larsson", "Symphony"),
            ("CLEAN BANDIT", "Symphony (feat. Zara Larsson)"),
            ("Clean Bandit", "Symphony [VIDEO]"),
            ("Clean Bandit & Zara Larsson", "Symphony"),
            ("Clean Bandit", "Symphony (Radio Edit)"),
            ("Clean Bandit", "Symphony [SingStar]"),
            ("Clean Bandit", "Symphony (2017)"),
        ] {
            assert!(key(a, t).matches(&base), "{a} - {t}: {:?}", key(a, t));
        }
        assert!(key("Beyoncé", "Halo").matches(&key("BEYONCE", "Halo!")));
        assert!(key("The Beatles", "Let It Be").matches(&key("Beatles", "Let it be")));
        assert!(
            key("Simon & Garfunkel", "Mrs. Robinson")
                .matches(&key("Simon and Garfunkel", "Mrs Robinson"))
        );
        assert!(key("ABBA", "Money, Money, Money").matches(&key("ABBA", "Money Money Money")));
        assert!(key("Galantis", "Runaway (U & I)").matches(&key("Galantis", "Runaway (U and I)")));
        assert!(
            key("Modern Talking", "You're My Heart, You're My Soul")
                .matches(&key("Modern Talking", "You´re my heart, you´re my soul"))
        );
    }

    #[test]
    fn variants_are_different_songs() {
        let studio = key("Queen", "Bohemian Rhapsody");
        for t in [
            "Bohemian Rhapsody (Live)",
            "Bohemian Rhapsody [DUET]",
            "Bohemian Rhapsody - Live at Wembley",
            "Bohemian Rhapsody (Acoustic)",
            "Bohemian Rhapsody (Club Remix)",
            "Bohemian Rhapsody (Deutsche Version)",
        ] {
            assert!(!key("Queen", t).matches(&studio), "{t}");
        }
        assert!(!name_key("Queen", "Bohemian Rhapsody", true).matches(&studio));
        assert!(
            name_key("Queen", "Bohemian Rhapsody [DUET]", true).matches(&name_key(
                "Queen",
                "Bohemian Rhapsody (Duet)",
                false
            ))
        );
        // Unknown bracket content is part of the title.
        assert!(!key("Galantis", "Runaway (U & I)").matches(&key("Galantis", "Runaway")));
        assert!(!key("ABBA", "Mamma Mia").matches(&key("Queen", "Mamma Mia")));
    }

    #[test]
    fn artist_order_does_not_matter() {
        let a = key("The Chainsmokers & Coldplay", "Something Just Like This");
        let b = key(
            "Coldplay feat. The Chainsmokers",
            "Something Just Like This",
        );
        assert!(a.matches(&b));
    }
}
