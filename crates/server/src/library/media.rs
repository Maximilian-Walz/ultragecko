//! Media files referenced by song headers and their case-insensitive
//! resolution against directory listings collected during the walk.

use std::collections::HashMap;

use ultragecko_core::song::Headers;

use super::text::name_key;

/// A media file a song header can reference.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum MediaKind {
    /// `#AUDIO`, falling back to `#MP3`.
    Audio,
    /// `#VIDEO`.
    Video,
    /// `#COVER`.
    Cover,
    /// `#BACKGROUND`.
    Background,
    /// `#VOCALS`.
    Vocals,
    /// `#INSTRUMENTAL`.
    Instrumental,
}

impl MediaKind {
    /// All kinds, in display order.
    pub const ALL: [Self; 6] = [
        Self::Audio,
        Self::Video,
        Self::Cover,
        Self::Background,
        Self::Vocals,
        Self::Instrumental,
    ];

    /// Name used in the database and the API.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Cover => "cover",
            Self::Background => "background",
            Self::Vocals => "vocals",
            Self::Instrumental => "instrumental",
        }
    }

    /// Inverse of [`as_str`](Self::as_str).
    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == s)
    }

    /// The file name the headers declare for this kind.
    pub fn declared(self, h: &Headers) -> Option<&str> {
        match self {
            Self::Audio => h.audio_file(),
            Self::Video => h.video.as_deref(),
            Self::Cover => h.cover.as_deref(),
            Self::Background => h.background.as_deref(),
            Self::Vocals => h.vocals.as_deref(),
            Self::Instrumental => h.instrumental.as_deref(),
        }
        .map(str::trim)
        .filter(|s| !s.is_empty())
    }
}

/// One directory's entries: exact name → is_dir, plus folded name → exact names.
#[derive(Default, Debug)]
pub struct DirListing {
    exact: HashMap<String, bool>,
    folded: HashMap<String, Vec<String>>,
}

impl DirListing {
    /// Records an entry.
    pub fn insert(&mut self, name: String, is_dir: bool) {
        self.folded
            .entry(name_key(&name))
            .or_default()
            .push(name.clone());
        self.exact.insert(name, is_dir);
    }

    /// Every entry as `(name, is_dir)`.
    pub fn entries(&self) -> impl Iterator<Item = (&str, bool)> {
        self.exact.iter().map(|(n, d)| (n.as_str(), *d))
    }

    /// Finds `name`: exact match first, else a unique-or-first case-insensitive match
    /// of the wanted type.
    fn find(&self, name: &str, want_dir: bool) -> Option<&str> {
        if let Some((n, &d)) = self.exact.get_key_value(name)
            && d == want_dir
        {
            return Some(n);
        }
        let mut candidates: Vec<&String> = self
            .folded
            .get(&name_key(name))?
            .iter()
            .filter(|n| self.exact.get(*n) == Some(&want_dir))
            .collect();
        candidates.sort(); // deterministic choice when several differ only in case
        candidates.first().map(|s| s.as_str())
    }
}

/// Directory listings of one library root, keyed by relative directory path
/// (`""` for the root, `/`-separated).
pub type DirIndex = HashMap<String, DirListing>;

/// Why a declared media file could not be resolved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unresolved {
    /// No such file in the song folder.
    NotFound,
    /// The reference points outside the song folder (`..`, absolute path or URL);
    /// such files are never served.
    OutsideFolder,
}

/// Resolves a declared media path relative to the song's folder. Accepts
/// `/` and `\` separators and matches every component case-insensitively.
/// Returns the library-relative path of the file.
pub fn resolve(index: &DirIndex, song_dir: &str, declared: &str) -> Result<String, Unresolved> {
    let declared = declared.trim();
    if declared.starts_with('/')
        || declared.starts_with('\\')
        || declared.contains("://")
        || declared.as_bytes().get(1) == Some(&b':')
    {
        return Err(Unresolved::OutsideFolder);
    }
    let parts: Vec<&str> = declared
        .split(['/', '\\'])
        .map(str::trim)
        .filter(|p| !p.is_empty() && *p != ".")
        .collect();
    if parts.is_empty() {
        return Err(Unresolved::NotFound);
    }
    if parts.contains(&"..") {
        return Err(Unresolved::OutsideFolder);
    }
    let mut dir = song_dir.to_string();
    for (i, part) in parts.iter().enumerate() {
        let last = i + 1 == parts.len();
        let listing = index.get(&dir).ok_or(Unresolved::NotFound)?;
        let found = listing.find(part, !last).ok_or(Unresolved::NotFound)?;
        dir = join_rel(&dir, found);
    }
    Ok(dir)
}

/// Joins relative path pieces with `/`.
pub fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// The directory part of a relative path (`""` for top-level files).
pub fn parent_rel(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index() -> DirIndex {
        let mut idx = DirIndex::new();
        let mut song = DirListing::default();
        song.insert("Song.MP3".into(), false);
        song.insert("Covers".into(), true);
        song.insert("song.txt".into(), false);
        idx.insert("A/Song".into(), song);
        let mut covers = DirListing::default();
        covers.insert("Front.JPG".into(), false);
        idx.insert("A/Song/Covers".into(), covers);
        idx
    }

    #[test]
    fn resolves_case_insensitively() {
        let idx = index();
        assert_eq!(
            resolve(&idx, "A/Song", "song.mp3").unwrap(),
            "A/Song/Song.MP3"
        );
        assert_eq!(
            resolve(&idx, "A/Song", " covers\\front.jpg ").unwrap(),
            "A/Song/Covers/Front.JPG"
        );
        assert_eq!(
            resolve(&idx, "A/Song", "./Song.mp3").unwrap(),
            "A/Song/Song.MP3"
        );
        assert_eq!(
            resolve(&idx, "A/Song", "missing.ogg"),
            Err(Unresolved::NotFound)
        );
        assert_eq!(
            resolve(&idx, "A/Song", "covers"),
            Err(Unresolved::NotFound),
            "dirs are not files"
        );
    }

    #[test]
    fn rejects_escapes() {
        let idx = index();
        for bad in [
            "../x.mp3",
            "Covers/../../x",
            "/etc/passwd",
            "C:\\x.mp3",
            "http://x/y.mp3",
            "\\\\srv\\x",
        ] {
            assert_eq!(
                resolve(&idx, "A/Song", bad),
                Err(Unresolved::OutsideFolder),
                "{bad}"
            );
        }
    }
}
