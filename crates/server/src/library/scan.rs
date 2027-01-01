//! Incremental, parallel library scan.
//!
//! Per root: walk the tree once (collecting directory listings for media
//! lookup and the size/mtime of every `.txt`), parse new or changed files in
//! parallel, write them in batches, then delete vanished files and
//! re-resolve every song's media against the fresh listings.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::{Instant, UNIX_EPOCH},
};

use anyhow::{Context, bail};
use rayon::prelude::*;
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use ultragecko_core::song;

use super::{
    Library, Phase,
    convert::{encoding_str, kind_str, severity_str},
    media::{DirIndex, MediaKind, Unresolved, parent_rel, resolve},
    probe, tags,
    text::{fold, needs_extra_fold, song_id},
    unix_now,
};
use crate::api::types::ScanReport;

/// Files larger than this are not considered songs (real ones are < 100 KiB).
pub(crate) const MAX_SONG_FILE: u64 = 4 * 1024 * 1024;
/// Deepest folder level scanned below a library root.
const MAX_DEPTH: usize = 32;
/// Files parsed and written per transaction; songs become visible batch by batch.
///
/// The scan's transactions are IMMEDIATE: they take the write lock when they begin and wait
/// for it (busy timeout). A deferred one that reads first fails at once with "database is
/// locked" when another connection (the loudness pass, recording each file) committed
/// since its read: SQLite cannot upgrade a stale read snapshot.
const BATCH: usize = 1000;

struct Candidate {
    rel: String,
    size: u64,
    mtime_ns: i64,
}

struct Walk {
    dirs: DirIndex,
    candidates: Vec<Candidate>,
    errors: Vec<(String, String)>,
}

struct Existing {
    rowid: i64,
    size: u64,
    mtime_ns: i64,
}

/// What a header-derived record needs from a parsed song file.
struct SongRecord {
    song_id: String,
    title: String,
    artist: String,
    display_title: String,
    group_key: String,
    display_artist: String,
    featuring: String,
    year: Option<i32>,
    format_version: Option<String>,
    encoding: &'static str,
    is_duet: bool,
    note_count: usize,
    notes_end_ms: Option<f64>,
    preview_start_ms: Option<f64>,
    parse_ok: bool,
    error_count: usize,
    warning_count: usize,
    diagnostics: Vec<(Option<usize>, &'static str, String, String)>,
    values: Vec<(&'static str, String)>,
    fts_other: String,
    media: Vec<(MediaKind, String)>,
}

enum Outcome {
    Song(Box<SongRecord>),
    NotSong,
    Error(String),
}

pub(super) fn run(
    conn: &mut Connection,
    roots: &[PathBuf],
    lib: &Library,
) -> anyhow::Result<ScanReport> {
    let started = Instant::now();
    let mut report = ScanReport {
        started_at: unix_now(),
        ..Default::default()
    };
    let libraries = sync_roots(conn, roots)?;
    let mut walk_time = std::time::Duration::ZERO;
    let mut parse_time = std::time::Duration::ZERO;
    let mut write_time = std::time::Duration::ZERO;
    let mut probe_time = std::time::Duration::ZERO;

    for (library_id, root) in &libraries {
        check_cancel(lib)?;
        lib.set_phase(Phase::Walking);
        let name = root_name(root);
        let t = Instant::now();
        let readable = std::fs::read_dir(root).is_ok();
        let walk = if readable {
            Some(walk_root(root, lib))
        } else {
            None
        };
        walk_time += t.elapsed();
        check_cancel(lib)?;
        let existing = load_existing(conn, *library_id)?;
        let Some(walk) = walk.filter(|w| !(w.candidates.is_empty() && !existing.is_empty())) else {
            tracing::warn!(library = %root.display(), "library root unreadable or empty; keeping its indexed songs");
            conn.execute(
                "UPDATE libraries SET available = 0 WHERE id = ?",
                [library_id],
            )?;
            report.unavailable_libraries.push(name);
            continue;
        };
        report.txt_files += walk.candidates.len() as u64;

        let to_parse: Vec<&Candidate> = walk
            .candidates
            .iter()
            .filter(|c| {
                existing
                    .get(&c.rel)
                    .is_none_or(|e| e.size != c.size || e.mtime_ns != c.mtime_ns)
            })
            .collect();
        report.unchanged += (walk.candidates.len() - to_parse.len()) as u64;
        lib.progress()
            .to_parse
            .fetch_add(to_parse.len() as u64, Ordering::Relaxed);
        let mut errors = walk.errors;

        for chunk in to_parse.chunks(BATCH) {
            lib.set_phase(Phase::Parsing);
            let t = Instant::now();
            let outcomes: Vec<Outcome> = chunk
                .par_iter()
                .map(|c| {
                    if lib.is_cancelled() {
                        return Outcome::NotSong;
                    }
                    // One file that crashes the parser must not end the scan.
                    let o = std::panic::catch_unwind(|| {
                        #[cfg(test)]
                        hooks::on_parse(root, &c.rel);
                        parse_file(&root.join(&c.rel), &c.rel, c.size)
                    })
                    .unwrap_or_else(|_| {
                        Outcome::Error("the song parser crashed on this file".into())
                    });
                    lib.progress().parsed.fetch_add(1, Ordering::Relaxed);
                    o
                })
                .collect();
            parse_time += t.elapsed();
            check_cancel(lib)?;
            lib.set_phase(Phase::Writing);
            let t = Instant::now();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (c, outcome) in chunk.iter().zip(outcomes) {
                let old = existing.get(&c.rel).map(|e| e.rowid);
                match outcome {
                    Outcome::Song(rec) => {
                        write_song(&tx, *library_id, c, old, &rec, &walk.dirs)?;
                        report.parsed += 1;
                    }
                    Outcome::NotSong => {
                        report.not_songs += 1;
                        if let Some(rowid) = old {
                            delete_song(&tx, rowid)?;
                            report.removed += 1;
                        }
                    }
                    Outcome::Error(msg) => {
                        errors.push((c.rel.clone(), msg));
                        if let Some(rowid) = old {
                            delete_song(&tx, rowid)?;
                            report.removed += 1;
                        }
                    }
                }
            }
            tx.commit()?;
            write_time += t.elapsed();
        }

        lib.set_phase(Phase::Finishing);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let seen: HashSet<&str> = walk.candidates.iter().map(|c| c.rel.as_str()).collect();
        for (rel, e) in &existing {
            if !seen.contains(rel.as_str()) {
                delete_song(&tx, e.rowid)?;
                report.removed += 1;
            }
        }
        reresolve_media(&tx, *library_id, &walk.dirs)?;
        let t = Instant::now();
        probe_audio(&tx, *library_id, root, lib)?;
        stamp_covers(&tx, *library_id, root, lib)?;
        probe_time += t.elapsed();
        check_cancel(lib)?;
        tx.execute("DELETE FROM scan_errors WHERE library_id = ?", [library_id])?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO scan_errors (library_id, rel_path, message) VALUES (?, ?, ?)",
            )?;
            for (rel, msg) in &errors {
                stmt.execute(params![library_id, rel, msg])?;
            }
        }
        report.unreadable += errors.len() as u64;
        tx.execute(
            "UPDATE libraries SET available = 1 WHERE id = ?",
            [library_id],
        )?;
        tx.commit()?;
    }

    lib.set_phase(Phase::Finishing);
    update_primaries(conn)?;
    conn.execute_batch("PRAGMA optimize;")?;
    report.finished_at = unix_now();
    report.duration_ms = started.elapsed().as_millis() as u64;
    report.walk_ms = walk_time.as_millis() as u64;
    report.parse_ms = parse_time.as_millis() as u64;
    report.write_ms = write_time.as_millis() as u64;
    report.probe_ms = probe_time.as_millis() as u64;
    Ok(report)
}

/// Fault injection for the library's unit tests, keyed by library root so
/// tests running in parallel do not see each other's hooks.
#[cfg(test)]
pub(crate) mod hooks {
    use std::{
        path::{Path, PathBuf},
        sync::Mutex,
    };

    #[derive(Clone, Debug)]
    pub enum Hook {
        /// Every file of the root takes this long to parse.
        SlowParse(std::time::Duration),
        /// Parsing this file (relative path) panics.
        PanicParse(String),
        /// The walk of the root panics.
        PanicWalk,
    }

    pub static HOOKS: Mutex<Vec<(PathBuf, Hook)>> = Mutex::new(Vec::new());

    pub fn set(root: &Path, hook: Hook) {
        HOOKS.lock().unwrap().push((root.to_path_buf(), hook));
    }

    pub fn clear(root: &Path) {
        HOOKS.lock().unwrap().retain(|(r, _)| r != root);
    }

    pub fn get(root: &Path) -> Vec<Hook> {
        HOOKS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(r, _)| r == root)
            .map(|(_, h)| h.clone())
            .collect()
    }

    pub fn on_parse(root: &Path, rel: &str) {
        for h in get(root) {
            match h {
                Hook::SlowParse(d) => std::thread::sleep(d),
                Hook::PanicParse(r) if r == rel => panic!("test hook: parser panic"),
                _ => {}
            }
        }
    }

    pub fn on_walk(root: &Path) {
        if get(root).iter().any(|h| matches!(h, Hook::PanicWalk)) {
            panic!("test hook: walk panic");
        }
    }
}

/// Ends the scan if [`Library::cancel`] was called.
fn check_cancel(lib: &Library) -> anyhow::Result<()> {
    if lib.is_cancelled() {
        bail!(super::CANCELLED);
    }
    Ok(())
}

fn root_name(root: &Path) -> String {
    root.file_name().map_or_else(
        || root.to_string_lossy().into_owned(),
        |n| n.to_string_lossy().into_owned(),
    )
}

/// Makes the `libraries` table match `roots`; returns `(id, path)` per root.
fn sync_roots(conn: &mut Connection, roots: &[PathBuf]) -> anyhow::Result<Vec<(i64, PathBuf)>> {
    let mut paths = Vec::new();
    for root in roots {
        let Some(p) = root.to_str() else {
            bail!("library path is not valid UTF-8: {}", root.display());
        };
        paths.push(p.to_string());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let stale: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id, path FROM libraries")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        let mut v = Vec::new();
        for row in rows {
            let (id, path) = row?;
            if !paths.contains(&path) {
                v.push(id);
            }
        }
        v
    };
    for id in stale {
        // FTS rows are not covered by ON DELETE CASCADE.
        tx.execute(
            "DELETE FROM songs_fts WHERE rowid IN (SELECT rowid FROM songs WHERE library_id = ?)",
            [id],
        )?;
        tx.execute("DELETE FROM libraries WHERE id = ?", [id])?;
    }
    let mut out = Vec::new();
    for (root, path) in roots.iter().zip(&paths) {
        tx.execute(
            "INSERT OR IGNORE INTO libraries (path, name) VALUES (?, ?)",
            params![path, root_name(root)],
        )?;
        let id: i64 = tx.query_row("SELECT id FROM libraries WHERE path = ?", [path], |r| {
            r.get(0)
        })?;
        out.push((id, root.clone()));
    }
    tx.commit()?;
    Ok(out)
}

fn walk_root(root: &Path, lib: &Library) -> Walk {
    #[cfg(test)]
    hooks::on_walk(root);
    let mut walk = Walk {
        dirs: DirIndex::new(),
        candidates: Vec::new(),
        errors: Vec::new(),
    };
    walk.dirs.entry(String::new()).or_default();
    // Symbolic links are followed: people link song folders from other
    // drives into their library. walkdir reports a link back to one of its
    // own ancestors as a loop error (recorded below, not followed), so link
    // cycles end; the depth cap bounds pathological trees. Media is still
    // served only from files the index recorded inside each song's folder.
    let iter = walkdir::WalkDir::new(root)
        .follow_links(true)
        .max_depth(MAX_DEPTH)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !e.file_name().as_encoded_bytes().starts_with(b"."));
    for entry in iter {
        if lib.is_cancelled() {
            break;
        }
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                let rel = e
                    .path()
                    .and_then(|p| p.strip_prefix(root).ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                walk.errors.push((rel, e.to_string()));
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(rel) = rel_string(root, entry.path()) else {
            if is_txt(entry.path()) {
                walk.errors.push((
                    entry
                        .path()
                        .strip_prefix(root)
                        .unwrap_or(entry.path())
                        .to_string_lossy()
                        .into_owned(),
                    "file name is not valid UTF-8; rename it to index it".into(),
                ));
            }
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_dir = entry.file_type().is_dir();
        walk.dirs
            .entry(parent_rel(&rel).to_string())
            .or_default()
            .insert(name, is_dir);
        if is_dir {
            walk.dirs.entry(rel).or_default();
            continue;
        }
        if !is_txt(entry.path()) {
            continue;
        }
        match entry.metadata() {
            Ok(m) => {
                let mtime_ns = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos() as i64);
                walk.candidates.push(Candidate {
                    rel,
                    size: m.len(),
                    mtime_ns,
                });
                lib.progress().files_found.fetch_add(1, Ordering::Relaxed);
            }
            Err(e) => walk.errors.push((rel, e.to_string())),
        }
    }
    walk
}

fn is_txt(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("txt"))
}

/// Relative `/`-separated path, `None` if not valid UTF-8.
fn rel_string(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let mut out = String::new();
    for c in rel.components() {
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(c.as_os_str().to_str()?);
    }
    Some(out)
}

fn load_existing(conn: &Connection, library_id: i64) -> anyhow::Result<HashMap<String, Existing>> {
    let mut stmt = conn.prepare(
        "SELECT rel_path, rowid, file_size, file_mtime_ns FROM songs WHERE library_id = ?",
    )?;
    let rows = stmt.query_map([library_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            Existing {
                rowid: r.get(1)?,
                size: r.get::<_, i64>(2)? as u64,
                mtime_ns: r.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Cheap check that decoded text is an UltraStar song and not a readme:
/// it starts with `#` and one of the first header lines is a core header.
pub(crate) fn looks_like_song(text: &str) -> bool {
    let text = text.trim_start_matches(['\u{FEFF}', ' ', '\t', '\r', '\n']);
    if !text.starts_with('#') {
        return false;
    }
    text.lines().take(64).any(|l| {
        let l = l.trim_start();
        let Some(rest) = l.strip_prefix('#') else {
            return false;
        };
        let key = rest.split(':').next().unwrap_or("").trim();
        rest.contains(':')
            && ["TITLE", "ARTIST", "BPM", "MP3", "AUDIO", "GAP", "VERSION"]
                .iter()
                .any(|k| key.eq_ignore_ascii_case(k))
    })
}

fn parse_file(path: &Path, rel: &str, size: u64) -> Outcome {
    if size > MAX_SONG_FILE {
        return Outcome::NotSong;
    }
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) => return Outcome::Error(format!("cannot read: {e}")),
    };
    let decoded = song::decode(&bytes);
    if !looks_like_song(&decoded.text) {
        return Outcome::NotSong;
    }
    let id = song_id(&decoded.text);
    let parsed = song::parse(&bytes);
    let s = &parsed.song;
    let h = &s.headers;
    let stem = Path::new(rel)
        .file_stem()
        .map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    let title = h.title.clone().unwrap_or(stem);
    let artist = h.artist.clone().unwrap_or_default();
    let mut values = Vec::new();
    for (field, list) in [
        ("language", &h.language),
        ("genre", &h.genre),
        ("edition", &h.edition),
    ] {
        for v in list {
            values.push((field, v.clone()));
        }
    }
    for v in origins(h) {
        values.push(("origin", v));
    }
    let clean = tags::clean_title(&title);
    let versions = tags::version_tags(h.rendition.as_deref(), &clean);
    let group_key = tags::group_key(&artist, &clean.display);
    let (display_artist, featuring) = tags::display_artist(&artist, &clean);
    let from = tags::from_name(h.extra_value(FROM_HEADER), &artist);
    for v in &h.tags {
        values.push(("keyword", v.clone()));
    }
    let mut other: Vec<String> = Vec::new();
    for list in [&h.edition, &h.genre, &h.language, &h.creator, &h.tags] {
        other.extend(list.iter().cloned());
    }
    // The tags are searchable: "duet" finds every duet, "live" every Live tag.
    if s.is_duet() {
        other.push("Duet".into());
    }
    other.extend(versions.iter().cloned());
    for v in versions {
        values.push(("version", v));
    }
    if let Some(f) = from {
        other.push(f.clone());
        values.push(("from", f));
    }
    other.extend(h.voice_names.values().cloned());
    other.extend(h.year.map(|y| y.to_string()));
    // "strasse" should find "Straße": FTS5 does not fold such letters itself.
    for s in [&title, &artist] {
        if needs_extra_fold(s) {
            other.push(fold(s));
        }
    }
    let media = MediaKind::ALL
        .into_iter()
        .filter_map(|k| k.declared(h).map(|d| (k, d.to_string())))
        .collect();
    let finite = |v: Option<f64>| v.filter(|x| x.is_finite());
    Outcome::Song(Box::new(SongRecord {
        song_id: id,
        display_title: clean.display,
        group_key,
        display_artist,
        featuring,
        title,
        artist,
        year: h.year,
        format_version: h.version.map(|v| v.to_string()),
        encoding: encoding_str(parsed.encoding),
        is_duet: s.is_duet(),
        note_count: s.note_count(),
        notes_end_ms: finite(s.notes_range_ms().map(|r| r.end_ms)),
        preview_start_ms: finite(s.preview_start_ms()),
        parse_ok: parsed.is_playable(),
        error_count: parsed.errors().count(),
        warning_count: parsed.warnings().count(),
        diagnostics: parsed
            .diagnostics
            .iter()
            .map(|d| {
                (
                    d.line,
                    severity_str(d.severity),
                    kind_str(d.kind),
                    d.message.clone(),
                )
            })
            .collect(),
        values,
        fts_other: other.join(" "),
        media,
    }))
}

/// Header naming whose library a song came from (written by `ultragecko
/// library apply`; application-specific headers carry the application name
/// and a hyphen, as the format specification recommends).
pub const ORIGIN_HEADER: &str = "ULTRAGECKO-ORIGIN";

/// Header naming the film, musical, show or event a song is known from (a
/// "Known from …" tag, see `tags::from_name`).
pub const FROM_HEADER: &str = "ULTRAGECKO-FROM";

/// The comma-separated `#ULTRAGECKO-ORIGIN` values.
pub(crate) fn origins(h: &song::Headers) -> Vec<String> {
    h.extra_value(ORIGIN_HEADER)
        .map(|v| {
            v.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn delete_song(tx: &Transaction, rowid: i64) -> rusqlite::Result<()> {
    tx.execute("DELETE FROM songs_fts WHERE rowid = ?", [rowid])?;
    tx.execute("DELETE FROM songs WHERE rowid = ?", [rowid])?;
    Ok(())
}

fn write_song(
    tx: &Transaction,
    library_id: i64,
    c: &Candidate,
    old: Option<i64>,
    r: &SongRecord,
    dirs: &DirIndex,
) -> anyhow::Result<()> {
    let modified_at = c.mtime_ns.div_euclid(1_000_000_000);
    let rowid = match old {
        Some(rowid) => {
            tx.execute("DELETE FROM songs_fts WHERE rowid = ?", [rowid])?;
            for t in ["diagnostics", "song_values"] {
                tx.execute(&format!("DELETE FROM {t} WHERE song_rowid = ?"), [rowid])?;
            }
            // Media rows stay where the kind is still declared (see below),
            // so an edited .txt keeps its codec sniff and loudness.
            let kinds: Vec<&str> = r.media.iter().map(|(k, _)| k.as_str()).collect();
            let mut stmt = tx.prepare_cached("SELECT kind FROM media WHERE song_rowid = ?")?;
            let old: Vec<String> = stmt
                .query_map([rowid], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            for k in old.iter().filter(|k| !kinds.contains(&k.as_str())) {
                tx.execute(
                    "DELETE FROM media WHERE song_rowid = ? AND kind = ?",
                    params![rowid, k],
                )?;
            }
            tx.prepare_cached(
                "UPDATE songs SET file_size=?2, file_mtime_ns=?3, song_id=?4, title=?5, artist=?6,
                 title_key=?7, artist_key=?8, year=?9, format_version=?10, encoding=?11, is_duet=?12,
                 note_count=?13, notes_end_ms=?14, preview_start_ms=?15, parse_ok=?16, error_count=?17,
                 warning_count=?18, modified_at=?19, display_title=?20, group_key=?21,
                 display_artist=?22, featuring=?23 WHERE rowid=?1",
            )?
            .execute(params![
                rowid,
                c.size as i64,
                c.mtime_ns,
                r.song_id,
                r.title,
                r.artist,
                fold(&r.title),
                fold(&r.artist),
                r.year,
                r.format_version,
                r.encoding,
                r.is_duet,
                r.note_count as i64,
                r.notes_end_ms,
                r.preview_start_ms,
                r.parse_ok,
                r.error_count as i64,
                r.warning_count as i64,
                modified_at,
                r.display_title,
                r.group_key,
                r.display_artist,
                r.featuring,
            ])?;
            rowid
        }
        None => {
            tx.prepare_cached(
                "INSERT INTO songs (library_id, rel_path, file_size, file_mtime_ns, song_id, title, artist,
                 title_key, artist_key, year, format_version, encoding, is_duet, note_count, notes_end_ms,
                 preview_start_ms, parse_ok, playable, error_count, warning_count, missing_count,
                 has_video, has_cover, added_at, modified_at, display_title, group_key,
                 display_artist, featuring)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 0,
                         ?18, ?19, 0, 0, 0, ?20, ?21, ?22, ?23, ?24, ?25)",
            )?
            .execute(params![
                library_id,
                c.rel,
                c.size as i64,
                c.mtime_ns,
                r.song_id,
                r.title,
                r.artist,
                fold(&r.title),
                fold(&r.artist),
                r.year,
                r.format_version,
                r.encoding,
                r.is_duet,
                r.note_count as i64,
                r.notes_end_ms,
                r.preview_start_ms,
                r.parse_ok,
                r.error_count as i64,
                r.warning_count as i64,
                unix_now(),
                modified_at,
                r.display_title,
                r.group_key,
                r.display_artist,
                r.featuring,
            ])?;
            tx.last_insert_rowid()
        }
    };
    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO diagnostics (song_rowid, seq, line, severity, kind, message) VALUES (?, ?, ?, ?, ?, ?)",
        )?;
        for (seq, (line, sev, kind, msg)) in r.diagnostics.iter().enumerate() {
            stmt.execute(params![
                rowid,
                seq as i64,
                line.map(|l| l as i64),
                sev,
                kind,
                msg
            ])?;
        }
    }
    {
        let mut stmt = tx.prepare_cached(
            "INSERT OR IGNORE INTO song_values (song_rowid, field, pos, value, value_key) VALUES (?, ?, ?, ?, ?)",
        )?;
        for (pos, (field, value)) in r.values.iter().enumerate() {
            stmt.execute(params![rowid, field, pos as i64, value, fold(value)])?;
        }
    }
    tx.prepare_cached("INSERT INTO songs_fts (rowid, title, artist, other) VALUES (?, ?, ?, ?)")?
        .execute(params![rowid, r.title, r.artist, r.fts_other])?;
    {
        let song_dir = parent_rel(&c.rel);
        // A kind that stays resolved to the same file keeps its codec sniff
        // and loudness (the passes re-check the file's size and mtime).
        let mut stmt = tx.prepare_cached(
            "INSERT INTO media (song_rowid, kind, declared, resolved, missing_reason) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (song_rowid, kind) DO UPDATE SET
                declared = excluded.declared, resolved = excluded.resolved,
                missing_reason = excluded.missing_reason,
                codec = CASE WHEN resolved IS excluded.resolved THEN codec END,
                probe_key = CASE WHEN resolved IS excluded.resolved THEN probe_key END,
                loudness_lufs = CASE WHEN resolved IS excluded.resolved THEN loudness_lufs END,
                loudness_peak_db = CASE WHEN resolved IS excluded.resolved THEN loudness_peak_db END,
                loudness_key = CASE WHEN resolved IS excluded.resolved THEN loudness_key END,
                loudness_note = CASE WHEN resolved IS excluded.resolved THEN loudness_note END,
                audio_ms = CASE WHEN resolved IS excluded.resolved THEN audio_ms END",
        )?;
        for (kind, declared) in &r.media {
            let (resolved, reason) = resolution(dirs, song_dir, declared);
            stmt.execute(params![rowid, kind.as_str(), declared, resolved, reason])?;
        }
    }
    refresh_flags(tx, rowid)?;
    // Visible right away unless another file already provides this song.
    tx.prepare_cached(
        "UPDATE songs SET is_primary = NOT EXISTS (
             SELECT 1 FROM songs o WHERE o.song_id = songs.song_id AND o.rowid != songs.rowid AND o.is_primary)
         WHERE rowid = ?",
    )?
    .execute([rowid])?;
    Ok(())
}

fn resolution(
    dirs: &DirIndex,
    song_dir: &str,
    declared: &str,
) -> (Option<String>, Option<&'static str>) {
    match resolve(dirs, song_dir, declared) {
        Ok(p) => (Some(p), None),
        Err(Unresolved::NotFound) => (None, Some("not_found")),
        Err(Unresolved::OutsideFolder) => (None, Some("outside_folder")),
    }
}

/// Recomputes the media-derived flags of one song.
fn refresh_flags(tx: &Transaction, rowid: i64) -> rusqlite::Result<()> {
    tx.prepare_cached(
        "UPDATE songs SET
            missing_count = (SELECT count(*) FROM media WHERE song_rowid = songs.rowid AND resolved IS NULL),
            has_video = EXISTS (SELECT 1 FROM media WHERE song_rowid = songs.rowid AND kind = 'video' AND resolved IS NOT NULL),
            has_cover = EXISTS (SELECT 1 FROM media WHERE song_rowid = songs.rowid AND kind = 'cover' AND resolved IS NOT NULL),
            audio_codec = (SELECT codec FROM media WHERE song_rowid = songs.rowid AND kind = 'audio' AND resolved IS NOT NULL),
            needs_conversion = EXISTS (SELECT 1 FROM media WHERE song_rowid = songs.rowid AND kind = 'audio'
                                       AND resolved IS NOT NULL AND codec IN ('mp1', 'mp2')),
            playable = parse_ok AND EXISTS (SELECT 1 FROM media WHERE song_rowid = songs.rowid AND kind = 'audio'
                                            AND resolved IS NOT NULL AND (codec IS NULL OR codec NOT IN ('mp1', 'mp2')))
         WHERE rowid = ?",
    )?
    .execute([rowid])?;
    Ok(())
}

/// Re-resolves the media of every song of a library against fresh listings;
/// writes only what changed.
fn reresolve_media(tx: &Transaction, library_id: i64, dirs: &DirIndex) -> anyhow::Result<()> {
    let rows: Vec<(i64, String, String, String, Option<String>)> = {
        let mut stmt = tx.prepare(
            "SELECT m.song_rowid, s.rel_path, m.kind, m.declared, m.resolved
             FROM media m JOIN songs s ON s.rowid = m.song_rowid WHERE s.library_id = ?",
        )?;
        stmt.query_map([library_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?
        .collect::<Result<_, _>>()?
    };
    let mut changed = HashSet::new();
    {
        let mut update = tx.prepare(
            "UPDATE media SET resolved = ?, missing_reason = ? WHERE song_rowid = ? AND kind = ?",
        )?;
        for (rowid, rel, kind, declared, resolved) in rows {
            let (new, reason) = resolution(dirs, parent_rel(&rel), &declared);
            if new != resolved {
                update.execute(params![new, reason, rowid, kind])?;
                changed.insert(rowid);
            }
        }
    }
    for rowid in changed {
        refresh_flags(tx, rowid)?;
    }
    Ok(())
}

/// Sniffs the format of every resolved audio file whose size or mtime changed
/// since it was last sniffed (one `stat` per song per scan, a 64 KiB read only
/// for new or changed files), and updates the playable flags. Files the
/// browser cannot decode (MPEG Layer I/II in an `.mp3`) become unplayable with
/// `needs_conversion` set, instead of failing when the song starts.
///
/// The file reads run in parallel (on a first scan with a cold page cache
/// they are most of the scan time); the index is written afterwards.
fn probe_audio(
    tx: &Transaction,
    library_id: i64,
    root: &Path,
    lib: &Library,
) -> anyhow::Result<()> {
    let rows: Vec<(i64, String, Option<String>)> = {
        let mut stmt = tx.prepare(
            "SELECT m.song_rowid, m.resolved, m.probe_key FROM media m JOIN songs s ON s.rowid = m.song_rowid
             WHERE s.library_id = ? AND m.kind = 'audio' AND m.resolved IS NOT NULL",
        )?;
        stmt.query_map([library_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?
    };
    let probed: Vec<(i64, &'static str, String)> = rows
        .par_iter()
        .filter_map(|(rowid, rel, old_key)| {
            if lib.is_cancelled() {
                return None;
            }
            let path = root.join(rel);
            let key = file_stamp(&path)?;
            if old_key.as_deref() == Some(key.as_str()) {
                return None;
            }
            let codec = match std::panic::catch_unwind(|| probe::probe_audio(&path)) {
                Ok(Ok(p)) => p.codec,
                Ok(Err(e)) => {
                    tracing::debug!(path = %path.display(), "audio probe failed: {e}");
                    "unknown"
                }
                Err(_) => {
                    tracing::warn!(path = %path.display(), "audio probe crashed");
                    "unknown"
                }
            };
            Some((*rowid, codec, key))
        })
        .collect();
    // A changed file's loudness is stale: the loudness pass measures it again.
    let mut update = tx.prepare(
        "UPDATE media SET codec = ?, probe_key = ?, loudness_lufs = NULL, loudness_peak_db = NULL,
         loudness_note = NULL, audio_ms = NULL WHERE song_rowid = ? AND kind = 'audio'",
    )?;
    for (rowid, codec, key) in probed {
        update.execute(params![codec, key, rowid])?;
        refresh_flags(tx, rowid)?;
    }
    Ok(())
}

/// The `"size:mtime_ns"` stamp of a file, or `None` if it cannot be read.
pub(super) fn file_stamp(path: &Path) -> Option<String> {
    let m = std::fs::metadata(path).ok()?;
    let mtime = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Some(format!("{}:{mtime}", m.len()))
}

/// Records the size and mtime of every resolved cover in `media.probe_key`
/// (one `stat` per cover per scan, in parallel; only changes are written).
/// The API derives `cover_version` from it, so thumbnail URLs change when a
/// cover file is replaced even though the song's `.txt` did not change.
fn stamp_covers(
    tx: &Transaction,
    library_id: i64,
    root: &Path,
    lib: &Library,
) -> anyhow::Result<()> {
    let rows: Vec<(i64, String, Option<String>)> = {
        let mut stmt = tx.prepare(
            "SELECT m.song_rowid, m.resolved, m.probe_key FROM media m JOIN songs s ON s.rowid = m.song_rowid
             WHERE s.library_id = ? AND m.kind = 'cover' AND m.resolved IS NOT NULL",
        )?;
        stmt.query_map([library_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?
    };
    let changed: Vec<(i64, Option<String>)> = rows
        .par_iter()
        .filter_map(|(rowid, rel, old_key)| {
            if lib.is_cancelled() {
                return None;
            }
            let key = file_stamp(&root.join(rel));
            (key != *old_key).then_some((*rowid, key))
        })
        .collect();
    let mut update =
        tx.prepare("UPDATE media SET probe_key = ? WHERE song_rowid = ? AND kind = 'cover'")?;
    for (rowid, key) in changed {
        update.execute(params![key, rowid])?;
    }
    Ok(())
}

/// Picks one file per song id to show in listings: fewest missing media,
/// then lowest library id and path.
fn update_primaries(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS want_primary (rowid INTEGER PRIMARY KEY);
         DELETE FROM want_primary;
         INSERT INTO want_primary
            SELECT rowid FROM (
                SELECT rowid, row_number() OVER (
                    PARTITION BY song_id ORDER BY missing_count, library_id, rel_path) AS n
                FROM songs) WHERE n = 1;
         UPDATE songs SET is_primary = (rowid IN want_primary)
            WHERE is_primary != (rowid IN want_primary);",
    )
    .context("update primary songs")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn song_detection() {
        assert!(looks_like_song("\u{FEFF}#TITLE:x\n: 0 1 0 a\n"));
        assert!(looks_like_song("\n\n#artist : y\n"));
        assert!(!looks_like_song("# My README\nSome text"));
        assert!(!looks_like_song("Thanks for downloading!"));
    }
}
