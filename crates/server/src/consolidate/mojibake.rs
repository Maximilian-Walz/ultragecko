//! Repair of mojibake: UTF-8 text that was decoded as Windows-1252 or
//! Latin-1 and saved again, so `ä` reads `Ã¤` and `’` reads `â€™`.
//!
//! Repair is done per run of consecutive non-ASCII characters and only when
//! it is unambiguous: every character of the run must map back to one byte
//! (Windows-1252, or Latin-1 for C1 controls), and those bytes must form
//! valid UTF-8 that again contains non-ASCII characters. Real text almost
//! never passes that test: a single accented Latin-1 letter (`ä` = 0xE4) is
//! never valid UTF-8 on its own, and a valid two-byte sequence needs a lead
//! byte from `Â`..`ß`/`à`..`ï` followed by a continuation character from
//! `€`..`¿`, which is not how real words are spelled. Runs that fail are
//! left alone, so mixed text (repaired and genuine accents) works. Double
//! encoding is undone by repeating once.

use ultragecko_core::song::decode_windows_1252;

/// Maps a character back to the byte it was decoded from, if any.
fn to_byte(c: char) -> Option<u8> {
    let u = c as u32;
    if u < 0x80 || (0xA0..=0xFF).contains(&u) || (0x80..=0x9F).contains(&u) {
        return Some(u as u8);
    }
    // Windows-1252 0x80..0x9F specials.
    (0x80u8..=0x9F).find(|&b| decode_windows_1252(&[b]).starts_with(c))
}

/// Characters that typically start mojibake of a UTF-8 multi-byte sequence.
fn is_lead_char(c: char) -> bool {
    matches!(c as u32, 0xC2..=0xF4)
}

fn repair_run(run: &str) -> Option<String> {
    if !run.chars().any(is_lead_char) {
        return None;
    }
    let bytes: Option<Vec<u8>> = run.chars().map(to_byte).collect();
    let fixed = String::from_utf8(bytes?).ok()?;
    (!fixed.is_ascii() && fixed != run).then_some(fixed)
}

fn repair_once(s: &str) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    let mut changed = false;
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String, changed: &mut bool| {
        if run.is_empty() {
            return;
        }
        match repair_run(run) {
            Some(f) => {
                out.push_str(&f);
                *changed = true;
            }
            None => out.push_str(run),
        }
        run.clear();
    };
    for c in s.chars() {
        if c.is_ascii() {
            flush(&mut run, &mut out, &mut changed);
            out.push(c);
        } else {
            run.push(c);
        }
    }
    flush(&mut run, &mut out, &mut changed);
    changed.then_some(out)
}

/// Returns the repaired text, or `None` if nothing (unambiguous) was found.
pub fn repair(s: &str) -> Option<String> {
    let once = repair_once(s)?;
    Some(repair_once(&once).unwrap_or(once))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Produces mojibake the way it happens: UTF-8 bytes read as Windows-1252.
    fn garble(s: &str) -> String {
        decode_windows_1252(s.as_bytes())
    }

    #[test]
    fn positives() {
        for good in [
            "Für Elise",
            "Mädchen",
            "Straße",
            "Don’t Stop",
            "Beyoncé",
            "Ça plane pour moi",
            "Łódź",
            "„Gänsefüßchen“",
            "Señorita – live",
            "€uro",
            "Ich weiß, dass ich nicht weiß",
        ] {
            assert_eq!(repair(&garble(good)).as_deref(), Some(good), "{good}");
        }
        assert_eq!(repair("FÃ¼r Elise").as_deref(), Some("Für Elise"));
        assert_eq!(repair("Donâ€™t").as_deref(), Some("Don’t"));
        // Double encoding.
        assert_eq!(
            repair(&garble(&garble("Müller"))).as_deref(),
            Some("Müller")
        );
        // Mixed: one garbled run, one genuine accent.
        assert_eq!(
            repair("MÃ¼ller und Müller").as_deref(),
            Some("Müller und Müller")
        );
    }

    #[test]
    fn near_misses_are_left_alone() {
        for s in [
            "Für Elise",
            "Beyoncé",
            "Ça plane",
            "naïve café",
            "Señorita",
            "Ångström",
            "Ã",          // lone lead without continuation
            "Ã la carte", // lead followed by ASCII
            "Â",
            "© 2004 ®",
            "Ãx",
            "日本語",
            "Привет",
            "½ ¼",
            "Ð”Ð",     // incomplete sequence
            "Ã©Ã",     // trailing incomplete
            "Ãœber ä", // one run repairs ("Über"), handled below
        ] {
            if s == "Ãœber ä" {
                assert_eq!(repair(s).as_deref(), Some("Über ä"));
                continue;
            }
            assert_eq!(repair(s), None, "{s}");
        }
    }
}
