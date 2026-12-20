//! Folder and file names that are safe on Windows, FAT32/exFAT and ext4,
//! and collision handling (case-insensitive, as on Windows and FAT).

use std::collections::HashSet;

use unicode_normalization::UnicodeNormalization;

use crate::library::text::name_key;

/// Longest name component in characters (FAT/NTFS allow 255 UTF-16 units,
/// ext4 255 bytes; this leaves room for suffixes and multi-byte letters).
const MAX_CHARS: usize = 100;

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Maps the private-use characters macOS (Services for Macintosh) stores in
/// place of characters SMB/FAT cannot hold back to those characters.
pub fn unsfm(c: char) -> char {
    match c as u32 {
        0xF020 => '"',
        0xF021 => '*',
        0xF022 => ':',
        0xF023 => '<',
        0xF024 => '>',
        0xF025 => '?',
        0xF026 => '\\',
        0xF027 => '|',
        0xF028 | 0xF001..=0xF01F => ' ',
        0xF029 => '.',
        _ => c,
    }
}

/// Makes `name` a safe path component: NFC, no control characters, no
/// `<>:"/\|?*`, no leading/trailing dots or spaces, not a reserved device
/// name, at most [`MAX_CHARS`] characters. Never returns an empty string.
pub fn safe_component(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.nfc().map(unsfm) {
        match c {
            ':' => out.push_str(" -"),
            '/' | '\\' | '|' => out.push('-'),
            '"' => out.push('\''),
            '<' | '>' | '?' | '*' => {}
            c if c.is_whitespace() => out.push(' '),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    let mut collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > MAX_CHARS {
        collapsed = collapsed.chars().take(MAX_CHARS).collect();
    }
    let trimmed = collapsed.trim_matches(|c: char| c == '.' || c == ' ');
    let mut s = if trimmed.is_empty() {
        "_".to_string()
    } else {
        trimmed.to_string()
    };
    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    if RESERVED.contains(&stem.as_str()) {
        s.insert(0, '_');
    }
    s
}

/// Safe file name from a stem and an extension (extension lowercased).
pub fn safe_file(stem: &str, ext: &str) -> String {
    let ext = ext.trim_start_matches('.').to_ascii_lowercase();
    let ext: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let stem = safe_component(stem);
    if ext.is_empty() {
        stem
    } else {
        format!("{stem}.{ext}")
    }
}

/// `Artist - Title` as a folder or file stem.
pub fn song_stem(artist: &str, title: &str) -> String {
    let artist = artist.trim();
    let title = title.trim();
    match (artist.is_empty(), title.is_empty()) {
        (false, false) => safe_component(&format!("{artist} - {title}")),
        (true, false) => safe_component(title),
        (false, true) => safe_component(artist),
        (true, true) => "Unknown".into(),
    }
}

/// Names already taken in one directory, compared case-insensitively
/// after NFC.
#[derive(Default, Debug)]
pub struct Taken(HashSet<String>);

impl Taken {
    /// Reserves `name`, or `name (2)`, `name (3)`, ... (before the
    /// extension for files), or with `suffix` first if given. Returns the
    /// reserved name.
    pub fn reserve(&mut self, name: &str, is_file: bool, suffix: Option<&str>) -> String {
        if self.0.insert(name_key(name)) {
            return name.to_string();
        }
        let (stem, ext) = match (is_file, name.rfind('.')) {
            (true, Some(i)) if i > 0 => (&name[..i], &name[i..]),
            _ => (name, ""),
        };
        if let Some(sfx) = suffix {
            let candidate = format!("{stem} {}{ext}", safe_component(sfx));
            if self.0.insert(name_key(&candidate)) {
                return candidate;
            }
        }
        for n in 2.. {
            let candidate = format!("{stem} ({n}){ext}");
            if self.0.insert(name_key(&candidate)) {
                return candidate;
            }
        }
        unreachable!()
    }

    pub fn contains(&self, name: &str) -> bool {
        self.0.contains(&name_key(name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsafe_characters() {
        assert_eq!(safe_component("AC/DC - T.N.T."), "AC-DC - T.N.T");
        assert_eq!(safe_component("What? Why: \"Me\"*"), "What Why - 'Me'");
        assert_eq!(safe_component(" ..hidden.. "), "hidden");
        assert_eq!(safe_component("CON"), "_CON");
        assert_eq!(safe_component("con.txt"), "_con.txt");
        assert_eq!(safe_component("a\tb\u{7}c"), "a bc");
        assert_eq!(safe_component("???"), "_");
        assert_eq!(safe_component("Gru\u{308}n"), "Grün");
        assert_eq!(safe_component(&"x".repeat(300)).len(), 100);
        assert_eq!(safe_file("Song", "MP3"), "Song.mp3");
        assert_eq!(song_stem("", ""), "Unknown");
    }

    #[test]
    fn collisions_are_case_insensitive() {
        let mut t = Taken::default();
        assert_eq!(t.reserve("ABBA - SOS", false, None), "ABBA - SOS");
        assert_eq!(t.reserve("abba - sos", false, None), "abba - sos (2)");
        assert_eq!(
            t.reserve("ABBA - SOS", false, Some("[Felix]")),
            "ABBA - SOS [Felix]"
        );
        assert_eq!(
            t.reserve("ABBA - SOS", false, Some("[Felix]")),
            "ABBA - SOS (3)"
        );
        let mut f = Taken::default();
        assert_eq!(f.reserve("a.mp3", true, None), "a.mp3");
        assert_eq!(f.reserve("A.MP3", true, None), "A (2).MP3");
        assert!(f.contains("a (2).mp3"));
    }
}
