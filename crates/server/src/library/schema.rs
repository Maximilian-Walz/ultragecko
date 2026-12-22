//! SQLite schema of the index. The index is a cache: on a schema version
//! mismatch all tables are dropped and the next scan rebuilds everything,
//! except for versions listed in [`UPGRADES`], which are upgraded in place.

use std::path::{Path, PathBuf};

use anyhow::Context;
use rusqlite::Connection;

/// Bump when the schema or the meaning of stored values changes.
const SCHEMA_VERSION: i64 = 5;

/// In-place upgrades: `(from version, SQL)`, applied in order. A step must
/// leave the index as a fresh one of the next version would be after a scan
/// (new columns start empty and are filled by the passes after the next scan).
const UPGRADES: &[(i64, &str)] = &[(
    4,
    "ALTER TABLE media ADD COLUMN loudness_lufs REAL;
     ALTER TABLE media ADD COLUMN loudness_peak_db REAL;
     ALTER TABLE media ADD COLUMN loudness_key TEXT;
     ALTER TABLE media ADD COLUMN loudness_note TEXT;",
)];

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
CREATE INDEX songs_added ON songs(is_primary, added_at);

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
-- origin from #ULTRAGECKO-ORIGIN).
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
    for (from, sql) in UPGRADES {
        if version == *from {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(sql)
                .with_context(|| format!("upgrade index from version {from}"))?;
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

    /// A version 4 index (the 0.1.0 release) is upgraded in place: its songs
    /// stay, the loudness columns appear empty.
    #[test]
    fn upgrades_version_4_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("i.sqlite");
        {
            let conn = open(&path).unwrap();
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
            conn.execute_batch(
                "INSERT INTO libraries (id, path, name) VALUES (1, '/x', 'x');
                 INSERT INTO songs (rowid, library_id, rel_path, file_size, file_mtime_ns, song_id,
                    title, artist, title_key, artist_key, encoding, is_duet, note_count, parse_ok,
                    playable, error_count, warning_count, missing_count, has_video, has_cover,
                    added_at, modified_at)
                 VALUES (1, 1, 'a/a.txt', 1, 1, 'abc', 'T', 'A', 't', 'a', 'utf8', 0, 1, 1, 1, 0, 0,
                    0, 0, 0, 0, 0);
                 INSERT INTO media (song_rowid, kind, declared, resolved, codec, probe_key)
                 VALUES (1, 'audio', 'a.mp3', 'a/a.mp3', 'mp3', '1:1');
                 PRAGMA user_version = 4;",
            )
            .unwrap();
        }
        let conn = open(&path).unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        let row: (String, Option<String>, Option<f64>) = conn
            .query_row(
                "SELECT s.title, m.probe_key, m.loudness_lufs FROM songs s JOIN media m ON m.song_rowid = s.rowid",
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
}
