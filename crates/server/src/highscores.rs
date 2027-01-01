//! `/api/v1/highscores`: per-song highscores, stored in
//! `<data-dir>/highscores.sqlite`.
//!
//! Unlike the library index (a cache that is rebuilt on schema changes), this
//! database holds user data and is never dropped; schema changes must migrate.
//!
//! A song's id is derived from its text, so editing a chart (fixing a note, a
//! GAP) gives it a new id. Every entry therefore also stores artist and title,
//! and lookups match the id **or** the folded artist + title, so scores survive
//! chart edits. Entries carry the id they were sung on (`same_chart` in
//! responses tells whether it is the requested one).
//!
//! - `GET /api/v1/highscores?song_id=…&artist=…&title=…&limit=10`: best first.
//!   At least `song_id` or both `artist` and `title` are required.
//! - `POST /api/v1/highscores` with `{song_id, artist, title, entries: [...]}`
//!   stores one entry per player and returns each entry's id and rank.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{Query, State, rejection::JsonRejection, rejection::QueryRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::{
    api::types::{ErrorBody, ErrorInfo},
    library::text::fold,
};

const SCHEMA_VERSION: i64 = 1;
const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS highscores (
    id          INTEGER PRIMARY KEY,
    song_id     TEXT NOT NULL,
    artist      TEXT NOT NULL,
    title       TEXT NOT NULL,
    artist_key  TEXT NOT NULL,
    title_key   TEXT NOT NULL,
    player      TEXT NOT NULL,
    score       INTEGER NOT NULL,
    notes       INTEGER NOT NULL,
    golden      INTEGER NOT NULL,
    line_bonus  INTEGER NOT NULL,
    difficulty  TEXT NOT NULL,
    voice       INTEGER,
    played_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS highscores_song ON highscores(song_id, score DESC);
CREATE INDEX IF NOT EXISTS highscores_name ON highscores(artist_key, title_key, score DESC);
"#;

/// Longest accepted player name (characters).
const MAX_NAME: usize = 40;
/// Most entries per POST (players per round).
const MAX_ENTRIES: usize = 9;

/// One stored score.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Highscore {
    pub id: i64,
    /// Song id the score was sung on.
    pub song_id: String,
    pub artist: String,
    pub title: String,
    pub player: String,
    /// Total, 0..=10000.
    pub score: u32,
    pub notes: u32,
    pub golden: u32,
    pub line_bonus: u32,
    /// `easy`, `medium` or `hard`.
    pub difficulty: String,
    /// Sung with "Precise difficulty": the limit in cents that counted instead.
    pub cents: Option<u16>,
    /// Duet voice (1-based), `null` for solo songs.
    pub voice: Option<u8>,
    /// Unix seconds.
    pub played_at: i64,
    /// True when `song_id` equals the requested id (false: an earlier version
    /// of the chart, matched by artist and title).
    pub same_chart: bool,
}

/// `GET` query.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct HighscoreQuery {
    pub song_id: Option<String>,
    pub artist: Option<String>,
    pub title: Option<String>,
    /// 1..=100, default 10.
    pub limit: Option<u32>,
}

/// `GET` response.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HighscoreList {
    pub items: Vec<Highscore>,
}

/// One player's result in a `POST`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NewEntry {
    pub player: String,
    pub score: u32,
    #[serde(default)]
    pub notes: u32,
    #[serde(default)]
    pub golden: u32,
    #[serde(default)]
    pub line_bonus: u32,
    pub difficulty: String,
    #[serde(default)]
    pub cents: Option<u16>,
    #[serde(default)]
    pub voice: Option<u8>,
}

/// `POST` body.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NewScores {
    pub song_id: String,
    pub artist: String,
    pub title: String,
    pub entries: Vec<NewEntry>,
}

/// Rank of a stored entry among all scores of its song (1 = best; ties share a rank).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Stored {
    pub id: i64,
    pub rank: u32,
}

/// `POST` response, in the order of `entries`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredList {
    pub items: Vec<Stored>,
}

/// The highscore database. Opened lazily, so a run that never saves a score
/// creates no file.
pub struct Store {
    path: PathBuf,
    conn: Mutex<Option<Connection>>,
}

impl Store {
    pub fn new(data_dir: &Path) -> Arc<Self> {
        Arc::new(Self {
            path: data_dir.join("highscores.sqlite"),
            conn: Mutex::new(None),
        })
    }

    fn with<T>(&self, f: impl FnOnce(&mut Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        let mut guard = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = Some(open(&self.path)?);
        }
        f(guard.as_mut().expect("opened above"))
    }

    /// Best scores of a song (by id or folded artist + title), best first.
    pub fn list(&self, q: &HighscoreQuery) -> anyhow::Result<Vec<Highscore>> {
        let limit = q.limit.unwrap_or(10).clamp(1, 100);
        let id = q.song_id.clone().unwrap_or_default();
        let (ak, tk) = keys(q.artist.as_deref(), q.title.as_deref());
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        self.with(|c| {
            let mut stmt = c.prepare_cached(
                "SELECT id, song_id, artist, title, player, score, notes, golden, line_bonus, difficulty,
                        voice, played_at, cents
                 FROM highscores WHERE song_id = ?1 OR (artist_key = ?2 AND title_key = ?3)
                 ORDER BY score DESC, played_at ASC, id ASC LIMIT ?4",
            )?;
            let rows = stmt.query_map(params![id, ak, tk, limit], |r| {
                let song_id: String = r.get(1)?;
                Ok(Highscore {
                    id: r.get(0)?,
                    same_chart: song_id == id,
                    song_id,
                    artist: r.get(2)?,
                    title: r.get(3)?,
                    player: r.get(4)?,
                    score: r.get(5)?,
                    notes: r.get(6)?,
                    golden: r.get(7)?,
                    line_bonus: r.get(8)?,
                    difficulty: r.get(9)?,
                    voice: r.get(10)?,
                    played_at: r.get(11)?,
                    cents: r.get(12)?,
                })
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
    }

    /// Stores a round's scores; returns their ids and ranks.
    pub fn add(&self, s: &NewScores) -> anyhow::Result<Vec<Stored>> {
        let (ak, tk) = keys(Some(&s.artist), Some(&s.title));
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        self.with(|c| {
            let tx = c.transaction()?;
            let mut ids = Vec::new();
            for e in &s.entries {
                let player: String = e.player.trim().chars().take(MAX_NAME).collect();
                tx.execute(
                    "INSERT INTO highscores (song_id, artist, title, artist_key, title_key, player, score, notes,
                     golden, line_bonus, difficulty, voice, played_at, cents)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![
                        s.song_id,
                        s.artist,
                        s.title,
                        ak,
                        tk,
                        if player.is_empty() { "Player".to_string() } else { player },
                        e.score,
                        e.notes,
                        e.golden,
                        e.line_bonus,
                        e.difficulty,
                        e.voice,
                        now,
                        e.cents
                    ],
                )?;
                ids.push((tx.last_insert_rowid(), e.score));
            }
            let mut out = Vec::new();
            for (id, score) in ids {
                let better: i64 = tx.query_row(
                    "SELECT count(*) FROM highscores
                     WHERE (song_id = ?1 OR (artist_key = ?2 AND title_key = ?3)) AND score > ?4",
                    params![s.song_id, ak, tk, score],
                    |r| r.get(0),
                )?;
                out.push(Stored {
                    id,
                    rank: better as u32 + 1,
                });
            }
            tx.commit()?;
            Ok(out)
        })
    }
}

fn keys(artist: Option<&str>, title: Option<&str>) -> (String, String) {
    // An absent artist or title must never match stored entries with empty values.
    match (artist, title) {
        (Some(a), Some(t)) if !t.trim().is_empty() => (fold(a.trim()), fold(t.trim())),
        _ => ("\u{0}".into(), "\u{0}".into()),
    }
}

fn open(path: &Path) -> anyhow::Result<Connection> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    let conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version > SCHEMA_VERSION {
        anyhow::bail!(
            "{} was written by a newer ultragecko (schema {version})",
            path.display()
        );
    }
    conn.execute_batch(SCHEMA)?;
    // Added later. Not a new schema version: earlier releases name their columns, so they
    // can go on using the same file.
    let has_cents = conn
        .prepare("SELECT 1 FROM pragma_table_info('highscores') WHERE name = 'cents'")?
        .exists([])?;
    if !has_cents {
        conn.execute_batch("ALTER TABLE highscores ADD COLUMN cents INTEGER")?;
    }
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(conn)
}

/// Router for `/api/v1/highscores`; nest it at that path.
pub fn router(data_dir: &Path) -> Router {
    Router::new()
        .route("/", get(list).post(add))
        .with_state(Store::new(data_dir))
}

fn error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let body = ErrorBody {
        error: ErrorInfo {
            code: code.into(),
            message: message.into(),
        },
    };
    (status, Json(body)).into_response()
}

async fn list(
    State(store): State<Arc<Store>>,
    q: Result<Query<HighscoreQuery>, QueryRejection>,
) -> Response {
    let Query(q) = match q {
        Ok(q) => q,
        Err(e) => return error(StatusCode::BAD_REQUEST, "bad_request", e.body_text()),
    };
    let has_name = q.artist.is_some() && q.title.as_deref().is_some_and(|t| !t.trim().is_empty());
    if q.song_id.as_deref().is_none_or(str::is_empty) && !has_name {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "give song_id or artist and title",
        );
    }
    match tokio::task::spawn_blocking(move || store.list(&q)).await {
        Ok(Ok(items)) => Json(HighscoreList { items }).into_response(),
        Ok(Err(e)) => internal(e),
        Err(e) => internal(e.into()),
    }
}

async fn add(
    State(store): State<Arc<Store>>,
    body: Result<Json<NewScores>, JsonRejection>,
) -> Response {
    let Json(body) = match body {
        Ok(b) => b,
        Err(e) => return error(StatusCode::BAD_REQUEST, "bad_request", e.body_text()),
    };
    if body.song_id.is_empty() || body.entries.is_empty() || body.entries.len() > MAX_ENTRIES {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("need a song_id and 1..={MAX_ENTRIES} entries"),
        );
    }
    if let Some(e) = body.entries.iter().find(|e| {
        e.score > 10_000
            || !matches!(e.difficulty.as_str(), "easy" | "medium" | "hard")
            || e.cents.is_some_and(|c| !(25..=250).contains(&c))
    }) {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!(
                "invalid entry for {:?}: score 0..=10000, difficulty easy|medium|hard, cents 25..=250 or null",
                e.player
            ),
        );
    }
    match tokio::task::spawn_blocking(move || store.add(&body)).await {
        Ok(Ok(items)) => (StatusCode::CREATED, Json(StoredList { items })).into_response(),
        Ok(Err(e)) => internal(e),
        Err(e) => internal(e.into()),
    }
}

fn internal(e: anyhow::Error) -> Response {
    tracing::error!("highscores: {e:#}");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "internal error",
    )
}
