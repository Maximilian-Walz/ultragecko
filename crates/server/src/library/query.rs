//! Read queries over the index, returning API types.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Component, Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter, types::Value};
use ultragecko_core::song::{self, TextEncoding};

use super::{
    Library, MediaKind,
    convert::{chart, diagnostic_json, encoding_str, headers_json},
    tags::{self, TagFacts},
    text::{fold, is_song_id, song_id},
};
use crate::api::types::{
    DiagnosticJson, FileRef, LibraryInfo, LibraryStats, MediaInfo, MissingMedia, Page,
    ProblemCounts, ProblemEntry, ProblemQuery, ProblemsResponse, SongDetail, SongListQuery,
    SongSummary, SortKey, SortOrder, UnreadableFile, ValueCount,
};

/// Errors of query functions, mapped to HTTP statuses by the API layer.
#[derive(Debug)]
pub enum QueryError {
    /// 404.
    NotFound(String),
    /// 400.
    BadRequest(String),
    /// 409: the file changed on disk since the last scan.
    Stale(String),
    /// 500.
    Internal(anyhow::Error),
}

impl<E: Into<anyhow::Error>> From<E> for QueryError {
    fn from(e: E) -> Self {
        Self::Internal(e.into())
    }
}

type QResult<T> = Result<T, QueryError>;

const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 500;

fn page_bounds(limit: Option<u32>, offset: Option<u32>) -> (u32, u32) {
    (
        limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT),
        offset.unwrap_or(0),
    )
}

const SUMMARY_COLS: &str = "s.rowid, s.song_id, s.title, s.artist, s.year, s.is_duet, s.playable, \
    s.has_video, s.has_cover, s.preview_start_ms, s.notes_end_ms, s.error_count, s.warning_count, \
    s.missing_count, s.library_id, s.rel_path, s.added_at, s.audio_codec, s.needs_conversion, \
    (SELECT mc.probe_key FROM media mc WHERE mc.song_rowid = s.rowid AND mc.kind = 'cover' AND mc.resolved IS NOT NULL), \
    (SELECT ma.loudness_lufs FROM media ma WHERE ma.song_rowid = s.rowid AND ma.kind = 'audio'), \
    (SELECT ma.loudness_peak_db FROM media ma WHERE ma.song_rowid = s.rowid AND ma.kind = 'audio'), \
    s.display_title, s.display_artist, s.featuring";
/// Number of columns in [`SUMMARY_COLS`]; columns a query adds after them start here.
const SUMMARY_N: usize = 25;

/// Reads [`SUMMARY_COLS`] (without the multi-valued fields).
fn summary_from_row(r: &Row) -> rusqlite::Result<(i64, SongSummary)> {
    Ok((
        r.get(0)?,
        SongSummary {
            id: r.get(1)?,
            display_title: {
                let d: String = r.get(22)?;
                if d.is_empty() { r.get(2)? } else { d }
            },
            title: r.get(2)?,
            display_artist: {
                let d: String = r.get(23)?;
                if d.is_empty() { r.get(3)? } else { d }
            },
            artist: r.get(3)?,
            year: r.get(4)?,
            duet: r.get(5)?,
            playable: r.get(6)?,
            has_video: r.get(7)?,
            has_cover: r.get(8)?,
            cover_version: r
                .get::<_, Option<String>>(19)?
                .as_deref()
                .map(cover_version),
            tags: Vec::new(),
            preview_start_ms: r.get(9)?,
            notes_end_ms: r.get(10)?,
            problems: ProblemCounts {
                errors: r.get(11)?,
                warnings: r.get(12)?,
                missing_media: r.get(13)?,
            },
            library_id: r.get(14)?,
            path: r.get(15)?,
            added_at: r.get(16)?,
            audio_codec: r.get(17)?,
            needs_conversion: r.get(18)?,
            // Both or neither: a measurement always has both.
            loudness_lufs: r
                .get::<_, Option<f64>>(20)?
                .filter(|_| r.get::<_, Option<f64>>(21).ok().flatten().is_some()),
            peak_db: r
                .get::<_, Option<f64>>(21)?
                .filter(|_| r.get::<_, Option<f64>>(20).ok().flatten().is_some()),
            languages: Vec::new(),
            genres: Vec::new(),
            editions: Vec::new(),
            origins: Vec::new(),
            keywords: Vec::new(),
        },
    ))
}

/// A short token that changes with the cover's `"size:mtime_ns"` stamp.
fn cover_version(stamp: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(&Sha256::digest(stamp.as_bytes())[..4])
}

/// One song of a listing page: its rowid, featured artists and summary
/// ([`page_row`]), before [`fill_page`].
type PageRow = (i64, String, SongSummary);

/// [`summary_from_row`] with the featured artists ([`SUMMARY_COLS`]' last column).
fn page_row(r: &Row) -> rusqlite::Result<PageRow> {
    let (rowid, s) = summary_from_row(r)?;
    Ok((rowid, r.get(SUMMARY_N - 1)?, s))
}

/// Fills in the multi-valued fields (languages, genres, editions, origins,
/// keywords) and the tags (see [`tags::song_tags`]: the song's own tags, and
/// what tells it apart from the other listed charts of its group) of a page
/// of songs, in two queries for the whole page: the other charts of each
/// song's group, then the values of all of them.
fn fill_page(conn: &Connection, rows: &mut [PageRow]) -> rusqlite::Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let ids = |ids: &mut dyn Iterator<Item = i64>| {
        let list: Vec<String> = ids.map(|i| i.to_string()).collect();
        format!("[{}]", list.join(","))
    };
    let page_ids = ids(&mut rows.iter().map(|r| r.0));
    // Other listed charts of each song's group (the `songs_group` index),
    // except charts of the same song id.
    let mut others: HashMap<i64, Vec<(i64, TagFacts)>> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT s.rowid, o.rowid, o.is_duet, o.notes_end_ms, o.featuring FROM songs s
             JOIN songs o ON o.is_primary = 1 AND o.group_key = s.group_key
             WHERE s.rowid IN (SELECT value FROM json_each(?1)) AND s.group_key != ''
               AND o.rowid != s.rowid AND o.song_id != s.song_id",
        )?;
        let mut q = stmt.query([&page_ids])?;
        while let Some(r) = q.next()? {
            let facts = TagFacts {
                duet: r.get(2)?,
                length_ms: r.get(3)?,
                featuring: r.get(4)?,
                ..Default::default()
            };
            others
                .entry(r.get(0)?)
                .or_default()
                .push((r.get(1)?, facts));
        }
    }
    // The values of the page's songs and of those other charts.
    let mut values: HashMap<i64, Vec<(String, String)>> = HashMap::new();
    {
        let all = ids(&mut rows
            .iter()
            .map(|r| r.0)
            .chain(others.values().flatten().map(|o| o.0)));
        let mut stmt = conn.prepare_cached(
            "SELECT song_rowid, field, value FROM song_values
             WHERE song_rowid IN (SELECT value FROM json_each(?1))
             ORDER BY song_rowid, field, pos, value_key",
        )?;
        let mut q = stmt.query([&all])?;
        while let Some(r) = q.next()? {
            values
                .entry(r.get(0)?)
                .or_default()
                .push((r.get(1)?, r.get(2)?));
        }
    }
    let none = Vec::new();
    // What tells charts apart: versions, "known from" and (others only:
    // the song's own come from its summary) languages.
    let read = |f: &mut TagFacts, rowid: i64, languages: bool| {
        for (field, value) in values.get(&rowid).unwrap_or(&none) {
            match field.as_str() {
                "version" => f.versions.push(value.clone()),
                "from" => f.from = Some(value.clone()),
                "language" if languages => f.languages.push(value.clone()),
                _ => {}
            }
        }
    };
    for (rowid, featuring, s) in rows.iter_mut() {
        for (field, value) in values.get(rowid).unwrap_or(&none) {
            let to = match field.as_str() {
                "language" => &mut s.languages,
                "genre" => &mut s.genres,
                "edition" => &mut s.editions,
                "origin" => &mut s.origins,
                "keyword" => &mut s.keywords,
                _ => continue,
            };
            to.push(value.clone());
        }
        let mut me = TagFacts {
            duet: s.duet,
            languages: s.languages.clone(),
            length_ms: s.notes_end_ms,
            featuring: std::mem::take(featuring),
            ..Default::default()
        };
        read(&mut me, *rowid, false);
        let facts: Vec<TagFacts> = others
            .remove(rowid)
            .unwrap_or_default()
            .into_iter()
            .map(|(other, mut f)| {
                read(&mut f, other, true);
                f
            })
            .collect();
        s.tags = tags::song_tags(&me, &facts);
    }
    Ok(())
}

/// Turns user search text into an FTS5 query: every word becomes a quoted
/// prefix term, all ANDed. `None` if nothing searchable remains.
pub(crate) fn fts_query(q: &str) -> Option<String> {
    let terms: Vec<String> = q
        .split_whitespace()
        .filter(|t| t.chars().any(char::is_alphanumeric))
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" AND "))
}

/// `GET /songs`.
pub fn list_songs(conn: &Connection, q: &SongListQuery) -> QResult<Page<SongSummary>> {
    let (limit, offset) = page_bounds(q.limit, q.offset);
    let mut joins = String::new();
    let mut conds = vec!["s.is_primary = 1".to_string()];
    let mut args: Vec<Value> = Vec::new();
    let fts = q.q.as_deref().and_then(fts_query);
    if let Some(m) = &fts {
        joins.push_str(" JOIN songs_fts ON songs_fts.rowid = s.rowid");
        conds.push("songs_fts MATCH ?".into());
        args.push(Value::Text(m.clone()));
    }
    for (field, value) in [
        ("language", &q.language),
        ("genre", &q.genre),
        ("edition", &q.edition),
        ("origin", &q.origin),
        ("keyword", &q.keyword),
    ] {
        if let Some(v) = value {
            conds.push(
                "EXISTS (SELECT 1 FROM song_values v WHERE v.song_rowid = s.rowid AND v.field = ? AND v.value_key = ?)"
                    .into(),
            );
            args.push(Value::Text(field.into()));
            args.push(Value::Text(fold(v)));
        }
    }
    for (cond, value) in [
        ("s.year = ?", q.year),
        ("s.year >= ?", q.year_from),
        ("s.year <= ?", q.year_to),
    ] {
        if let Some(v) = value {
            conds.push(cond.into());
            args.push(Value::Integer(v.into()));
        }
    }
    for (col, value) in [
        ("s.is_duet", q.duet),
        ("s.has_video", q.has_video),
        ("s.playable", q.playable),
    ] {
        if let Some(v) = value {
            conds.push(format!("{col} = ?"));
            args.push(Value::Integer(v.into()));
        }
    }
    let where_ = conds.join(" AND ");
    let total: i64 = conn.query_row(
        &format!("SELECT count(*) FROM songs s{joins} WHERE {where_}"),
        params_from_iter(args.iter()),
        |r| r.get(0),
    )?;

    let dir = match q.order {
        SortOrder::Asc => "ASC",
        SortOrder::Desc => "DESC",
    };
    let sort = match q.sort {
        Some(SortKey::Relevance) | None if fts.is_some() => SortKey::Relevance,
        Some(SortKey::Relevance) | None => SortKey::Artist,
        Some(k) => k,
    };
    let order_by = match sort {
        SortKey::Relevance => {
            format!("bm25(songs_fts, 10.0, 6.0, 1.0) {dir}, s.artist_key, s.title_key")
        }
        SortKey::Artist => format!("s.artist_key {dir}, s.title_key {dir}, s.rowid"),
        SortKey::Title => format!("s.title_key {dir}, s.artist_key {dir}, s.rowid"),
        // Read in this order from songs_year_asc / songs_year_desc (schema.rs).
        SortKey::Year => {
            format!("s.year IS NULL, s.year {dir}, s.artist_key, s.title_key, s.rowid")
        }
        SortKey::Added => format!("s.added_at {dir}, s.rowid {dir}"),
    };
    let sql = format!(
        "SELECT {SUMMARY_COLS} FROM songs s{joins} WHERE {where_} ORDER BY {order_by} LIMIT ? OFFSET ?"
    );
    args.push(Value::Integer(limit.into()));
    args.push(Value::Integer(offset.into()));
    let mut stmt = conn.prepare(&sql)?;
    let mut rows: Vec<PageRow> = stmt
        .query_map(params_from_iter(args.iter()), page_row)?
        .collect::<Result<_, _>>()?;
    fill_page(conn, &mut rows)?;
    let items = rows.into_iter().map(|r| r.2).collect();
    Ok(Page {
        total: total as u64,
        offset,
        limit,
        items,
    })
}

/// The file chosen to represent a song id.
struct SongFile {
    rowid: i64,
    featuring: String,
    summary: SongSummary,
    root: PathBuf,
    encoding: String,
    modified_at: i64,
}

fn song_file(conn: &Connection, id: &str) -> QResult<SongFile> {
    if !is_song_id(id) {
        return Err(QueryError::NotFound(format!("no song with id {id:?}")));
    }
    let sql = format!(
        "SELECT {SUMMARY_COLS}, l.path, s.encoding, s.modified_at FROM songs s
         JOIN libraries l ON l.id = s.library_id
         WHERE s.song_id = ? ORDER BY s.is_primary DESC, s.missing_count, s.library_id, s.rel_path LIMIT 1"
    );
    let found = conn
        .query_row(&sql, [id], |r| {
            let (rowid, featuring, summary) = page_row(r)?;
            Ok(SongFile {
                rowid,
                featuring,
                summary,
                root: PathBuf::from(r.get::<_, String>(SUMMARY_N)?),
                encoding: r.get(SUMMARY_N + 1)?,
                modified_at: r.get(SUMMARY_N + 2)?,
            })
        })
        .optional()?;
    found.ok_or_else(|| QueryError::NotFound(format!("no song with id {id}")))
}

/// The listing entry of one song (no file I/O, unlike [`song_detail`]).
pub fn song_summary(conn: &Connection, id: &str) -> QResult<SongSummary> {
    let f = song_file(conn, id)?;
    let mut row = [(f.rowid, f.featuring, f.summary)];
    fill_page(conn, &mut row)?;
    let [(_, _, summary)] = row;
    Ok(summary)
}

/// Every listed song's cover file and content type, in the default listing
/// order (artist, title), for the thumbnail pass after a scan.
pub fn cover_files(conn: &Connection) -> anyhow::Result<Vec<(PathBuf, String)>> {
    let mut stmt = conn.prepare(
        "SELECT l.path, m.resolved FROM songs s
         JOIN libraries l ON l.id = s.library_id
         JOIN media m ON m.song_rowid = s.rowid AND m.kind = 'cover'
         WHERE s.is_primary = 1 AND m.resolved IS NOT NULL
         ORDER BY s.artist_key, s.title_key",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = Vec::new();
    for row in rows {
        let (root, rel) = row?;
        if let Some(path) = safe_join(Path::new(&root), &rel) {
            out.push((path, content_type(MediaKind::Cover, &rel)));
        }
    }
    Ok(out)
}

/// Joins an indexed relative path onto its root, refusing anything but plain
/// components (defence in depth: indexed paths never contain such parts).
fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for part in rel.split('/') {
        let p = Path::new(part);
        let mut comps = p.components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(_)), None) => path.push(part),
            _ => return None,
        }
    }
    Some(path)
}

/// `GET /songs/{id}`: re-reads and parses the file for the chart and diagnostics.
pub fn song_detail(conn: &Connection, id: &str) -> QResult<SongDetail> {
    let f = song_file(conn, id)?;
    let path = safe_join(&f.root, &f.summary.path)
        .ok_or_else(|| QueryError::NotFound("invalid indexed path".into()))?;
    let bytes = std::fs::read(&path).map_err(|e| {
        QueryError::Stale(format!(
            "song file cannot be read ({e}); rescan the library"
        ))
    })?;
    let decoded = song::decode(&bytes);
    if song_id(&decoded.text) != id {
        return Err(QueryError::Stale(
            "song file changed since the last scan; rescan the library".into(),
        ));
    }
    let parsed = song::parse(&bytes);
    let mut row = [(f.rowid, f.featuring, f.summary)];
    fill_page(conn, &mut row)?;
    let [(_, _, summary)] = row;

    let mut media = BTreeMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT kind, declared, resolved, missing_reason, codec FROM media WHERE song_rowid = ?",
        )?;
        let mut rows = stmt.query([f.rowid])?;
        while let Some(r) = rows.next()? {
            let kind: String = r.get(0)?;
            let resolved: Option<String> = r.get(2)?;
            media.insert(
                kind.clone(),
                MediaInfo {
                    declared: r.get(1)?,
                    available: resolved.is_some(),
                    url: resolved.map(|_| format!("/api/v1/songs/{id}/{kind}")),
                    missing_reason: r.get(3)?,
                    codec: r.get(4)?,
                },
            );
        }
    }
    let duplicates = {
        let mut stmt = conn.prepare_cached(
            "SELECT library_id, rel_path FROM songs WHERE song_id = ? AND rowid != ? ORDER BY library_id, rel_path",
        )?;
        stmt.query_map(params![id, f.rowid], |r| {
            Ok(FileRef {
                library_id: r.get(0)?,
                path: r.get(1)?,
            })
        })?
        .collect::<Result<_, _>>()?
    };
    Ok(SongDetail {
        format_version: parsed.song.headers.version.map(|v| v.to_string()),
        encoding: encoding_str(parsed.encoding).to_string(),
        parse_ok: parsed.is_playable(),
        headers: headers_json(&parsed.song.headers),
        diagnostics: parsed.diagnostics.iter().map(diagnostic_json).collect(),
        media,
        txt_url: format!("/api/v1/songs/{id}/txt"),
        duplicates,
        modified_at: f.modified_at,
        chart: chart(&parsed.song),
        summary,
    })
}

/// A file the API may serve, resolved from the index only.
pub struct MediaFile {
    /// Absolute path.
    pub path: PathBuf,
    /// `Content-Type` to send.
    pub content_type: String,
}

/// What to serve for `GET /songs/{id}/{file}`; `file` is a media kind or `txt`.
pub fn media_file(conn: &Connection, id: &str, file: &str) -> QResult<MediaFile> {
    let kind = if file == "txt" {
        None
    } else {
        Some(
            MediaKind::parse(file)
                .ok_or_else(|| QueryError::NotFound(format!("unknown file kind {file:?}")))?,
        )
    };
    let f = song_file(conn, id)?;
    let rel = match kind {
        None => f.summary.path.clone(),
        Some(k) => conn
            .query_row(
                "SELECT resolved FROM media WHERE song_rowid = ? AND kind = ?",
                params![f.rowid, k.as_str()],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .ok_or_else(|| {
                QueryError::NotFound(format!("song {id} has no available {file} file"))
            })?,
    };
    let path = safe_join(&f.root, &rel)
        .ok_or_else(|| QueryError::NotFound("invalid indexed path".into()))?;
    let content_type = match kind {
        None => format!("text/plain; charset={}", txt_charset(&f.encoding)),
        Some(k) => content_type(k, &rel),
    };
    Ok(MediaFile { path, content_type })
}

fn txt_charset(encoding: &str) -> &'static str {
    match encoding {
        e if e == encoding_str(TextEncoding::Windows1252) => "windows-1252",
        e if e == encoding_str(TextEncoding::Windows1250) => "windows-1250",
        e if e == encoding_str(TextEncoding::Utf16Le)
            || e == encoding_str(TextEncoding::Utf16Be) =>
        {
            "utf-16"
        }
        _ => "utf-8",
    }
}

/// Content type by extension, taking the media kind into account for
/// containers used for both audio and video (`.ogg`, `.mp4`, `.webm`).
pub fn content_type(kind: MediaKind, rel: &str) -> String {
    let ext = Path::new(rel)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let audio = matches!(
        kind,
        MediaKind::Audio | MediaKind::Vocals | MediaKind::Instrumental
    );
    let known = match (ext.as_str(), audio) {
        ("mp3", _) => "audio/mpeg",
        ("ogg" | "oga" | "opus", true) => "audio/ogg",
        ("ogg" | "ogv", false) => "video/ogg",
        ("m4a" | "mp4", true) => "audio/mp4",
        ("aac", _) => "audio/aac",
        ("flac", _) => "audio/flac",
        ("wav", _) => "audio/wav",
        ("wma", _) => "audio/x-ms-wma",
        ("webm", true) => "audio/webm",
        ("webm", false) => "video/webm",
        ("mp4" | "m4v", false) => "video/mp4",
        ("mkv", _) => "video/x-matroska",
        ("avi" | "divx", _) => "video/x-msvideo",
        ("mpg" | "mpeg", _) => "video/mpeg",
        ("flv", _) => "video/x-flv",
        ("wmv", _) => "video/x-ms-wmv",
        ("mov", _) => "video/quicktime",
        ("jpg" | "jpeg", _) => "image/jpeg",
        ("png", _) => "image/png",
        ("gif", _) => "image/gif",
        ("webp", _) => "image/webp",
        ("bmp", _) => "image/bmp",
        _ => "",
    };
    if known.is_empty() {
        mime_guess::from_path(rel)
            .first_raw()
            .unwrap_or("application/octet-stream")
            .to_string()
    } else {
        known.to_string()
    }
}

fn count(conn: &Connection, sql: &str) -> rusqlite::Result<u64> {
    conn.query_row(sql, [], |r| r.get::<_, i64>(0))
        .map(|n| n as u64)
}

fn value_counts(
    conn: &Connection,
    sql: &str,
    p: impl rusqlite::Params,
) -> rusqlite::Result<Vec<ValueCount>> {
    let mut stmt = conn.prepare(sql)?;
    stmt.query_map(p, |r| {
        Ok(ValueCount {
            value: r.get(0)?,
            count: r.get::<_, i64>(1)? as u64,
        })
    })?
    .collect()
}

/// `GET /origins`: every `#ULTRAGECKO-ORIGIN` value with its number of
/// (distinct) songs, by name. Empty when no song has the header.
pub fn origins(conn: &Connection) -> QResult<Vec<ValueCount>> {
    Ok(value_counts(
        conn,
        "SELECT min(v.value), count(DISTINCT s.rowid) FROM song_values v
         JOIN songs s ON s.rowid = v.song_rowid
         WHERE s.is_primary AND v.field = 'origin' GROUP BY v.value_key ORDER BY v.value_key",
        [],
    )?)
}

/// `GET /keywords`: every `#TAGS` value with its number of (distinct) songs,
/// by name. Empty when no song has the header.
pub fn keywords(conn: &Connection) -> QResult<Vec<ValueCount>> {
    Ok(value_counts(
        conn,
        "SELECT min(v.value), count(DISTINCT s.rowid) FROM song_values v
         JOIN songs s ON s.rowid = v.song_rowid
         WHERE s.is_primary AND v.field = 'keyword' GROUP BY v.value_key ORDER BY v.value_key",
        [],
    )?)
}

/// `GET /stats` (without the scan status, which the caller fills in).
pub fn stats(conn: &Connection) -> QResult<LibraryStats> {
    let mut st = LibraryStats {
        songs: count(conn, "SELECT count(*) FROM songs WHERE is_primary")?,
        files: count(conn, "SELECT count(*) FROM songs")?,
        playable: count(
            conn,
            "SELECT count(*) FROM songs WHERE is_primary AND playable",
        )?,
        duets: count(
            conn,
            "SELECT count(*) FROM songs WHERE is_primary AND is_duet",
        )?,
        with_video: count(
            conn,
            "SELECT count(*) FROM songs WHERE is_primary AND has_video",
        )?,
        with_errors: count(
            conn,
            "SELECT count(*) FROM songs WHERE is_primary AND error_count > 0",
        )?,
        with_warnings: count(
            conn,
            "SELECT count(*) FROM songs WHERE is_primary AND warning_count > 0",
        )?,
        needs_conversion: count(
            conn,
            "SELECT count(*) FROM songs WHERE is_primary AND needs_conversion",
        )?,
        ..Default::default()
    };
    st.duplicate_files = st.files - st.songs;
    for v in value_counts(
        conn,
        "SELECT m.kind, count(*) FROM media m JOIN songs s ON s.rowid = m.song_rowid
         WHERE s.is_primary AND m.resolved IS NULL GROUP BY m.kind",
        [],
    )? {
        st.missing_media.insert(v.value, v.count);
    }
    for v in value_counts(
        conn,
        "SELECT encoding, count(*) FROM songs GROUP BY encoding",
        [],
    )? {
        st.encodings.insert(v.value, v.count);
    }
    let top =
        "SELECT min(v.value), count(*) FROM song_values v JOIN songs s ON s.rowid = v.song_rowid
               WHERE s.is_primary AND v.field = ? GROUP BY v.value_key ORDER BY 2 DESC, 1 LIMIT 20";
    st.languages = value_counts(conn, top, ["language"])?;
    st.genres = value_counts(conn, top, ["genre"])?;
    st.editions = value_counts(conn, top, ["edition"])?;
    st.origins = value_counts(conn, top, ["origin"])?;
    st.diagnostics = value_counts(
        conn,
        "SELECT d.severity || '/' || d.kind, count(DISTINCT d.song_rowid) FROM diagnostics d
         JOIN songs s ON s.rowid = d.song_rowid WHERE s.is_primary
         GROUP BY d.severity, d.kind
         ORDER BY CASE d.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, 2 DESC",
        [],
    )?;
    let mut stmt = conn.prepare(
        "SELECT l.id, l.name, l.available, (SELECT count(*) FROM songs s WHERE s.library_id = l.id)
         FROM libraries l ORDER BY l.id",
    )?;
    st.libraries = stmt
        .query_map([], |r| {
            Ok(LibraryInfo {
                id: r.get(0)?,
                name: r.get(1)?,
                available: r.get(2)?,
                files: r.get::<_, i64>(3)? as u64,
            })
        })?
        .collect::<Result<_, _>>()?;
    Ok(st)
}

fn problem_diagnostics(conn: &Connection, rowid: i64) -> rusqlite::Result<Vec<DiagnosticJson>> {
    let mut stmt = conn.prepare_cached(
        "SELECT line, severity, kind, message FROM diagnostics
         WHERE song_rowid = ? AND severity != 'info' ORDER BY seq",
    )?;
    stmt.query_map([rowid], |r| {
        Ok(DiagnosticJson {
            line: r.get::<_, Option<i64>>(0)?.map(|l| l as usize),
            severity: r.get(1)?,
            kind: r.get(2)?,
            message: r.get(3)?,
        })
    })?
    .collect()
}

fn missing_media(conn: &Connection, rowid: i64) -> rusqlite::Result<Vec<MissingMedia>> {
    let mut stmt = conn.prepare_cached(
        "SELECT kind, declared, missing_reason FROM media WHERE song_rowid = ? AND resolved IS NULL ORDER BY kind",
    )?;
    stmt.query_map([rowid], |r| {
        Ok(MissingMedia {
            kind: r.get(0)?,
            declared: r.get(1)?,
            reason: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        })
    })?
    .collect()
}

/// How long (ms) a song's notes go on after its audio has ended; NULL when
/// they do not (a last note held a little too long is no fault).
const CUT_SHORT: &str = "(SELECT s.notes_end_ms - m.audio_ms FROM media m
     WHERE m.song_rowid = s.rowid AND m.kind = 'audio' AND s.notes_end_ms > m.audio_ms + 2000)";

/// `GET /problems`.
pub fn problems(conn: &Connection, q: &ProblemQuery) -> QResult<ProblemsResponse> {
    let (limit, offset) = page_bounds(q.limit, q.offset);
    let warnings = format!(
        "({CUT_SHORT} IS NOT NULL OR (s.warning_count > 0 AND EXISTS (SELECT 1 FROM diagnostics d
         WHERE d.song_rowid = s.rowid AND d.severity = 'warning' AND d.kind <> 'deprecated')))"
    );
    let mut conds = vec![match q.filter.as_deref().unwrap_or("all") {
        "all" => "(s.error_count > 0 OR s.warning_count > 0 OR s.missing_count > 0 OR s.needs_conversion OR NOT s.is_primary)",
        "errors" => "s.error_count > 0",
        // Without old notations the game understands (`deprecated`): nothing to look at.
        "warnings" => &warnings,
        "missing_media" => "s.missing_count > 0",
        "duplicates" => "NOT s.is_primary",
        "unplayable" => "NOT s.playable",
        "needs_conversion" => "s.needs_conversion",
        "same_song" => {
            // A duet, another version (live, radio edit, ...) or another language is another
            // song. Files that name no language match any. (Both is_primary values: the index.)
            "EXISTS (SELECT 1 FROM songs o
             WHERE o.is_primary IN (0, 1) AND o.group_key = s.group_key AND o.rowid <> s.rowid
               AND o.is_duet = s.is_duet
               AND NOT EXISTS (SELECT value_key FROM song_values WHERE song_rowid = s.rowid AND field = 'version'
                               EXCEPT SELECT value_key FROM song_values WHERE song_rowid = o.rowid AND field = 'version')
               AND NOT EXISTS (SELECT value_key FROM song_values WHERE song_rowid = o.rowid AND field = 'version'
                               EXCEPT SELECT value_key FROM song_values WHERE song_rowid = s.rowid AND field = 'version')
               AND (NOT EXISTS (SELECT 1 FROM song_values WHERE song_rowid = s.rowid AND field = 'language')
                    OR NOT EXISTS (SELECT 1 FROM song_values WHERE song_rowid = o.rowid AND field = 'language')
                    OR EXISTS (SELECT 1 FROM song_values a JOIN song_values b USING (field, value_key)
                               WHERE a.field = 'language' AND a.song_rowid = s.rowid AND b.song_rowid = o.rowid)))"
        }
        other => return Err(QueryError::BadRequest(format!("unknown filter {other:?}"))),
    }
    .to_string()];
    match q.playable {
        Some(true) => conds.push("s.playable".into()),
        Some(false) => conds.push("NOT s.playable".into()),
        None => {}
    }
    let mut args: Vec<Value> = Vec::new();
    if let Some(kind) = &q.kind {
        conds.push(
            "EXISTS (SELECT 1 FROM diagnostics d WHERE d.song_rowid = s.rowid AND d.kind = ?)"
                .into(),
        );
        args.push(Value::Text(kind.clone()));
    }
    match q.missing.as_deref() {
        None => {}
        Some("any") => conds.push("s.missing_count > 0".into()),
        Some(m) => {
            let k = MediaKind::parse(m)
                .ok_or_else(|| QueryError::BadRequest(format!("unknown media kind {m:?}")))?;
            conds.push(
                "EXISTS (SELECT 1 FROM media m WHERE m.song_rowid = s.rowid AND m.kind = ? AND m.resolved IS NULL)"
                    .into(),
            );
            args.push(Value::Text(k.as_str().into()));
        }
    }
    let where_ = conds.join(" AND ");
    let total: i64 = conn.query_row(
        &format!("SELECT count(*) FROM songs s WHERE {where_}"),
        params_from_iter(args.iter()),
        |r| r.get(0),
    )?;
    args.push(Value::Integer(limit.into()));
    args.push(Value::Integer(offset.into()));
    let order = match q.filter.as_deref() {
        Some("same_song") => "s.group_key, s.is_duet, s.is_primary DESC,".to_string(),
        Some("warnings") => format!("s.playable, {CUT_SHORT} DESC, s.error_count DESC,"),
        _ => "s.playable, s.error_count DESC,".to_string(),
    };
    let sql = format!(
        "SELECT {SUMMARY_COLS}, s.is_primary, {CUT_SHORT} FROM songs s WHERE {where_}
         ORDER BY {order} s.library_id, s.rel_path LIMIT ? OFFSET ?"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows: Vec<(i64, SongSummary, bool, Option<f64>)> = stmt
        .query_map(params_from_iter(args.iter()), |r| {
            let (rowid, s) = summary_from_row(r)?;
            Ok((rowid, s, r.get(SUMMARY_N)?, r.get(SUMMARY_N + 1)?))
        })?
        .collect::<Result<_, _>>()?;
    let mut items = Vec::with_capacity(rows.len());
    for (rowid, s, primary, cut_short_ms) in rows {
        items.push(ProblemEntry {
            cut_short_ms,
            diagnostics: problem_diagnostics(conn, rowid)?,
            missing_media: missing_media(conn, rowid)?,
            id: s.id,
            title: s.title,
            artist: s.artist,
            library_id: s.library_id,
            path: s.path,
            playable: s.playable,
            needs_conversion: s.needs_conversion,
            problems: s.problems,
            duplicate: !primary,
        });
    }
    let unreadable = if offset == 0 {
        unreadable_files(conn, 500)?
    } else {
        Vec::new()
    };
    Ok(ProblemsResponse {
        page: Page {
            total: total as u64,
            offset,
            limit,
            items,
        },
        unreadable,
    })
}

/// Absolute path of a file the index knows (a song's `.txt` or one that could
/// not be read), for opening its folder on this computer; `None` for any other.
pub fn file_path(
    conn: &Connection,
    library_id: i64,
    path: &str,
) -> rusqlite::Result<Option<std::path::PathBuf>> {
    let root: Option<String> = conn
        .query_row(
            "SELECT l.path FROM libraries l WHERE l.id = ?1 AND
             (EXISTS (SELECT 1 FROM songs s WHERE s.library_id = ?1 AND s.rel_path = ?2)
              OR EXISTS (SELECT 1 FROM scan_errors e WHERE e.library_id = ?1 AND e.rel_path = ?2))",
            rusqlite::params![library_id, path],
            |r| r.get(0),
        )
        .optional()?;
    // Component by component: the index has `/`, Windows wants `\`.
    Ok(root.map(|r| {
        let mut p = std::path::PathBuf::from(r);
        p.extend(path.split('/'));
        p
    }))
}

/// Absolute path of a song's `.txt`. An edited file has another id: then the
/// one with the same title and artist (and as much a duet) counts.
pub fn song_path(
    conn: &Connection,
    id: &str,
    title: &str,
    artist: &str,
    duet: bool,
) -> rusqlite::Result<Option<std::path::PathBuf>> {
    let found: Option<(i64, String)> = conn
        .query_row(
            "SELECT library_id, rel_path FROM songs
             WHERE song_id = ?1 OR (title = ?2 AND artist = ?3 AND is_duet = ?4)
             ORDER BY song_id = ?1 DESC, is_primary DESC LIMIT 1",
            rusqlite::params![id, title, artist, duet],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    match found {
        Some((library_id, path)) => file_path(conn, library_id, &path),
        None => Ok(None),
    }
}

fn unreadable_files(conn: &Connection, limit: i64) -> rusqlite::Result<Vec<UnreadableFile>> {
    let mut stmt = conn
        .prepare("SELECT library_id, rel_path, message FROM scan_errors ORDER BY library_id, rel_path LIMIT ?")?;
    stmt.query_map([limit], |r| {
        Ok(UnreadableFile {
            library_id: r.get(0)?,
            path: r.get(1)?,
            message: r.get(2)?,
        })
    })?
    .collect()
}

/// Everything the `scan` command prints.
pub struct ScanSummary {
    pub stats: LibraryStats,
    /// Absolute root paths by library id (local output only).
    pub roots: Vec<(i64, String)>,
    /// Unplayable songs: because of parser errors / only because audio is missing.
    pub unplayable_parse: u64,
    pub unplayable_audio: u64,
    /// Diagnostic groups, most severe and most common first.
    pub diagnostic_groups: Vec<DiagnosticGroup>,
    pub unreadable: Vec<UnreadableFile>,
    pub unreadable_total: u64,
    /// Up to N `(kind, library_id, txt path, declared file)` examples per media kind.
    pub missing_examples: Vec<(String, i64, String, String)>,
}

/// Songs sharing a diagnostic kind.
pub struct DiagnosticGroup {
    pub severity: String,
    pub kind: String,
    /// Distinct songs affected.
    pub songs: u64,
    /// Total occurrences.
    pub occurrences: u64,
    /// Up to N `(library_id, path, line, message)` examples, one per song.
    pub examples: Vec<(i64, String, Option<i64>, String)>,
}

impl Library {
    /// Summary of the whole index for the `scan` command.
    pub fn scan_summary(&self, examples: usize) -> anyhow::Result<ScanSummary> {
        self.with_conn(|conn| {
            let stats = stats(conn).map_err(|e| match e {
                QueryError::Internal(e) => e,
                other => anyhow::anyhow!("{other:?}"),
            })?;
            let mut stmt = conn.prepare("SELECT id, path FROM libraries ORDER BY id")?;
            let roots = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
            let unplayable_parse = count(conn, "SELECT count(*) FROM songs WHERE is_primary AND NOT parse_ok")?;
            let unplayable_audio =
                count(conn, "SELECT count(*) FROM songs WHERE is_primary AND parse_ok AND NOT playable AND NOT needs_conversion")?;
            let mut groups: Vec<DiagnosticGroup> = {
                let mut stmt = conn.prepare(
                    "SELECT d.severity, d.kind, count(DISTINCT d.song_rowid), count(*) FROM diagnostics d
                     JOIN songs s ON s.rowid = d.song_rowid WHERE s.is_primary
                     GROUP BY d.severity, d.kind
                     ORDER BY CASE d.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, 3 DESC",
                )?;
                stmt.query_map([], |r| {
                    Ok(DiagnosticGroup {
                        severity: r.get(0)?,
                        kind: r.get(1)?,
                        songs: r.get::<_, i64>(2)? as u64,
                        occurrences: r.get::<_, i64>(3)? as u64,
                        examples: Vec::new(),
                    })
                })?
                .collect::<Result<_, _>>()?
            };
            let mut ex = conn.prepare(
                "SELECT s.library_id, s.rel_path, d.line, d.message FROM diagnostics d
                 JOIN songs s ON s.rowid = d.song_rowid
                 WHERE s.is_primary AND d.severity = ? AND d.kind = ?
                   AND d.seq = (SELECT min(seq) FROM diagnostics d2
                                WHERE d2.song_rowid = d.song_rowid AND d2.severity = d.severity AND d2.kind = d.kind)
                 ORDER BY s.library_id, s.rel_path LIMIT ?",
            )?;
            for g in &mut groups {
                g.examples = ex
                    .query_map(params![g.severity, g.kind, examples as i64], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                    })?
                    .collect::<Result<_, _>>()?;
            }
            let mut missing_examples = Vec::new();
            {
                let mut stmt = conn.prepare(
                    "SELECT s.library_id, s.rel_path, m.declared FROM media m JOIN songs s ON s.rowid = m.song_rowid
                     WHERE s.is_primary AND m.kind = ? AND m.resolved IS NULL
                     ORDER BY s.library_id, s.rel_path LIMIT ?",
                )?;
                for kind in MediaKind::ALL {
                    let rows = stmt.query_map(params![kind.as_str(), examples as i64], |r| {
                        Ok((kind.as_str().to_string(), r.get(0)?, r.get(1)?, r.get(2)?))
                    })?;
                    for row in rows {
                        missing_examples.push(row?);
                    }
                }
            }
            Ok(ScanSummary {
                missing_examples,
                stats,
                roots,
                unplayable_parse,
                unplayable_audio,
                diagnostic_groups: groups,
                unreadable: unreadable_files(conn, examples.max(1) as i64 * 4)?,
                unreadable_total: count(conn, "SELECT count(*) FROM scan_errors")?,
            })
        })
    }
}

/// The per-song lookups [`fill_page`] replaced (one to four queries per
/// song), kept to check that it gives the same results.
#[cfg(test)]
pub(crate) mod per_row {
    use rusqlite::Connection;

    use super::{SongSummary, TagFacts, tags};

    /// Sets `s.tags` (see [`tags::song_tags`]): the song's own tags, and what
    /// tells it apart from the other listed charts of its group. One lookup on
    /// the `songs_group` index per song; the others' values are read only when
    /// there are any. Needs [`fill_values`] first.
    pub(super) fn fill_tags(
        conn: &Connection,
        rowid: i64,
        s: &mut SongSummary,
    ) -> rusqlite::Result<()> {
        let mut me = TagFacts {
            duet: s.duet,
            languages: s.languages.clone(),
            length_ms: s.notes_end_ms,
            ..Default::default()
        };
        let mut values = conn.prepare_cached(
        "SELECT field, value FROM song_values WHERE song_rowid = ? AND field IN ('version', 'language', 'from') ORDER BY field, pos",
    )?;
        let read = |f: &mut TagFacts,
                    rows: &mut rusqlite::Rows,
                    languages: bool|
         -> rusqlite::Result<()> {
            while let Some(r) = rows.next()? {
                let field: String = r.get(0)?;
                let value: String = r.get(1)?;
                match field.as_str() {
                    "version" => f.versions.push(value),
                    "from" => f.from = Some(value),
                    _ if languages => f.languages.push(value),
                    _ => {}
                }
            }
            Ok(())
        };
        read(&mut me, &mut values.query([rowid])?, false)?;
        me.featuring = conn
            .prepare_cached("SELECT featuring FROM songs WHERE rowid = ?")?
            .query_row([rowid], |r| r.get(0))?;
        let others: Vec<(i64, bool, Option<f64>, String)> = {
            let mut stmt = conn.prepare_cached(
                "SELECT o.rowid, o.is_duet, o.notes_end_ms, o.featuring FROM songs s
             JOIN songs o ON o.is_primary = 1 AND o.group_key = s.group_key
             WHERE s.rowid = ?1 AND s.group_key != '' AND o.rowid != ?1 AND o.song_id != s.song_id",
            )?;
            stmt.query_map([rowid], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<Result<_, _>>()?
        };
        let mut facts = Vec::with_capacity(others.len());
        for (other, duet, length_ms, featuring) in others {
            let mut f = TagFacts {
                duet,
                length_ms,
                featuring,
                ..Default::default()
            };
            read(&mut f, &mut values.query([other])?, true)?;
            facts.push(f);
        }
        s.tags = tags::song_tags(&me, &facts);
        Ok(())
    }

    pub(super) fn fill_values(
        conn: &Connection,
        rowid: i64,
        s: &mut SongSummary,
    ) -> rusqlite::Result<()> {
        let mut stmt = conn.prepare_cached(
            "SELECT field, value FROM song_values WHERE song_rowid = ? ORDER BY field, pos",
        )?;
        let mut rows = stmt.query([rowid])?;
        while let Some(r) = rows.next()? {
            let field: String = r.get(0)?;
            let value: String = r.get(1)?;
            match field.as_str() {
                "language" => s.languages.push(value),
                "genre" => s.genres.push(value),
                "edition" => s.editions.push(value),
                "origin" => s.origins.push(value),
                "keyword" => s.keywords.push(value),
                _ => {}
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// [`fill_page`] (two queries per page) gives the same listings, byte
    /// for byte, as the per-song lookups it replaced ([`per_row`]): on a small
    /// library of same-song charts (languages, a duet, featured artists,
    /// versions, "known from") and on the demo library when it was generated
    /// (`testdata/generated/demo-library`, by `scripts/gen-demo-library.py`).
    #[test]
    fn fill_page_matches_per_row_lookups() {
        use std::fs;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        let charts = [
            (
                "en",
                "#TITLE:Glow\n#ARTIST:Fern\n#LANGUAGE:English\n#GENRE:Pop\n#TAGS:Party, Summer",
            ),
            (
                "es",
                "#TITLE:Glow\n#ARTIST:Fern\n#LANGUAGE:Spanish, English",
            ),
            ("unknown", "#TITLE:Glow\n#ARTIST:Fern"),
            (
                "feat",
                "#TITLE:Glow\n#ARTIST:Fern feat. Moss\n#LANGUAGE:English",
            ),
            (
                "acoustic",
                "#TITLE:Glow (Acoustic)\n#ARTIST:Fern\n#LANGUAGE:English",
            ),
            (
                "from",
                "#TITLE:Glow\n#ARTIST:Fern\n#ULTRAGECKO-FROM:Some Film\n#ULTRAGECKO-ORIGIN:Film",
            ),
            (
                "long",
                "#TITLE:Glow\n#ARTIST:Fern\n#LANGUAGE:English\n#EDITION:Party Pack",
            ),
            ("other", "#TITLE:Moss Song\n#ARTIST:Fern\n#LANGUAGE:German"),
        ];
        for (i, (dir, head)) in charts.iter().enumerate() {
            let d = root.join(dir);
            fs::create_dir_all(&d).unwrap();
            let notes = if *dir == "long" {
                ": 0 4 0 la\n: 900 4 0 la\n"
            } else {
                ": 0 4 0 la\n"
            };
            fs::write(
                d.join("song.txt"),
                format!(
                    "{head}\n#MP3:a.ogg\n#BPM:100\n#YEAR:{}\n{notes}E\n",
                    2000 + i
                ),
            )
            .unwrap();
            fs::write(d.join("a.ogg"), b"OggS").unwrap();
        }
        let d = root.join("duet");
        fs::create_dir_all(&d).unwrap();
        fs::write(
            d.join("song.txt"),
            "#TITLE:Glow\n#ARTIST:Fern\n#LANGUAGE:English\n#MP3:a.ogg\n#BPM:100\n#P1:A\n#P2:B\nP1\n: 0 4 0 la\nP2\n: 8 4 0 la\nE\n",
        )
        .unwrap();
        fs::write(d.join("a.ogg"), b"OggS").unwrap();
        let mut roots = vec![root];
        let demo =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testdata/generated/demo-library");
        if demo.is_dir() {
            roots.push(demo);
        } else {
            eprintln!("demo library not generated: compared on the small library only");
        }
        let lib = Library::open(&tmp.path().join("i.sqlite"), &roots).unwrap();
        lib.scan_blocking().unwrap();

        let queries: Vec<SongListQuery> = [
            ("", None, None),
            ("", Some(SortKey::Title), None),
            ("glow", None, None),
            ("", Some(SortKey::Year), Some(5)),
            ("", Some(SortKey::Added), Some(500)),
        ]
        .into_iter()
        .map(|(q, sort, limit)| SongListQuery {
            q: (!q.is_empty()).then(|| q.to_string()),
            sort,
            limit,
            ..Default::default()
        })
        .collect();
        lib.with_conn(|conn| -> QResult<()> {
            let mut compared = 0;
            let mut tagged = 0;
            for q in &queries {
                let mut offset = 0;
                loop {
                    let page = list_songs(
                        conn,
                        &SongListQuery {
                            offset: Some(offset),
                            ..q.clone()
                        },
                    )?;
                    for new in &page.items {
                        let f = song_file(conn, &new.id)?;
                        let mut old = f.summary;
                        per_row::fill_values(conn, f.rowid, &mut old)?;
                        per_row::fill_tags(conn, f.rowid, &mut old)?;
                        let old = serde_json::to_string(&old).unwrap();
                        assert_eq!(serde_json::to_string(new).unwrap(), old);
                        assert_eq!(
                            serde_json::to_string(&song_summary(conn, &new.id)?).unwrap(),
                            old
                        );
                        compared += 1;
                        tagged += usize::from(new.tags.iter().any(|t| {
                            matches!(
                                t.kind,
                                crate::api::types::TagKind::Language
                                    | crate::api::types::TagKind::Length
                            )
                        }));
                    }
                    offset += page.limit;
                    if u64::from(offset) >= page.total {
                        break;
                    }
                }
            }
            assert!(
                compared > 0 && tagged >= 2,
                "{compared} compared, {tagged} told apart"
            );
            Ok(())
        })
        .unwrap();
    }

    /// The list by year: songs without a year last in both directions, ties by
    /// artist and title, read from the year indexes (no sort of every song).
    #[test]
    fn year_sort_uses_index_and_puts_no_year_last() {
        use std::fs;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        let songs = [
            ("a", "Ada", Some(1999)),
            ("b", "Bo", None),
            ("c", "Cy", Some(2005)),
            ("d", "Ab", Some(1999)),
            ("e", "Ax", None),
            ("f", "Fe", Some(1980)),
        ];
        for (dir, artist, year) in songs {
            let d = root.join(dir);
            fs::create_dir_all(&d).unwrap();
            let year = year.map(|y| format!("#YEAR:{y}\n")).unwrap_or_default();
            fs::write(
                d.join("song.txt"),
                format!("#TITLE:T\n#ARTIST:{artist}\n{year}#MP3:a.ogg\n#BPM:100\n: 0 4 0 la\nE\n"),
            )
            .unwrap();
            fs::write(d.join("a.ogg"), b"OggS").unwrap();
        }
        let lib = Library::open(&tmp.path().join("i.sqlite"), &[root]).unwrap();
        lib.scan_blocking().unwrap();
        lib.with_conn(|conn| -> QResult<()> {
            for (order, want) in [
                (SortOrder::Asc, ["Fe", "Ab", "Ada", "Cy", "Ax", "Bo"]),
                (SortOrder::Desc, ["Cy", "Ab", "Ada", "Fe", "Ax", "Bo"]),
            ] {
                let mut got = Vec::new();
                for offset in [0, 4] {
                    let page = list_songs(
                        conn,
                        &SongListQuery {
                            sort: Some(SortKey::Year),
                            order,
                            limit: Some(4),
                            offset: Some(offset),
                            ..Default::default()
                        },
                    )?;
                    got.extend(page.items.into_iter().map(|s| s.artist));
                }
                assert_eq!(got, want, "{order:?}");
                let dir = if order == SortOrder::Asc { "ASC" } else { "DESC" };
                let plan: Vec<String> = conn
                    .prepare(&format!(
                        "EXPLAIN QUERY PLAN SELECT {SUMMARY_COLS} FROM songs s WHERE s.is_primary = 1
                         ORDER BY s.year IS NULL, s.year {dir}, s.artist_key, s.title_key, s.rowid LIMIT 4"
                    ))?
                    .query_map([], |r| r.get::<_, String>(3))?
                    .collect::<Result<_, _>>()?;
                let plan = plan.join("; ");
                assert!(plan.contains("songs_year_") && !plan.contains("TEMP B-TREE"), "{plan}");
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn fts_query_quotes_terms() {
        assert_eq!(
            fts_query("ac/dc  back"),
            Some("\"ac/dc\"* AND \"back\"*".into())
        );
        assert_eq!(
            fts_query("say \"hi\""),
            Some("\"say\"* AND \"\"\"hi\"\"\"*".into())
        );
        assert_eq!(fts_query(" - ! "), None);
    }

    #[test]
    fn safe_join_rejects_escapes() {
        let root = Path::new("/lib");
        assert_eq!(
            safe_join(root, "a/b.mp3"),
            Some(PathBuf::from("/lib/a/b.mp3"))
        );
        for bad in ["../x", "a/../../x", "/etc/passwd", "a//b", "./a", ""] {
            assert_eq!(safe_join(root, bad), None, "{bad}");
        }
    }

    #[test]
    fn content_types() {
        assert_eq!(content_type(MediaKind::Audio, "a/x.OGG"), "audio/ogg");
        assert_eq!(content_type(MediaKind::Video, "x.mp4"), "video/mp4");
        assert_eq!(content_type(MediaKind::Audio, "x.m4a"), "audio/mp4");
        assert_eq!(content_type(MediaKind::Cover, "x.JPG"), "image/jpeg");
        assert_eq!(content_type(MediaKind::Audio, "x.aac"), "audio/aac");
    }
}
