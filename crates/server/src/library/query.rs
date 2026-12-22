//! Read queries over the index, returning API types.

use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension, Row, params, params_from_iter, types::Value};
use ultragecko_core::song::{self, TextEncoding};

use super::{
    Library, MediaKind,
    convert::{chart, diagnostic_json, encoding_str, headers_json},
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
    (SELECT ma.loudness_peak_db FROM media ma WHERE ma.song_rowid = s.rowid AND ma.kind = 'audio')";
/// Number of columns in [`SUMMARY_COLS`]; columns a query adds after them start here.
const SUMMARY_N: usize = 22;

/// Reads [`SUMMARY_COLS`] (without the multi-valued fields).
fn summary_from_row(r: &Row) -> rusqlite::Result<(i64, SongSummary)> {
    Ok((
        r.get(0)?,
        SongSummary {
            id: r.get(1)?,
            title: r.get(2)?,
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
            variant: None,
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
        },
    ))
}

/// A short token that changes with the cover's `"size:mtime_ns"` stamp.
fn cover_version(stamp: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(&Sha256::digest(stamp.as_bytes())[..4])
}

/// What tells namesakes (songs with the same artist and title) apart.
#[derive(Clone, Debug, Default, PartialEq)]
struct VariantFacts {
    editions: Vec<String>,
    origins: Vec<String>,
    duet: bool,
    length_ms: Option<f64>,
}

/// The `variant` label of a song among its namesakes (see
/// [`SongSummary::variant`]); `None` if nothing can be said.
fn variant_label(me: &VariantFacts, others: &[VariantFacts]) -> Option<String> {
    let mut parts = Vec::new();
    if !me.editions.is_empty() && others.iter().any(|o| o.editions != me.editions) {
        parts.push(me.editions.join(", "));
    } else if me.duet && others.iter().any(|o| !o.duet) {
        parts.push("Duet".to_string());
    } else if let Some(ms) = me.length_ms.filter(|ms| ms.is_finite() && *ms >= 0.0) {
        let secs = (ms / 1000.0).round() as u64;
        parts.push(format!("{}:{:02}", secs / 60, secs % 60));
    }
    if !me.origins.is_empty() && others.iter().any(|o| o.origins != me.origins) {
        let n = me.origins.len();
        let list = if n == 1 {
            me.origins[0].clone()
        } else {
            format!("{} & {}", me.origins[..n - 1].join(", "), me.origins[n - 1])
        };
        parts.push(format!("From {list}"));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Sets `s.variant` when another listed (primary) song has the same artist
/// and title. One lookup on the `songs_artist` index per song; the namesakes'
/// values are read only when there are any.
fn fill_variant(conn: &Connection, rowid: i64, s: &mut SongSummary) -> rusqlite::Result<()> {
    let others: Vec<(i64, bool, Option<f64>)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT o.rowid, o.is_duet, o.notes_end_ms FROM songs s
             JOIN songs o ON o.is_primary = 1 AND o.artist_key = s.artist_key AND o.title_key = s.title_key
             WHERE s.rowid = ?1 AND o.rowid != ?1 AND o.song_id != s.song_id",
        )?;
        stmt.query_map([rowid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?
    };
    if others.is_empty() {
        return Ok(());
    }
    let mut values = conn.prepare_cached(
        "SELECT field, value FROM song_values WHERE song_rowid = ? AND field IN ('edition', 'origin') ORDER BY field, pos",
    )?;
    let mut facts = Vec::with_capacity(others.len());
    for (other, duet, length_ms) in others {
        let mut f = VariantFacts {
            duet,
            length_ms,
            ..Default::default()
        };
        let mut rows = values.query([other])?;
        while let Some(r) = rows.next()? {
            let field: String = r.get(0)?;
            let value: String = r.get(1)?;
            if field == "edition" {
                f.editions.push(value);
            } else {
                f.origins.push(value);
            }
        }
        facts.push(f);
    }
    let me = VariantFacts {
        editions: s.editions.clone(),
        origins: s.origins.clone(),
        duet: s.duet,
        length_ms: s.notes_end_ms,
    };
    s.variant = variant_label(&me, &facts);
    Ok(())
}

fn fill_values(conn: &Connection, rowid: i64, s: &mut SongSummary) -> rusqlite::Result<()> {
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
            _ => {}
        }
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
    let mut conds = vec!["s.is_primary".to_string()];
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
    let rows: Vec<(i64, SongSummary)> = stmt
        .query_map(params_from_iter(args.iter()), summary_from_row)?
        .collect::<Result<_, _>>()?;
    let mut items = Vec::with_capacity(rows.len());
    for (rowid, mut s) in rows {
        fill_values(conn, rowid, &mut s)?;
        fill_variant(conn, rowid, &mut s)?;
        items.push(s);
    }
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
            let (rowid, summary) = summary_from_row(r)?;
            Ok(SongFile {
                rowid,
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
    let mut summary = f.summary;
    fill_values(conn, f.rowid, &mut summary)?;
    fill_variant(conn, f.rowid, &mut summary)?;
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
    let mut summary = f.summary;
    fill_values(conn, f.rowid, &mut summary)?;
    fill_variant(conn, f.rowid, &mut summary)?;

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

/// `GET /problems`.
pub fn problems(conn: &Connection, q: &ProblemQuery) -> QResult<ProblemsResponse> {
    let (limit, offset) = page_bounds(q.limit, q.offset);
    let mut conds = vec![match q.filter.as_deref().unwrap_or("all") {
        "all" => "(s.error_count > 0 OR s.warning_count > 0 OR s.missing_count > 0 OR s.needs_conversion OR NOT s.is_primary)",
        "errors" => "s.error_count > 0",
        "warnings" => "s.warning_count > 0",
        "missing_media" => "s.missing_count > 0",
        "duplicates" => "NOT s.is_primary",
        "unplayable" => "NOT s.playable",
        "needs_conversion" => "s.needs_conversion",
        other => return Err(QueryError::BadRequest(format!("unknown filter {other:?}"))),
    }
    .to_string()];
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
    let sql = format!(
        "SELECT {SUMMARY_COLS}, s.is_primary FROM songs s WHERE {where_}
         ORDER BY s.playable, s.error_count DESC, s.library_id, s.rel_path LIMIT ? OFFSET ?"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows: Vec<(i64, SongSummary, bool)> = stmt
        .query_map(params_from_iter(args.iter()), |r| {
            let (rowid, s) = summary_from_row(r)?;
            Ok((rowid, s, r.get(SUMMARY_N)?))
        })?
        .collect::<Result<_, _>>()?;
    let mut items = Vec::with_capacity(rows.len());
    for (rowid, s, primary) in rows {
        items.push(ProblemEntry {
            diagnostics: problem_diagnostics(conn, rowid)?,
            missing_media: missing_media(conn, rowid)?,
            id: s.id,
            title: s.title,
            artist: s.artist,
            library_id: s.library_id,
            path: s.path,
            playable: s.playable,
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

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(
        editions: &[&str],
        origins: &[&str],
        duet: bool,
        length_ms: Option<f64>,
    ) -> VariantFacts {
        VariantFacts {
            editions: editions.iter().map(|s| s.to_string()).collect(),
            origins: origins.iter().map(|s| s.to_string()).collect(),
            duet,
            length_ms,
        }
    }

    #[test]
    fn variant_labels_tell_namesakes_apart() {
        let solo = facts(&[], &[], false, Some(192_400.0));
        let duet = facts(&[], &[], true, Some(185_000.0));
        assert_eq!(
            variant_label(&solo, std::slice::from_ref(&duet)).as_deref(),
            Some("3:12")
        );
        assert_eq!(
            variant_label(&duet, std::slice::from_ref(&solo)).as_deref(),
            Some("Duet")
        );
        // Two duets: "Duet" says nothing, the length does.
        let duet2 = facts(&[], &[], true, Some(61_000.0));
        assert_eq!(
            variant_label(&duet, std::slice::from_ref(&duet2)).as_deref(),
            Some("3:05")
        );
        // An edition wins when the namesakes' editions differ, not when they are the same.
        let live = facts(&["Live", "Unplugged"], &[], true, Some(1000.0));
        assert_eq!(
            variant_label(&live, std::slice::from_ref(&solo)).as_deref(),
            Some("Live, Unplugged")
        );
        let live2 = facts(&["Live", "Unplugged"], &[], false, Some(1000.0));
        assert_eq!(
            variant_label(&live, std::slice::from_ref(&live2)).as_deref(),
            Some("Duet")
        );
        // Origins only when they differ.
        let juno = facts(&[], &["Juno"], false, Some(65_000.0));
        let felix = facts(&[], &["Felix", "Juno", "Mo"], false, Some(70_000.0));
        assert_eq!(
            variant_label(&juno, std::slice::from_ref(&felix)).as_deref(),
            Some("1:05 · From Juno")
        );
        assert_eq!(
            variant_label(&felix, std::slice::from_ref(&juno)).as_deref(),
            Some("1:10 · From Felix, Juno & Mo")
        );
        let juno2 = facts(&[], &["Juno"], false, None);
        assert_eq!(
            variant_label(&juno, std::slice::from_ref(&juno2)).as_deref(),
            Some("1:05")
        );
        assert_eq!(variant_label(&juno2, std::slice::from_ref(&juno)), None);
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
