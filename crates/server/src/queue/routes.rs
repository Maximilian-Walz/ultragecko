//! HTTP routes of the queue: the host router (`/api/v1/queue`, loopback
//! listener) and the guest router (`/guest/v1`, the HTTPS LAN listener).
//!
//! The guest router is everything a phone on the LAN can reach besides the
//! phone page itself and the mic WebSocket: a read-only, reduced view of the
//! library (search, one song, its cover image) and the queue restricted to the
//! guest's own entries. No `.txt`, audio, video, settings, scan control or
//! problem listings. Any device on the network can call it, so every input is
//! validated and adds are capped and rate limited.

use std::{convert::Infallible, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{ConnectInfo, Path, Query, State, rejection::QueryRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post, put},
};
use futures_util::Stream;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::sync::watch;

use super::{
    Lane, Parts, QResult, Queue, QueueConfig, QueueError, QueueSong, QueueView, Seat, Viewer,
    flags::Complaint,
    lineup::LineupPlayer,
    requests::{Wish, same_song},
    valid_device_id,
};
use crate::{
    api::{
        self,
        types::{
            ErrorBody, ErrorInfo, OriginsResponse, Page, SongListQuery, SongSummary, SongTag,
            SortKey, SortOrder,
        },
    },
    library::{Library, query},
    library_host::LibraryHost,
};

/// Header carrying the phone's device id on guest requests.
pub const DEVICE_HEADER: &str = "x-device-id";
/// Largest accepted request body.
const MAX_BODY: usize = 4 * 1024;
/// The game UI's list of players is longer.
const MAX_PLAYERS_BODY: usize = 64 * 1024;
/// Guest search: longest query text and largest page.
const MAX_QUERY_CHARS: usize = 100;
const MAX_GUEST_LIMIT: u32 = 60;
const MAX_GUEST_OFFSET: u32 = 1_000_000;

/// Guest library requests (search, covers) running at once; more wait.
/// Each holds a blocking thread and possibly a fresh SQLite connection.
const MAX_GUEST_LIBRARY_REQUESTS: usize = 4;

/// How often a quiet event stream says that it is still there (phones
/// reconnect after missing a few, `web/mic/src/guest/api.ts`).
const KEEP_ALIVE: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct Ctx {
    queue: Arc<Queue>,
    host: Arc<LibraryHost>,
    library_slots: Arc<tokio::sync::Semaphore>,
}

impl Ctx {
    /// The active library (it can be switched while the server runs).
    fn library(&self) -> Option<Arc<Library>> {
        self.host.current()
    }
}

fn error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(ErrorBody {
            error: ErrorInfo {
                code: code.into(),
                message: message.into(),
            },
        }),
    )
        .into_response()
}

fn queue_error(e: QueueError) -> Response {
    let mut res = error(e.status, e.code, e.message);
    if let Some(s) = e.retry_after {
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(s));
    }
    res
}

fn reply<T: Serialize>(r: QResult<T>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => queue_error(e),
    }
}

fn no_library() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "no_library",
        "no song library configured",
    )
}

/// Parses a JSON body: `Content-Type: application/json` is required (so a
/// plain HTML form on another site cannot post here), size is bounded.
fn parse_body<T: DeserializeOwned>(headers: &HeaderMap, body: &Bytes) -> Result<T, Response> {
    parse_body_up_to(MAX_BODY, headers, body)
}

fn parse_body_up_to<T: DeserializeOwned>(
    max: usize,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<T, Response> {
    let json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"));
    if !json {
        return Err(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "bad_request",
            "Content-Type must be application/json",
        ));
    }
    if body.len() > max {
        return Err(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "bad_request",
            "request body too large",
        ));
    }
    serde_json::from_slice(body).map_err(|e| {
        error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("invalid body: {e}"),
        )
    })
}

/// Looks a song up for adding/starting: it must exist and be playable.
async fn playable_song(lib: &Option<Arc<Library>>, id: String) -> Result<QueueSong, Response> {
    let Some(lib) = lib.clone() else {
        return Err(no_library());
    };
    if !crate::library::text::is_song_id(&id) {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "invalid song id",
        ));
    }
    let s = api::run(lib, move |c| query::song_summary(c, &id)).await?;
    if !s.playable {
        return Err(error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "not_playable",
            "this song cannot be played",
        ));
    }
    Ok(QueueSong::from(&s))
}

/// Live views: one `queue` event now and after every change (coalesced),
/// `alive` events in between ([`KEEP_ALIVE`]).
fn events(
    queue: Arc<Queue>,
    viewer: Viewer,
    guard: Option<super::StreamGuard>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = queue.subscribe();
    let stream = futures_util::stream::unfold(
        (queue, rx, viewer, guard, true),
        |(queue, mut rx, viewer, guard, first): (
            Arc<Queue>,
            watch::Receiver<u64>,
            Viewer,
            Option<super::StreamGuard>,
            bool,
        )| async move {
            if first {
                rx.borrow_and_update();
            } else {
                let closed = async {
                    match &guard {
                        Some(g) => g.closed.notified().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    changed = rx.changed() => if changed.is_err() { return None },
                    () = closed => return None,
                }
            }
            let view: QueueView = queue.view(&viewer);
            let ev = Event::default()
                .event("queue")
                .json_data(&view)
                .expect("serializable");
            Some((Ok(ev), (queue, rx, viewer, guard, false)))
        },
    );
    // An event, not a comment: pages only see events, and a phone that slept
    // must notice that its stream is dead.
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(KEEP_ALIVE)
            .event(Event::default().event("alive").data("")),
    )
}

// ---------------------------------------------------------------- host

/// Router for `/api/v1/queue` (loopback listener only).
pub fn host_router(queue: Arc<Queue>, host: Arc<LibraryHost>) -> Router {
    Router::new()
        .route("/", get(host_view).post(host_add).delete(host_clear))
        .route("/events", get(host_events))
        .route("/config", put(host_config))
        .route("/playing", post(host_start).delete(host_stop))
        .route("/playing/lanes", put(host_lanes))
        .route(
            "/playing/parts",
            put(host_parts).post(host_part).delete(host_parts_done),
        )
        .route("/seats", put(host_seats))
        .route("/lineup", put(host_lineup_open).delete(host_lineup_close))
        .route("/lineup/players", put(host_lineup_players))
        .route("/lineup/singers", post(host_lineup_join))
        .route("/requests/check", post(host_requests_check))
        .route("/requests/{id}", axum::routing::delete(host_request_done))
        .route("/flags", post(host_flag))
        .route("/flags/{id}", axum::routing::delete(host_flag_done))
        .route("/flags/{id}/file", get(host_flag_file))
        .route("/{id}", axum::routing::delete(host_remove))
        .route("/{id}/move", post(host_move))
        .with_state(Ctx {
            queue,
            host,
            library_slots: Arc::new(tokio::sync::Semaphore::new(MAX_GUEST_LIBRARY_REQUESTS)),
        })
}

async fn host_view(State(c): State<Ctx>) -> Response {
    Json(c.queue.view(&Viewer::Host)).into_response()
}

async fn host_events(State(c): State<Ctx>) -> Response {
    events(c.queue, Viewer::Host, None).into_response()
}

#[derive(Deserialize)]
struct AddBody {
    song_id: String,
    #[serde(default)]
    name: Option<String>,
}

async fn host_add(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: AddBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let song = match playable_song(&c.library(), b.song_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match c.queue.add(&Viewer::Host, song, b.name.as_deref(), None) {
        Ok(e) => (StatusCode::CREATED, Json(e)).into_response(),
        Err(e) => queue_error(e),
    }
}

/// Drops the requests whose song the library has by now.
async fn host_requests_check(State(c): State<Ctx>) -> Response {
    let Some(lib) = c.library() else {
        return no_library();
    };
    let open = c.queue.open_requests();
    let found = api::run(lib, move |conn| {
        let mut found = Vec::new();
        for (id, title, artist) in open {
            if in_library(conn, &title, &artist)? {
                found.push(id);
            }
        }
        Ok(found)
    });
    match found.await {
        // One the host ticked off meanwhile is fine, too.
        Ok(ids) => _ = c.queue.remove_requests(&ids),
        Err(r) => return r,
    }
    Json(c.queue.view(&Viewer::Host)).into_response()
}

fn in_library(
    conn: &rusqlite::Connection,
    title: &str,
    artist: &str,
) -> Result<bool, query::QueryError> {
    let q = SongListQuery {
        q: Some(title.to_string()),
        limit: Some(200),
        ..SongListQuery::default()
    };
    let same = |t: &str, a: &str| same_song((title, artist), t, a);
    Ok(query::list_songs(conn, &q)?.items.iter().any(|s| {
        same(&s.title, &s.artist)
            || same(&s.display_title, &s.artist)
            || same(&s.display_title, &s.display_artist)
    }))
}

#[derive(Deserialize)]
struct FlagBody {
    song_id: String,
    /// Guests only.
    #[serde(default)]
    name: Option<String>,
    #[serde(flatten)]
    what: Complaint,
}

async fn host_flag(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: FlagBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let song = match playable_song(&c.library(), b.song_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    reply(
        c.queue
            .flag(&Viewer::Host, song, None, b.what)
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

async fn host_flag_done(State(c): State<Ctx>, Path(id): Path<u64>) -> Response {
    reply(
        c.queue
            .remove_flag(id)
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

/// Where the file of a flagged song is on this computer now.
async fn host_flag_file(State(c): State<Ctx>, Path(id): Path<u64>) -> Response {
    let Some(song) = c.queue.flagged_song(id) else {
        return queue_error(QueueError::not_found());
    };
    let Some(lib) = c.library() else {
        return no_library();
    };
    let found = api::run(lib, move |conn| {
        Ok(query::song_path(
            conn,
            &song.id,
            &song.title,
            &song.artist,
            song.duet,
        )?)
    });
    match found.await {
        Ok(Some(p)) => Json(serde_json::json!({ "path": p.display().to_string() })).into_response(),
        Ok(None) => error(
            StatusCode::NOT_FOUND,
            "not_found",
            "this song is not in the library any more",
        ),
        Err(r) => r,
    }
}

async fn host_request_done(State(c): State<Ctx>, Path(id): Path<u64>) -> Response {
    reply(
        c.queue
            .remove_requests(&[id])
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

async fn host_clear(State(c): State<Ctx>) -> Response {
    reply(c.queue.clear().map(|()| c.queue.view(&Viewer::Host)))
}

async fn host_remove(State(c): State<Ctx>, Path(id): Path<u64>) -> Response {
    reply(
        c.queue
            .remove(&Viewer::Host, id)
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

#[derive(Deserialize)]
struct MoveTo {
    to: usize,
}

async fn host_move(
    State(c): State<Ctx>,
    Path(id): Path<u64>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let b: MoveTo = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        c.queue
            .move_to(id, b.to)
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

async fn host_config(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let cfg: QueueConfig = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(c.queue.set_config(cfg))
}

#[derive(Deserialize)]
struct StartBody {
    song_id: String,
    #[serde(default)]
    entry_id: Option<u64>,
}

async fn host_start(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: StartBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    // Unplayable songs cannot be started by the game anyway; any song in the
    // library is accepted here.
    let Some(lib) = c.library() else {
        return no_library();
    };
    let id = b.song_id.clone();
    let song = match api::run(lib, move |conn| query::song_summary(conn, &id)).await {
        Ok(s) => QueueSong::from(&s),
        Err(r) => return r,
    };
    reply(c.queue.start(song, b.entry_id))
}

#[derive(Deserialize)]
struct StopQuery {
    #[serde(default)]
    requeue: bool,
}

async fn host_stop(State(c): State<Ctx>, Query(q): Query<StopQuery>) -> Response {
    let requeue = q.requeue;
    reply(c.queue.stop(requeue).map(|()| c.queue.view(&Viewer::Host)))
}

#[derive(Deserialize)]
struct LanesBody {
    lanes: Vec<Lane>,
}

async fn host_lanes(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: LanesBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    match c.queue.set_lanes(b.lanes) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => queue_error(e),
    }
}

/// The game asks who sings which part of the duet.
async fn host_parts(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let parts: Parts = match parse_body_up_to(MAX_PLAYERS_BODY, &headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    host_view_after(&c, c.queue.set_parts(Some(parts)))
}

async fn host_parts_done(State(c): State<Ctx>) -> Response {
    host_view_after(&c, c.queue.set_parts(None))
}

/// `mic_key` is the host's only: a guest changes their own phone's part.
#[derive(Deserialize)]
struct PartBody {
    part: u8,
    #[serde(default)]
    mic_key: Option<String>,
}

async fn host_part(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: PartBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    host_view_after(
        &c,
        c.queue
            .set_part(&Viewer::Host, b.mic_key.as_deref(), b.part),
    )
}

fn host_view_after(c: &Ctx, done: QResult<()>) -> Response {
    reply(done.map(|()| c.queue.view(&Viewer::Host)))
}

#[derive(Deserialize)]
struct SeatsBody {
    seats: Vec<Seat>,
    #[serde(default)]
    inactive: Vec<String>,
}

async fn host_seats(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: SeatsBody = match parse_body_up_to(MAX_PLAYERS_BODY, &headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    match c.queue.set_seats(b.seats, b.inactive) {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => queue_error(e),
    }
}

#[derive(Deserialize)]
struct LineupBody {
    song_id: String,
    #[serde(default)]
    entry_id: Option<u64>,
    players: Vec<LineupPlayer>,
}

async fn host_lineup_open(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: LineupBody = match parse_body_up_to(MAX_PLAYERS_BODY, &headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let lib = c.library();
    let song = match playable_song(&lib, b.song_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let voices = match (&lib, song.duet) {
        (Some(lib), true) => voice_names(Arc::clone(lib), song.id.clone()).await,
        _ => Vec::new(),
    };
    reply(
        c.queue
            .open_lineup(song, b.entry_id, b.players, voices)
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

/// What a duet's voices are called, in order ("Voice 2" where the file has no
/// name). Without them (an unreadable file) phones offer no choice.
async fn voice_names(lib: Arc<Library>, id: String) -> Vec<String> {
    let detail = api::run(lib, move |conn| query::song_detail(conn, &id)).await;
    let Ok(d) = detail else { return Vec::new() };
    let names = d.chart.voices.iter().enumerate();
    names
        .map(|(i, v)| match v.name.as_deref().map(str::trim) {
            Some(n) if !n.is_empty() => n.chars().take(40).collect(),
            _ => format!("Voice {}", i + 1),
        })
        .collect()
}

async fn host_lineup_close(State(c): State<Ctx>) -> Response {
    reply(c.queue.close_lineup().map(|()| c.queue.view(&Viewer::Host)))
}

#[derive(Deserialize)]
struct LineupPlayersBody {
    players: Vec<LineupPlayer>,
}

async fn host_lineup_players(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: LineupPlayersBody = match parse_body_up_to(MAX_PLAYERS_BODY, &headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        c.queue
            .set_lineup_players(b.players)
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

/// `mic_key` is the host's only: a guest joins with their own phone.
#[derive(Deserialize)]
struct JoinBody {
    lineup_id: u64,
    join: bool,
    #[serde(default)]
    mic_key: Option<String>,
    /// The duet voice to sing (0-based).
    #[serde(default)]
    part: Option<u8>,
}

async fn host_lineup_join(State(c): State<Ctx>, headers: HeaderMap, body: Bytes) -> Response {
    let b: JoinBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        c.queue
            .set_joined(
                &Viewer::Host,
                b.lineup_id,
                b.mic_key.as_deref(),
                b.join,
                b.part,
            )
            .map(|()| c.queue.view(&Viewer::Host)),
    )
}

// ---------------------------------------------------------------- guest

/// A song as phones see it: no paths, files or diagnostics.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GuestSong {
    pub id: String,
    pub title: String,
    /// See [`SongSummary::display_title`].
    pub display_title: String,
    /// See [`SongSummary::display_artist`].
    pub display_artist: String,
    pub artist: String,
    pub year: Option<i32>,
    pub languages: Vec<String>,
    pub genres: Vec<String>,
    pub editions: Vec<String>,
    /// Whose library the song came from (`#ULTRAGECKO-ORIGIN`); empty if unknown.
    pub origins: Vec<String>,
    /// `#TAGS` values (see [`SongSummary::keywords`]).
    pub keywords: Vec<String>,
    pub duet: bool,
    pub playable: bool,
    pub needs_conversion: bool,
    pub has_cover: bool,
    /// See [`SongSummary::cover_version`].
    pub cover_version: Option<String>,
    pub has_video: bool,
    /// End of the last note (ms), roughly the song's length.
    pub length_ms: Option<f64>,
    /// See [`SongSummary::tags`].
    pub tags: Vec<SongTag>,
}

impl From<SongSummary> for GuestSong {
    fn from(s: SongSummary) -> Self {
        Self {
            id: s.id,
            title: s.title,
            display_title: s.display_title,
            display_artist: s.display_artist,
            keywords: s.keywords,
            artist: s.artist,
            year: s.year,
            languages: s.languages,
            genres: s.genres,
            editions: s.editions,
            origins: s.origins,
            duet: s.duet,
            playable: s.playable,
            needs_conversion: s.needs_conversion,
            has_cover: s.has_cover,
            cover_version: s.cover_version,
            has_video: s.has_video,
            length_ms: s.notes_end_ms,
            tags: s.tags,
        }
    }
}

/// Router for `/guest/v1` (HTTPS LAN listener). The client address must be
/// available as `ConnectInfo<SocketAddr>` (it keys the rate limits).
pub fn guest_router(queue: Arc<Queue>, host: Arc<LibraryHost>) -> Router {
    Router::new()
        .route("/songs", get(guest_songs))
        .route("/origins", get(guest_origins))
        .route("/keywords", get(guest_keywords))
        .route("/songs/{id}", get(guest_song))
        .route("/songs/{id}/cover", get(guest_cover))
        .route("/queue", get(guest_view).post(guest_add))
        .route("/queue/events", get(guest_events))
        .route("/queue/{id}", axum::routing::delete(guest_remove))
        .route("/queue/{id}/move", post(guest_move))
        .route("/queue/{id}/vote", post(guest_vote))
        .route("/requests", post(guest_request))
        .route("/flags", post(guest_flag))
        .route("/lineup", post(guest_lineup_join))
        .route("/playing/part", post(guest_part))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found", "no such endpoint") })
        // Bodies are tiny JSON objects; refuse bigger ones before buffering.
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY))
        .with_state(Ctx {
            queue,
            host,
            library_slots: Arc::new(tokio::sync::Semaphore::new(MAX_GUEST_LIBRARY_REQUESTS)),
        })
}

/// The viewer from the `X-Device-Id` header; a malformed id is an error.
fn guest_viewer(headers: &HeaderMap) -> Result<Viewer, Response> {
    match headers.get(DEVICE_HEADER) {
        None => Ok(Viewer::Anonymous),
        Some(v) => match v.to_str() {
            Ok(d) if valid_device_id(d) => Ok(Viewer::Guest(d.to_string())),
            _ => Err(error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "invalid device id",
            )),
        },
    }
}

fn require_guest(headers: &HeaderMap) -> Result<Viewer, Response> {
    match guest_viewer(headers)? {
        v @ Viewer::Guest(_) => Ok(v),
        _ => Err(error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "missing X-Device-Id header",
        )),
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct GuestSongQuery {
    q: Option<String>,
    sort: Option<SortKey>,
    order: Option<SortOrder>,
    limit: Option<u32>,
    offset: Option<u32>,
    duet: Option<bool>,
    origin: Option<String>,
    keyword: Option<String>,
}

async fn guest_songs(
    State(c): State<Ctx>,
    q: Result<Query<GuestSongQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Some(lib) = c.library() else {
        return no_library();
    };
    let Ok(Query(q)) = q else {
        return error(StatusCode::BAD_REQUEST, "bad_request", "invalid query");
    };
    if q.q
        .as_ref()
        .is_some_and(|s| s.chars().count() > MAX_QUERY_CHARS)
    {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "search text too long",
        );
    }
    if q.origin
        .as_ref()
        .is_some_and(|s| s.chars().count() > MAX_QUERY_CHARS)
    {
        return error(StatusCode::BAD_REQUEST, "bad_request", "origin too long");
    }
    if q.keyword
        .as_ref()
        .is_some_and(|s| s.chars().count() > MAX_QUERY_CHARS)
    {
        return error(StatusCode::BAD_REQUEST, "bad_request", "keyword too long");
    }
    if q.offset.is_some_and(|o| o > MAX_GUEST_OFFSET) {
        return error(StatusCode::BAD_REQUEST, "bad_request", "offset too large");
    }
    let lq = SongListQuery {
        q: q.q,
        sort: q.sort,
        order: q.order.unwrap_or_default(),
        limit: Some(q.limit.unwrap_or(30).clamp(1, MAX_GUEST_LIMIT)),
        offset: q.offset,
        duet: q.duet,
        origin: q.origin.filter(|o| !o.trim().is_empty()),
        keyword: q.keyword.filter(|o| !o.trim().is_empty()),
        ..SongListQuery::default()
    };
    let _slot = c.library_slots.acquire().await;
    match api::run(lib, move |conn| query::list_songs(conn, &lq)).await {
        Ok(p) => Json(Page {
            total: p.total,
            offset: p.offset,
            limit: p.limit,
            items: p.items.into_iter().map(GuestSong::from).collect::<Vec<_>>(),
        })
        .into_response(),
        Err(r) => r,
    }
}

async fn guest_origins(State(c): State<Ctx>) -> Response {
    let Some(lib) = c.library() else {
        return no_library();
    };
    let _slot = c.library_slots.acquire().await;
    match api::run(lib, query::origins).await {
        Ok(items) => Json(OriginsResponse { items }).into_response(),
        Err(r) => r,
    }
}

async fn guest_keywords(State(c): State<Ctx>) -> Response {
    let Some(lib) = c.library() else {
        return no_library();
    };
    let _slot = c.library_slots.acquire().await;
    match api::run(lib, query::keywords).await {
        Ok(items) => Json(OriginsResponse { items }).into_response(),
        Err(r) => r,
    }
}

async fn guest_song(State(c): State<Ctx>, Path(id): Path<String>) -> Response {
    let Some(lib) = c.library() else {
        return no_library();
    };
    let _slot = c.library_slots.acquire().await;
    match api::run(lib, move |conn| query::song_summary(conn, &id)).await {
        Ok(s) => Json(GuestSong::from(s)).into_response(),
        Err(r) => r,
    }
}

async fn guest_cover(
    State(c): State<Ctx>,
    Path(id): Path<String>,
    q: Result<Query<api::FileQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let Some(lib) = c.library() else {
        return no_library();
    };
    // The kind is fixed: only cover images (or their thumbnails) are served to phones.
    let width = q.ok().and_then(|Query(q)| q.w);
    let mut res = {
        let _slot = c.library_slots.acquire().await;
        api::serve_cover(lib, id, width, &headers).await
    };
    if res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED {
        // Covers rarely change; let phones scroll back without revalidating.
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=3600"),
        );
    }
    res
}

async fn guest_view(State(c): State<Ctx>, headers: HeaderMap) -> Response {
    match guest_viewer(&headers) {
        Ok(v) => Json(c.queue.view(&v)).into_response(),
        Err(r) => r,
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct EventsQuery {
    device: Option<String>,
}

/// `EventSource` cannot send headers, so the device id comes as `?device=`.
async fn guest_events(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Query(q): Query<EventsQuery>,
) -> Response {
    let viewer = match q.device {
        None => Viewer::Anonymous,
        Some(d) if valid_device_id(&d) => Viewer::Guest(d),
        Some(_) => return error(StatusCode::BAD_REQUEST, "bad_request", "invalid device id"),
    };
    let device = match &viewer {
        Viewer::Guest(d) => Some(d.clone()),
        _ => None,
    };
    let guard = c.queue.stream_guard(remote.ip(), device);
    events(c.queue, viewer, Some(guard)).into_response()
}

async fn guest_add(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let b: AddBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    if b.name.as_deref().and_then(super::clean_name).is_none() {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "a name of 1 to 24 characters is required",
        );
    }
    let song = match playable_song(&c.library(), b.song_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match c
        .queue
        .add(&viewer, song, b.name.as_deref(), Some(remote.ip()))
    {
        Ok(e) => (StatusCode::CREATED, Json(e)).into_response(),
        Err(e) => queue_error(e),
    }
}

async fn guest_remove(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    reply(c.queue.remove(&viewer, id).map(|()| c.queue.view(&viewer)))
}

/// Join or leave the next song with this phone.
async fn guest_lineup_join(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    let b: JoinBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        c.queue
            .set_joined(&viewer, b.lineup_id, None, b.join, b.part)
            .map(|()| c.queue.view(&viewer)),
    )
}

async fn guest_part(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    let b: PartBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        c.queue
            .set_part(&viewer, None, b.part)
            .map(|()| c.queue.view(&viewer)),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Direction {
    Up,
    Down,
}

#[derive(Deserialize)]
struct MoveOwn {
    direction: Direction,
}

async fn guest_move(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<u64>,
    body: Bytes,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    let b: MoveOwn = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    reply(
        c.queue
            .move_own(&viewer, id, matches!(b.direction, Direction::Up))
            .map(|()| c.queue.view(&viewer)),
    )
}

/// Moves somebody else's song up one place for one of the guest's votes.
async fn guest_vote(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<u64>,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    reply(c.queue.vote(&viewer, id).map(|()| c.queue.view(&viewer)))
}

#[derive(Deserialize)]
struct RequestBody {
    title: String,
    #[serde(default)]
    artist: String,
    /// Which version, or anything else the host should know.
    #[serde(default)]
    note: String,
    #[serde(default)]
    name: Option<String>,
}

/// Says that something is wrong with a song.
async fn guest_flag(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    let b: FlagBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let song = {
        let _slot = c.library_slots.acquire().await;
        match playable_song(&c.library(), b.song_id).await {
            Ok(s) => s,
            Err(r) => return r,
        }
    };
    reply(
        c.queue
            .flag(&viewer, song, b.name.as_deref(), b.what)
            .map(|()| c.queue.view(&viewer)),
    )
}

/// Asks for a song the library does not have, or (with a note) for another
/// version of one.
async fn guest_request(
    State(c): State<Ctx>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let viewer = match require_guest(&headers) {
        Ok(v) => v,
        Err(r) => return r,
    };
    if let Err(e) = c.queue.take_edit_token(remote.ip()) {
        return queue_error(e);
    }
    let b: RequestBody = match parse_body(&headers, &body) {
        Ok(b) => b,
        Err(r) => return r,
    };
    if b.title.chars().count() > MAX_QUERY_CHARS {
        return error(StatusCode::BAD_REQUEST, "bad_request", "title too long");
    }
    if b.note.trim().is_empty()
        && let Some(lib) = c.library()
    {
        let (title, artist) = (b.title.clone(), b.artist.clone());
        let _slot = c.library_slots.acquire().await;
        match api::run(lib, move |conn| in_library(conn, &title, &artist)).await {
            Ok(false) => {}
            Ok(true) => {
                return error(
                    StatusCode::CONFLICT,
                    "in_library",
                    "the game already has this song; for another version, say which in the note",
                );
            }
            Err(r) => return r,
        }
    }
    reply(
        c.queue
            .request(
                &viewer,
                Wish {
                    title: &b.title,
                    artist: &b.artist,
                    note: &b.note,
                },
                b.name.as_deref(),
            )
            .map(|()| c.queue.view(&viewer)),
    )
}
