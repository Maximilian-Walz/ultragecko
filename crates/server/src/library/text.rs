//! Text helpers: accent/case folding for sort keys and filters, file name
//! keys for case-insensitive media lookup, and the content-derived song id.

use sha2::{Digest, Sha256};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

/// Folds text for sorting and exact-value filters: compatibility
/// decomposition, combining marks removed, lowercased, a few letters without
/// decomposition mapped to ASCII (`ß` → `ss`, `ł` → `l`, ...), whitespace
/// collapsed. `"Beyoncé  Knowles"` → `"beyonce knowles"`.
pub fn fold(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending_space = false;
    for c in s.nfkd().filter(|c| !is_combining_mark(*c)) {
        if c.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        for l in c.to_lowercase() {
            match extra_fold(l) {
                Some(f) => out.push_str(f),
                None => out.push(l),
            }
        }
    }
    out
}

/// Letters that Unicode does not decompose into base letter + mark, so
/// neither NFKD nor SQLite's `remove_diacritics` folds them.
fn extra_fold(c: char) -> Option<&'static str> {
    Some(match c {
        'ß' => "ss",
        'æ' => "ae",
        'œ' => "oe",
        'ø' => "o",
        'ł' => "l",
        'đ' => "d",
        'ð' => "d",
        'þ' => "th",
        'ı' => "i",
        _ => return None,
    })
}

/// Whether [`fold`] maps a letter of `s` to something FTS5's own folding
/// would not; such titles get a folded copy in the search index.
pub fn needs_extra_fold(s: &str) -> bool {
    s.chars()
        .flat_map(char::to_lowercase)
        .any(|c| extra_fold(c).is_some())
}

/// Key for case-insensitive file name matching. NFC first, so names written
/// on macOS (decomposed) match headers written elsewhere (composed).
pub fn name_key(s: &str) -> String {
    s.nfc().flat_map(char::to_lowercase).collect()
}

/// Number of hex characters in a song id (96 bits).
pub const SONG_ID_LEN: usize = 24;

/// The stable song id: the first 96 bits of SHA-256 over the normalized
/// decoded text, as lowercase hex.
///
/// Normalization makes the id independent of how the file was stored:
/// the text is hashed after decoding (so a Windows-1252 file and its UTF-8
/// conversion hash the same), without a byte order mark, with CRLF/CR line
/// endings turned into LF, without `#ENCODING:` header lines (they describe
/// the storage, not the song) and without trailing empty lines. Everything
/// else, including trailing spaces in lyrics, is significant.
pub fn song_id(decoded: &str) -> String {
    let text = decoded.strip_prefix('\u{FEFF}').unwrap_or(decoded);
    let mut hasher = Sha256::new();
    let mut blank_run = 0usize;
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    for line in normalized.split('\n') {
        if is_encoding_header(line) {
            continue;
        }
        if line.trim().is_empty() {
            blank_run += 1;
            continue;
        }
        for _ in 0..blank_run {
            hasher.update(b"\n");
        }
        blank_run = 0;
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    let digest = hasher.finalize();
    hex::encode(&digest[..SONG_ID_LEN / 2])
}

fn is_encoding_header(line: &str) -> bool {
    let t = line.trim_start();
    t.len() >= 10
        && t.as_bytes()[0] == b'#'
        && t[1..]
            .get(..9)
            .is_some_and(|k| k.eq_ignore_ascii_case("ENCODING:"))
}

/// Whether `s` looks like a song id (used to reject junk before touching the database).
pub fn is_song_id(s: &str) -> bool {
    s.len() == SONG_ID_LEN
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folding() {
        assert_eq!(fold("  Beyoncé \t Knowles "), "beyonce knowles");
        assert_eq!(fold("MÖTLEY CRÜE"), "motley crue");
        assert_eq!(fold("Ǆ"), "dz");
        assert_eq!(fold("Straße Łódź Ærø"), "strasse lodz aero");
        assert!(needs_extra_fold("STRAẞE") && !needs_extra_fold("Beyoncé"));
    }

    #[test]
    fn name_keys_match_nfd() {
        assert_eq!(name_key("Gru\u{308}sse.MP3"), name_key("Grüsse.mp3"));
    }

    #[test]
    fn id_ignores_storage_details() {
        let a = song_id("#TITLE:Ä\n#ENCODING:CP1252\n: 0 1 0 x \nE\n");
        let b = song_id("\u{FEFF}#TITLE:Ä\r\n: 0 1 0 x \r\nE\r\n\r\n\r\n");
        assert_eq!(a, b);
        assert_ne!(
            a,
            song_id("#TITLE:Ä\n: 0 1 0 x\nE\n"),
            "trailing lyric space matters"
        );
        assert_ne!(
            a,
            song_id("#TITLE:Ä\n\n: 0 1 0 x \nE\n"),
            "inner blank lines matter"
        );
        assert!(is_song_id(&a));
    }
}
