//! SQLite schema of the index. The index is a cache: on a schema version
//! mismatch all tables are dropped and the next scan rebuilds everything,
//! except for versions listed in [`UPGRADES`], which are upgraded in place.

use std::path::{Path, PathBuf};

use anyhow::Context;
use rusqlite::Connection;

/// Bump when the schema or the meaning of stored values changes.
const SCHEMA_VERSION: i64 = 9;

/// An in-place upgrade step: SQL, then an optional Rust step.
type Upgrade = (
    i64,
    &'static str,
    Option<fn(&Connection) -> anyhow::Result<()>>,
);

/// In-place upgrades: `(from version, SQL, Rust step)`, applied in order. A
/// step must leave the index as a fresh one of the next version would be
/// after a scan (new columns start empty and are filled by the passes after
/// the next scan).
const UPGRADES: &[Upgrade] = &[
    (
        4,
        "ALTER TABLE media ADD COLUMN loudness_lufs REAL;
         ALTER TABLE media ADD COLUMN loudness_peak_db REAL;
         ALTER TABLE media ADD COLUMN loudness_key TEXT;
         ALTER TABLE media ADD COLUMN loudness_note TEXT;",
        None,
    ),
    // Song tags (library/tags.rs). The display title, title version tags and
    // group key are derived from the stored title and artist right away; the
    // file size is cleared so the next scan parses every file again (for
    // `#RENDITION` and the search words), which keeps ids, added dates,
    // codec sniffs and loudness measurements.
    (
        5,
        "ALTER TABLE songs ADD COLUMN display_title TEXT NOT NULL DEFAULT '';
         ALTER TABLE songs ADD COLUMN group_key TEXT NOT NULL DEFAULT '';
         CREATE INDEX songs_group ON songs(is_primary, group_key);
         CREATE INDEX songs_duet ON songs(is_primary, is_duet, artist_key, title_key);
         UPDATE songs SET file_size = -1;",
        Some(derive_tags_v6),
    ),
    // Featured artists on the artist line, `#TAGS` keywords and
    // `#ULTRAGECKO-FROM` (read by the forced reparse of the next scan).
    (
        6,
        "ALTER TABLE songs ADD COLUMN display_artist TEXT NOT NULL DEFAULT '';
         ALTER TABLE songs ADD COLUMN featuring TEXT NOT NULL DEFAULT '';
         UPDATE songs SET file_size = -1;",
        Some(derive_tags_v7),
    ),
    // The list by year (query.rs) sorts songs without a year last: these
    // indexes have that order, one per direction, so a page is read from an
    // index instead of sorting every song. Nothing else changes.
    (
        7,
        "CREATE INDEX songs_year_asc ON songs(is_primary, year IS NULL, year, artist_key, title_key);
         CREATE INDEX songs_year_desc ON songs(is_primary, year IS NULL, year DESC, artist_key, title_key);",
        None,
    ),
    // The length of the audio, which the loudness pass now notes as well:
    // it looks at the measured files once more. Their loudness stays.
    (
        8,
        "ALTER TABLE media ADD COLUMN audio_ms REAL;
         UPDATE media SET loudness_key = NULL WHERE loudness_lufs IS NOT NULL;",
        None,
    ),
];

/// Fills the version 6 columns (and version tags) from the stored title and artist.
fn derive_tags_v6(conn: &Connection) -> anyhow::Result<()> {
    use super::tags::{clean_title, group_key};
    let rows: Vec<(i64, String, String)> = {
        let mut stmt = conn.prepare("SELECT rowid, title, artist FROM songs")?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?
    };
    let mut update =
        conn.prepare("UPDATE songs SET display_title = ?2, group_key = ?3 WHERE rowid = ?1")?;
    let mut version = conn.prepare(
        "INSERT OR IGNORE INTO song_values (song_rowid, field, pos, value, value_key) VALUES (?, 'version', ?, ?, ?)",
    )?;
    for (rowid, title, artist) in rows {
        let c = clean_title(&title);
        update.execute(rusqlite::params![
            rowid,
            c.display,
            group_key(&artist, &c.display)
        ])?;
        for (i, v) in c.versions.iter().enumerate() {
            version.execute(rusqlite::params![
                rowid,
                1000 + i as i64,
                v,
                super::text::fold(v)
            ])?;
        }
    }
    Ok(())
}

/// Fills the version 7 columns (featured artists) from the stored title and artist.
fn derive_tags_v7(conn: &Connection) -> anyhow::Result<()> {
    use super::tags::{clean_title, display_artist};
    let rows: Vec<(i64, String, String)> = {
        let mut stmt = conn.prepare("SELECT rowid, title, artist FROM songs")?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?
    };
    let mut update =
        conn.prepare("UPDATE songs SET display_artist = ?2, featuring = ?3 WHERE rowid = ?1")?;
    for (rowid, title, artist) in rows {
        let (line, featuring) = display_artist(&artist, &clean_title(&title));
        update.execute(rusqlite::params![rowid, line, featuring])?;
    }
    Ok(())
}

const SCHEMA: &str = r#"
CREATE TABLE libraries (
    id        INTEGER PRIMARY KEY,
    path      TEXT NOT NULL UNIQUE,      -- absolute; never exposed by the API
    name      TEXT NOT NULL,             -- last path component
    available INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE songs (
    rowid           INTEGER PRIMARY KEY,
    library_id      INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    rel_path        TEXT NOT NULL,       -- .txt path relative to the root, '/'-separated
    file_size       INTEGER NOT NULL,
    file_mtime_ns   INTEGER NOT NULL,
    song_id         TEXT NOT NULL,
    is_primary      INTEGER NOT NULL DEFAULT 1,
    title           TEXT NOT NULL,
    artist          TEXT NOT NULL,
    display_title   TEXT NOT NULL DEFAULT '', -- title without trailing markers (tags.rs)
    group_key       TEXT NOT NULL DEFAULT '', -- same-song key (tags.rs)
    display_artist  TEXT NOT NULL DEFAULT '', -- artist + "feat. X" from the title (tags.rs)
    featuring       TEXT NOT NULL DEFAULT '', -- featured artists as shown (tags.rs)
    title_key       TEXT NOT NULL,
    artist_key      TEXT NOT NULL,
    year            INTEGER,
    format_version  TEXT,
    encoding        TEXT NOT NULL,
    is_duet         INTEGER NOT NULL,
    note_count      INTEGER NOT NULL,
    notes_end_ms    REAL,
    preview_start_ms REAL,
    parse_ok        INTEGER NOT NULL,
    playable        INTEGER NOT NULL,
    error_count     INTEGER NOT NULL,
    warning_count   INTEGER NOT NULL,
    missing_count   INTEGER NOT NULL,
    has_video       INTEGER NOT NULL,
    has_cover       INTEGER NOT NULL,
    audio_codec     TEXT,                -- sniffed format of the audio file (see probe.rs)
    needs_conversion INTEGER NOT NULL DEFAULT 0, -- audio the player cannot decode (MPEG Layer I/II)
    added_at        INTEGER NOT NULL,
    modified_at     INTEGER NOT NULL,
    UNIQUE (library_id, rel_path)
);
CREATE INDEX songs_song_id ON songs(song_id);
CREATE INDEX songs_artist ON songs(is_primary, artist_key, title_key);
CREATE INDEX songs_title ON songs(is_primary, title_key, artist_key);
CREATE INDEX songs_year ON songs(is_primary, year);
-- The list by year: songs without a year last, one index per direction (query.rs).
CREATE INDEX songs_year_asc ON songs(is_primary, year IS NULL, year, artist_key, title_key);
CREATE INDEX songs_year_desc ON songs(is_primary, year IS NULL, year DESC, artist_key, title_key);
CREATE INDEX songs_added ON songs(is_primary, added_at);
CREATE INDEX songs_group ON songs(is_primary, group_key);
CREATE INDEX songs_duet ON songs(is_primary, is_duet, artist_key, title_key);

-- Media declared by headers. resolved is the library-relative path of the
-- file found for it, NULL if missing; missing_reason explains why.
CREATE TABLE media (
    song_rowid     INTEGER NOT NULL REFERENCES songs(rowid) ON DELETE CASCADE,
    kind           TEXT NOT NULL,
    declared       TEXT NOT NULL,
    resolved       TEXT,
    missing_reason TEXT,
    codec          TEXT,                 -- audio only: sniffed format
    probe_key      TEXT,                 -- audio: "size:mtime_ns" the codec was sniffed at; cover: its "size:mtime_ns"
    -- audio only, filled by the loudness pass after a scan (loudness.rs):
    loudness_lufs    REAL,               -- integrated loudness (BS.1770), NULL if not measured
    loudness_peak_db REAL,               -- true peak, dBTP
    loudness_key     TEXT,               -- probe_key the file was measured (or tried) at
    loudness_note    TEXT,               -- NULL when measured, else silent / unsupported / failed
    audio_ms         REAL,               -- how long the file plays, NULL if not known
    PRIMARY KEY (song_rowid, kind)
) WITHOUT ROWID;

CREATE TABLE diagnostics (
    song_rowid INTEGER NOT NULL REFERENCES songs(rowid) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    line       INTEGER,
    severity   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    message    TEXT NOT NULL,
    PRIMARY KEY (song_rowid, seq)
) WITHOUT ROWID;
CREATE INDEX diagnostics_kind ON diagnostics(severity, kind);

-- Multi-valued headers used for filters and stats (language, genre, edition,
-- origin from #ULTRAGECKO-ORIGIN, keyword from #TAGS), the version tags
-- (field 'version', from #RENDITION or the title's markers) and the "known
-- from" name (field 'from', #ULTRAGECKO-FROM), see tags.rs.
CREATE TABLE song_values (
    song_rowid INTEGER NOT NULL REFERENCES songs(rowid) ON DELETE CASCADE,
    field      TEXT NOT NULL,
    pos        INTEGER NOT NULL,         -- order within the header
    value      TEXT NOT NULL,
    value_key  TEXT NOT NULL,
    PRIMARY KEY (song_rowid, field, value_key)
) WITHOUT ROWID;
CREATE INDEX song_values_lookup ON song_values(field, value_key);

-- Full-text search; rowid = songs.rowid. unicode61 with remove_diacritics 2
-- makes matching accent- and case-insensitive.
CREATE VIRTUAL TABLE songs_fts USING fts5(
    title, artist, other,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE scan_errors (
    library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    rel_path   TEXT NOT NULL,
    message    TEXT NOT NULL
);
"#;

const TABLES: [&str; 7] = [
    "songs_fts",
    "scan_errors",
    "song_values",
    "diagnostics",
    "media",
    "songs",
    "libraries",
];

/// Opens a connection, creating or migrating (= recreating) the schema.
pub fn open(path: &Path) -> anyhow::Result<Connection> {
    let conn = Connection::open(path).with_context(|| format!("open index {}", path.display()))?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    let mut version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    for (from, sql, step) in UPGRADES {
        if version == *from {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(sql)
                .with_context(|| format!("upgrade index from version {from}"))?;
            if let Some(step) = step {
                step(&tx).with_context(|| format!("upgrade index from version {from}"))?;
            }
            tx.pragma_update(None, "user_version", from + 1)?;
            tx.commit()?;
            version = from + 1;
        }
    }
    if version != SCHEMA_VERSION {
        let tx = conn.unchecked_transaction()?;
        for t in TABLES {
            tx.execute_batch(&format!("DROP TABLE IF EXISTS {t};"))?;
        }
        tx.execute_batch(SCHEMA)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
    }
    Ok(conn)
}

/// Roots recorded by earlier scans.
pub fn stored_roots(conn: &Connection) -> anyhow::Result<Vec<PathBuf>> {
    let mut stmt = conn.prepare("SELECT path FROM libraries ORDER BY id")?;
    let roots = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(roots.into_iter().map(PathBuf::from).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Makes a fresh index look like version 5: without the tag columns.
    fn make_v5(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX songs_group; DROP INDEX songs_duet;
             DROP INDEX songs_year_asc; DROP INDEX songs_year_desc;
             ALTER TABLE songs DROP COLUMN display_title;
             ALTER TABLE songs DROP COLUMN group_key;
             ALTER TABLE songs DROP COLUMN display_artist;
             ALTER TABLE songs DROP COLUMN featuring;
             ALTER TABLE media DROP COLUMN audio_ms;
             PRAGMA user_version = 5;",
        )
        .unwrap();
    }

    const OLD_SONG: &str = "INSERT INTO libraries (id, path, name) VALUES (1, '/x', 'x');
         INSERT INTO songs (rowid, library_id, rel_path, file_size, file_mtime_ns, song_id,
            title, artist, title_key, artist_key, encoding, is_duet, note_count, parse_ok,
            playable, error_count, warning_count, missing_count, has_video, has_cover,
            added_at, modified_at)
         VALUES (1, 1, 'a/a.txt', 1, 1, 'abc', 'T (Live) (feat. B) [DUET]', 'The A', 't', 'a', 'utf8', 1, 1, 1, 1, 0, 0,
            0, 0, 0, 0, 0);
         INSERT INTO media (song_rowid, kind, declared, resolved, codec, probe_key)
         VALUES (1, 'audio', 'a.mp3', 'a/a.mp3', 'mp3', '1:1');";

    /// A version 4 index (the 0.1.0 release) is upgraded in place: its songs
    /// stay, the loudness columns appear empty, the tag columns are derived.
    #[test]
    fn upgrades_version_4_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("i.sqlite");
        {
            let conn = open(&path).unwrap();
            make_v5(&conn);
            // Make it look like version 4: without the new columns.
            for c in [
                "loudness_lufs",
                "loudness_peak_db",
                "loudness_key",
                "loudness_note",
            ] {
                conn.execute_batch(&format!("ALTER TABLE media DROP COLUMN {c}"))
                    .unwrap();
            }
            conn.execute_batch(OLD_SONG).unwrap();
            conn.execute_batch("PRAGMA user_version = 4;").unwrap();
        }
        let conn = open(&path).unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        let row: (String, Option<String>, Option<f64>) = conn
            .query_row(
                "SELECT s.display_title, m.probe_key, m.loudness_lufs FROM songs s JOIN media m ON m.song_rowid = s.rowid",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("T".to_string(), Some("1:1".to_string()), None));
        // Any other version is rebuilt.
        conn.execute_batch("PRAGMA user_version = 3;").unwrap();
        drop(conn);
        let conn = open(&path).unwrap();
        let n: i64 = conn
            .query_row("SELECT count(*) FROM songs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    /// A version 5 index gains the tag columns, derived from the stored
    /// title, keeps its measurements, and has every file parsed again by the
    /// next scan (file size cleared).
    #[test]
    fn upgrades_version_5_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("i.sqlite");
        {
            let conn = open(&path).unwrap();
            make_v5(&conn);
            conn.execute_batch(OLD_SONG).unwrap();
            conn.execute_batch(
                "UPDATE media SET loudness_lufs = -9.5, loudness_peak_db = 0.1, loudness_key = '1:1'",
            )
            .unwrap();
        }
        let conn = open(&path).unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        let row: (String, String, i64, Option<f64>) = conn
            .query_row(
                "SELECT s.display_title, s.group_key, s.file_size, m.loudness_lufs
                 FROM songs s JOIN media m ON m.song_rowid = s.rowid",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(row, ("T".into(), "a\u{1}t".into(), -1, Some(-9.5)));
        let artist: String = conn
            .query_row("SELECT display_artist FROM songs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(artist, "The A feat. B");
        let version: String = conn
            .query_row(
                "SELECT value FROM song_values WHERE song_rowid = 1 AND field = 'version'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(version, "Live");
        for index in [
            "songs_group",
            "songs_duet",
            "songs_year_asc",
            "songs_year_desc",
        ] {
            let n: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?",
                    [index],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "{index}");
        }
    }

    /// A version 6 index (development builds) gains the featured-artist
    /// columns and is parsed again by the next scan.
    #[test]
    fn upgrades_version_6_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("i.sqlite");
        {
            let conn = open(&path).unwrap();
            conn.execute_batch(
                "ALTER TABLE songs DROP COLUMN display_artist;
                 ALTER TABLE songs DROP COLUMN featuring;
                 DROP INDEX songs_year_asc; DROP INDEX songs_year_desc;
                 ALTER TABLE media DROP COLUMN audio_ms;
                 PRAGMA user_version = 6;",
            )
            .unwrap();
            conn.execute_batch(OLD_SONG).unwrap();
        }
        let conn = open(&path).unwrap();
        let row: (String, String, i64) = conn
            .query_row(
                "SELECT display_artist, featuring, file_size FROM songs",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("The A feat. B".into(), "B".into(), -1));
    }

    /// A version 7 index (the 0.2.0 release) gains the year-sort indexes and
    /// keeps everything else: no reparse.
    #[test]
    fn upgrades_version_7_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("i.sqlite");
        {
            let conn = open(&path).unwrap();
            conn.execute_batch(
                "DROP INDEX songs_year_asc; DROP INDEX songs_year_desc;
                 ALTER TABLE media DROP COLUMN audio_ms;
                 PRAGMA user_version = 7;",
            )
            .unwrap();
            conn.execute_batch(OLD_SONG).unwrap();
        }
        let conn = open(&path).unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        let size: i64 = conn
            .query_row("SELECT file_size FROM songs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(size, 1);
        for index in ["songs_year_asc", "songs_year_desc"] {
            let n: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?",
                    [index],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "{index}");
        }
    }
}
