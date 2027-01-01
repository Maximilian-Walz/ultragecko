//! The party song queue: guests add songs from their phones, the game UI plays
//! them in order. See `docs/queue-api.md`.
//!
//! - [`Queue`] holds the state (entries, the song playing now, settings),
//!   persists it to `<data-dir>/queue.json` after every change (so a server
//!   restart mid-party keeps it) and notifies subscribers through a `watch`
//!   channel, which coalesces bursts of changes.
//! - Guests are identified by the random device id their phone page keeps in
//!   local storage (the same id the microphone page sends in `hello`). It is
//!   never sent to other guests: every guest gets its own view of the queue
//!   with `mine` flags instead.
//! - [`routes`] has the two routers: the host one (loopback listener, under
//!   `/api/v1/queue`) may do anything; the guest one (LAN listener, under
//!   `/guest/v1`) is limited to read-only library access and the guest's own
//!   entries, with per-guest caps and rate limits.
//! - [`lineup`] is who joined to sing the next song.
//! - [`requests`] are the songs guests miss in the library.
//! - [`flags`] are the songs somebody says something is wrong with.

pub mod flags;
pub mod lineup;
pub mod requests;
pub mod routes;

use std::{
    collections::HashMap,
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, watch};

use crate::{
    api::types::{SongSummary, SongTag},
    gecko::{self, Gecko},
    library::tags,
};
use flags::{Complaint, Flag, FlagView};
use lineup::{Lineup, LineupPlayer, LineupView};
use requests::{Request, RequestView};

/// Default number of songs one guest may have waiting in the queue.
pub const DEFAULT_MAX_PER_GUEST: u32 = 3;
/// Upper bound for the per-guest cap the host can configure.
pub const MAX_PER_GUEST_LIMIT: u32 = 20;
/// [`QueueConfig::max_per_guest`] that shares [`AUTO_SLOTS`] waiting songs
/// between the phones at the party.
pub const AUTO_MAX_PER_GUEST: u32 = 0;
/// Songs waiting in all, about, with [`AUTO_MAX_PER_GUEST`]...
pub const AUTO_SLOTS: usize = 12;
/// ...but each phone has at least one and at most this many.
pub const AUTO_MOST: usize = 5;
/// A phone counts as being at the party this long after it was last seen.
const PHONE_GONE: Duration = Duration::from_secs(600);
/// Entries in the queue at most (all guests and the host together).
pub const MAX_ENTRIES: usize = 100;
/// Longest guest name, in characters.
pub const NAME_MAX_CHARS: usize = 24;
/// Live event streams per client address (a phone needs one). A new stream
/// beyond this closes the address's oldest one (a phone that slept or
/// reloaded leaves stale connections behind until TCP notices).
pub const MAX_STREAMS_PER_IP: usize = 4;
/// Player lanes the host may report.
pub const MAX_LANES: usize = lineup::PLACES;
/// Seats (player number + microphone) the host may report.
pub const MAX_SEATS: usize = lineup::PLACES;
/// Switched-off phones the host may report.
pub const MAX_INACTIVE: usize = 256;
/// Voices of a duet the host may report, and the longest name of one.
pub const MAX_VOICES: usize = 9;
pub const VOICE_MAX_CHARS: usize = 80;
/// Longest mic key the host may report (lanes and seats).
pub const MIC_KEY_MAX_LEN: usize = 96;

/// Settings of the queue. The game UI owns them (its settings screen) and
/// pushes them here, where the server enforces them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct QueueConfig {
    /// Guests may add songs. When off, the phone page still browses songs.
    pub enabled: bool,
    /// The game UI starts the next queued song after the results screen
    /// (with a countdown). Stored here only so the phones can show it.
    pub auto_advance: bool,
    /// Songs one guest may have waiting (1..=[`MAX_PER_GUEST_LIMIT`], or
    /// [`AUTO_MAX_PER_GUEST`]). Everyone has as many votes.
    pub max_per_guest: u32,
}

impl Default for QueueConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_advance: true,
            max_per_guest: DEFAULT_MAX_PER_GUEST,
        }
    }
}

/// The song fields the queue keeps (copied when added, so an entry still
/// shows after a rescan changed the library).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueSong {
    pub id: String,
    pub title: String,
    /// See [`SongSummary::display_title`]. Filled from `title` for entries
    /// saved before it existed.
    #[serde(default)]
    pub display_title: String,
    pub artist: String,
    /// See [`SongSummary::display_artist`]; filled like `display_title`.
    #[serde(default)]
    pub display_artist: String,
    pub year: Option<i32>,
    pub duet: bool,
    pub has_cover: bool,
    /// See [`SongSummary::cover_version`] (as of adding the song).
    #[serde(default)]
    pub cover_version: Option<String>,
    /// See [`SongSummary::tags`] (as of adding the song). Entries saved
    /// before tags existed get the duet and title-marker tags on load.
    #[serde(default)]
    pub tags: Vec<SongTag>,
}

impl QueueSong {
    /// Fills `display_title` and `tags` of an entry saved by an older
    /// version (which had a `variant` label instead; it is dropped).
    fn upgrade(&mut self) {
        if !self.display_title.is_empty() {
            return;
        }
        let clean = tags::clean_title(&self.title);
        let facts = tags::TagFacts {
            duet: self.duet,
            versions: tags::version_tags(None, &clean),
            ..Default::default()
        };
        self.display_artist = tags::display_artist(&self.artist, &clean).0;
        self.display_title = clean.display;
        if self.tags.is_empty() {
            self.tags = tags::song_tags(&facts, &[]);
        }
    }
}

impl From<&SongSummary> for QueueSong {
    fn from(s: &SongSummary) -> Self {
        Self {
            id: s.id.clone(),
            title: s.title.clone(),
            display_title: s.display_title.clone(),
            artist: s.artist.clone(),
            display_artist: s.display_artist.clone(),
            year: s.year,
            duet: s.duet,
            has_cover: s.has_cover,
            cover_version: s.cover_version.clone(),
            tags: s.tags.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Entry {
    id: u64,
    song: QueueSong,
    added_by: String,
    /// Device id of the guest who added it; `None`: the host.
    owner: Option<String>,
    added_at: i64,
    /// Device ids of the guests who voted it up.
    #[serde(default)]
    votes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Playing {
    /// The queue entry this came from; `None` when started directly.
    entry_id: Option<u64>,
    song: QueueSong,
    added_by: Option<String>,
    owner: Option<String>,
    started_at: i64,
    /// As in [`Entry`]: given back once the song is over.
    #[serde(default)]
    votes: Vec<String>,
    /// Live, not persisted.
    #[serde(skip)]
    lanes: Vec<Lane>,
    /// The game is asking who sings which part of this duet.
    #[serde(skip)]
    parts: Option<Parts>,
}

/// Who sings which part of a duet, while the game asks for it (after the
/// line-up closed, before the song starts). Live, not persisted.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Parts {
    /// The voices' names, in order.
    pub voices: Vec<String>,
    pub singers: Vec<PartOf>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PartOf {
    pub mic_key: String,
    /// 0-based voice.
    pub part: u8,
}

/// [`Parts`] as the viewer may see them.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PartsView {
    pub voices: Vec<String>,
    /// The part of the viewing guest's phone, if it sings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mine: Option<u8>,
    /// For the game UI only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub singers: Option<Vec<PartOf>>,
}

/// A player lane of the song playing now, as reported by the game UI.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Lane {
    /// 1-based player number (the place); missing: the lane's position.
    #[serde(default)]
    pub player: Option<u8>,
    pub name: String,
    pub color: Option<String>,
    pub score: Option<u32>,
    /// The singer's gecko.
    #[serde(default, deserialize_with = "gecko::lenient")]
    pub gecko: Option<Gecko>,
    /// The game's mic key (`phone:<device id>` for phones).
    #[serde(default)]
    pub mic_key: Option<String>,
}

/// A player of the game and the microphone they sing with, as reported by the
/// game UI from its settings (whether or not a song is playing).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seat {
    /// 1-based player number.
    pub player: u8,
    /// The game's mic key (`phone:<device id>` for phones).
    pub mic_key: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct State {
    next_id: u64,
    config: QueueConfig,
    entries: Vec<Entry>,
    playing: Option<Playing>,
    requests: Vec<Request>,
    flags: Vec<Flag>,
    /// Live, not persisted.
    #[serde(skip)]
    seats: Vec<Seat>,
    /// Phones (mic keys) that are switched off; `None` until the game UI said.
    /// Live, not persisted.
    #[serde(skip)]
    inactive: Option<Vec<String>>,
    /// Who sings the next song; live, not persisted.
    #[serde(skip)]
    lineup: Option<Lineup>,
}

/// Who is looking at or changing the queue.
#[derive(Clone, Debug)]
pub enum Viewer {
    /// The game UI on this machine: sees and may change everything.
    Host,
    /// A phone, by device id.
    Guest(String),
    /// A phone that sent no device id: read-only.
    Anonymous,
}

impl Viewer {
    fn device(&self) -> Option<&str> {
        match self {
            Viewer::Guest(d) => Some(d),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------- views

/// The queue as one client sees it (`GET …/queue`, and every live event).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct QueueView {
    /// Increases with every change, also across server restarts.
    pub revision: u64,
    pub config: QueueConfig,
    pub now_playing: Option<PlayingView>,
    /// Players can join this song now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineup: Option<LineupView>,
    /// Waiting songs, next first.
    pub entries: Vec<EntryView>,
    /// Songs guests miss in the library, most wanted first.
    #[serde(default)]
    pub requests: Vec<RequestView>,
    /// Songs somebody says something is wrong with, newest first; only for
    /// the game.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flags: Option<Vec<FlagView>>,
    /// For guests: their own numbers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub you: Option<GuestInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EntryView {
    pub id: u64,
    pub song: QueueSong,
    pub added_by: String,
    /// Added from the game UI.
    pub by_host: bool,
    pub added_at: i64,
    /// Added by the guest viewing it.
    pub mine: bool,
    /// Guests who voted it up.
    #[serde(default)]
    pub votes: usize,
    /// The guest viewing it is one of them.
    #[serde(default)]
    pub voted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlayingView {
    pub entry_id: Option<u64>,
    pub song: QueueSong,
    pub added_by: Option<String>,
    /// Came from a queue entry the game UI added (not a guest's).
    pub by_host: bool,
    pub started_at: i64,
    /// Added by the guest viewing it.
    pub mine: bool,
    pub lanes: Vec<LaneView>,
    /// Only while the game asks who sings which part.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parts: Option<PartsView>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LaneView {
    /// 1-based player number.
    pub player: usize,
    pub name: String,
    pub color: Option<String>,
    pub score: Option<u32>,
    pub gecko: Option<Gecko>,
    /// This lane is sung with the viewing guest's phone.
    pub mine: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GuestInfo {
    /// Songs this guest has waiting.
    pub queued: usize,
    /// The per-guest cap now. Also the number of votes everyone has.
    pub max: u32,
    /// Votes this guest can still give. One comes back when its song was sung
    /// (or left the queue).
    #[serde(default)]
    pub votes_left: usize,
    /// The player whose microphone is this guest's phone (lowest number if
    /// several), whether or not a song is playing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub player: Option<u8>,
    /// Their phone's microphone is on in the game; absent until the game has
    /// said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

// ---------------------------------------------------------------- errors

/// A refused queue operation; maps to an API error body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueueError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    /// For `rate_limited`: seconds until the next attempt can succeed.
    pub retry_after: Option<u64>,
}

impl QueueError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            retry_after: None,
        }
    }
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", message)
    }
    fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", "no such queue entry")
    }
}

pub type QResult<T> = Result<T, QueueError>;

// ---------------------------------------------------------------- limits

/// Abuse limits for guests.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Adds a client address may make in a burst.
    pub add_burst: u32,
    /// One more add is allowed after this long.
    pub add_refill: Duration,
    /// Removes and moves a client address may make in a burst, and the
    /// time after which one more is allowed. Each one writes the queue file
    /// and is pushed to every phone, so a loop of them is throttled.
    pub edit_burst: u32,
    pub edit_refill: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            add_burst: 5,
            add_refill: Duration::from_secs(10),
            edit_burst: 20,
            edit_refill: Duration::from_millis(500),
        }
    }
}

struct Bucket {
    tokens: f64,
    at: Instant,
}

/// Takes one token of `ip`'s bucket in `map`, or says how long to wait.
fn take_from(
    map: &Mutex<HashMap<IpAddr, Bucket>>,
    ip: IpAddr,
    burst: u32,
    refill: Duration,
    doing: &str,
) -> QResult<()> {
    let mut buckets = map.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let burst = f64::from(burst);
    let refill = refill.as_secs_f64().max(1e-3);
    // Forget idle clients so the map cannot grow without bound.
    if buckets.len() > 1024 {
        buckets.retain(|_, b| now.duration_since(b.at).as_secs_f64() < refill * burst);
    }
    let b = buckets.entry(ip).or_insert(Bucket {
        tokens: burst,
        at: now,
    });
    b.tokens = (b.tokens + now.duration_since(b.at).as_secs_f64() / refill).min(burst);
    b.at = now;
    if b.tokens >= 1.0 {
        b.tokens -= 1.0;
        Ok(())
    } else {
        let wait = ((1.0 - b.tokens) * refill).ceil() as u64;
        Err(QueueError {
            retry_after: Some(wait.max(1)),
            ..QueueError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                format!("{doing} too fast; try again in {} s", wait.max(1)),
            )
        })
    }
}

// ---------------------------------------------------------------- input validation

/// A device id as the phone page makes it: 8–64 characters of `[A-Za-z0-9_-]`.
pub fn valid_device_id(s: &str) -> bool {
    (8..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Trims a guest name, drops control and formatting characters, collapses
/// whitespace; `None` if nothing is left or it is too long.
pub fn clean_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control() && !is_format_char(*c))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let n = cleaned.chars().count();
    (1..=NAME_MAX_CHARS).contains(&n).then_some(cleaned)
}

/// Invisible formatting characters (bidi overrides, zero-width) that could
/// make a name look like someone else's.
pub fn is_format_char(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}')
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

// ---------------------------------------------------------------- the queue

pub struct Queue {
    path: PathBuf,
    state: Mutex<State>,
    revision: watch::Sender<u64>,
    limits: Limits,
    buckets: Mutex<HashMap<IpAddr, Bucket>>,
    edit_buckets: Mutex<HashMap<IpAddr, Bucket>>,
    /// Open live streams per address, oldest first.
    streams: Mutex<HashMap<IpAddr, Vec<OpenStream>>>,
    next_stream: std::sync::atomic::AtomicU64,
    /// The phones at the party, by device id.
    phones: Mutex<HashMap<String, Phone>>,
}

/// A phone whose page was open.
struct Phone {
    streams: usize,
    seen: Instant,
}

/// A live stream: its id and the signal that closes it.
type OpenStream = (u64, Arc<Notify>);

/// Holds one of a client address's live streams; released on drop.
pub struct StreamGuard {
    queue: Arc<Queue>,
    ip: IpAddr,
    id: u64,
    device: Option<String>,
    /// Notified when a newer stream from the same address replaced this one.
    pub closed: Arc<Notify>,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        let mut s = self.queue.streams.lock().unwrap();
        if let Some(list) = s.get_mut(&self.ip) {
            list.retain(|(id, _)| *id != self.id);
            if list.is_empty() {
                s.remove(&self.ip);
            }
        }
        drop(s);
        if let Some(d) = &self.device
            && let Some(p) = self.queue.phones.lock().unwrap().get_mut(d)
        {
            p.streams = p.streams.saturating_sub(1);
            p.seen = Instant::now();
        }
    }
}

/// Whose microphone a viewer speaks for: the host names it, a guest only
/// ever means their own phone.
fn mic_key_of(viewer: &Viewer, mic_key: Option<&str>) -> QResult<String> {
    match (viewer, mic_key) {
        (Viewer::Host, Some(k)) => Ok(k.to_string()),
        (Viewer::Host, None) => Err(QueueError::bad_request("missing mic_key")),
        (Viewer::Guest(d), _) => Ok(format!("phone:{d}")),
        (Viewer::Anonymous, _) => Err(QueueError::bad_request("missing device id")),
    }
}

impl Queue {
    /// Loads `<data_dir>/queue.json` if present (an unreadable file is set
    /// aside as `queue.json.bad` and the queue starts empty).
    pub fn open(data_dir: &Path, limits: Limits) -> Arc<Self> {
        let path = data_dir.join("queue.json");
        let state = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<State>(&bytes) {
                Ok(mut s) => {
                    s.config = sanitize_config(s.config);
                    for e in &mut s.entries {
                        e.song.upgrade();
                    }
                    if let Some(p) = &mut s.playing {
                        p.song.upgrade();
                    }
                    let max_id = s
                        .entries
                        .iter()
                        .map(|e| e.id)
                        .chain(s.playing.as_ref().and_then(|p| p.entry_id))
                        .max()
                        .unwrap_or(0);
                    s.next_id = s.next_id.max(max_id + 1);
                    s
                }
                Err(e) => {
                    tracing::warn!(path = %path.display(), "queue file unreadable, starting empty: {e}");
                    let _ = std::fs::rename(&path, path.with_extension("json.bad"));
                    State::default()
                }
            },
            Err(_) => State::default(),
        };
        let state = State {
            next_id: state.next_id.max(1),
            ..state
        };
        Arc::new(Self {
            path,
            state: Mutex::new(state),
            // Seeded from the clock so revisions keep increasing across server
            // restarts (clients ignore views older than the newest they have).
            revision: watch::channel(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(1, |d| d.as_millis() as u64),
            )
            .0,
            limits,
            buckets: Mutex::default(),
            edit_buckets: Mutex::default(),
            streams: Mutex::default(),
            next_stream: Default::default(),
            phones: Mutex::default(),
        })
    }

    /// Notified with the new revision after every change.
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.revision.subscribe()
    }

    /// Registers a live stream for `ip`, closing the address's oldest stream
    /// if it already has [`MAX_STREAMS_PER_IP`].
    pub fn stream_guard(self: &Arc<Self>, ip: IpAddr, device: Option<String>) -> StreamGuard {
        let id = self
            .next_stream
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let closed = Arc::new(Notify::new());
        let mut s = self.streams.lock().unwrap();
        let list = s.entry(ip).or_default();
        while list.len() >= MAX_STREAMS_PER_IP {
            let (_, old) = list.remove(0);
            // Stores a permit if the stream is not waiting right now.
            old.notify_one();
        }
        list.push((id, Arc::clone(&closed)));
        drop(s);
        if let Some(d) = &device {
            self.phone_arrived(d);
        }
        StreamGuard {
            queue: Arc::clone(self),
            ip,
            id,
            device,
            closed,
        }
    }

    /// A phone opened its page: with more phones everyone may get fewer places.
    fn phone_arrived(&self, device: &str) {
        let cfg = self.config();
        let before = self.slots(&cfg);
        {
            let mut phones = self.phones.lock().unwrap();
            phones.retain(|_, p| p.streams > 0 || p.seen.elapsed() < PHONE_GONE);
            let p = phones.entry(device.to_string()).or_insert(Phone {
                streams: 0,
                seen: Instant::now(),
            });
            p.streams += 1;
        }
        if self.slots(&cfg) != before {
            self.revision.send_modify(|r| *r += 1);
        }
    }

    /// Songs one guest may have waiting now, and the votes everyone has.
    fn slots(&self, cfg: &QueueConfig) -> u32 {
        if cfg.max_per_guest != AUTO_MAX_PER_GUEST {
            return cfg.max_per_guest;
        }
        let phones = self
            .phones
            .lock()
            .unwrap()
            .values()
            .filter(|p| p.streams > 0 || p.seen.elapsed() < PHONE_GONE)
            .count();
        auto_slots(phones)
    }

    pub fn config(&self) -> QueueConfig {
        self.state.lock().unwrap().config.clone()
    }

    /// Applies a change, persists it and notifies subscribers.
    fn mutate<T>(&self, f: impl FnOnce(&mut State) -> QResult<T>) -> QResult<T> {
        let mut st = self.state.lock().unwrap();
        let out = f(&mut st)?;
        self.persist(&st);
        drop(st);
        self.revision.send_modify(|r| *r += 1);
        Ok(out)
    }

    /// Writes the state atomically (temporary file + rename). Called with the
    /// state lock held, so writes never reorder. The file is small (at most
    /// [`MAX_ENTRIES`] entries).
    fn persist(&self, st: &State) {
        let bytes = serde_json::to_vec_pretty(st).expect("serializable");
        if let Err(e) = crate::fsutil::write_atomic(&self.path, &bytes) {
            tracing::error!(path = %self.path.display(), "saving the queue: {e}");
        }
    }

    pub fn view(&self, viewer: &Viewer) -> QueueView {
        let st = self.state.lock().unwrap();
        let revision = *self.revision.borrow();
        let device = viewer.device();
        let mine = |owner: &Option<String>| device.is_some() && owner.as_deref() == device;
        let entries = st
            .entries
            .iter()
            .map(|e| EntryView {
                id: e.id,
                song: e.song.clone(),
                added_by: e.added_by.clone(),
                by_host: e.owner.is_none(),
                added_at: e.added_at,
                mine: mine(&e.owner),
                votes: e.votes.len(),
                voted: device.is_some_and(|d| e.votes.iter().any(|v| v == d)),
            })
            .collect();
        let slots = self.slots(&st.config);
        let my_mic = device.map(|d| format!("phone:{d}"));
        let now_playing = st.playing.as_ref().map(|p| PlayingView {
            entry_id: p.entry_id,
            song: p.song.clone(),
            added_by: p.added_by.clone(),
            by_host: p.added_by.is_some() && p.owner.is_none(),
            started_at: p.started_at,
            mine: mine(&p.owner),
            lanes: p
                .lanes
                .iter()
                .enumerate()
                .map(|(i, l)| LaneView {
                    player: l.player.map_or(i + 1, usize::from),
                    name: l.name.clone(),
                    color: l.color.clone(),
                    score: l.score,
                    gecko: l.gecko.clone(),
                    mine: my_mic.is_some() && l.mic_key == my_mic,
                })
                .collect(),
            parts: p.parts.as_ref().map(|t| PartsView {
                voices: t.voices.clone(),
                mine: t
                    .singers
                    .iter()
                    .find(|s| my_mic.as_ref() == Some(&s.mic_key))
                    .map(|s| s.part),
                singers: matches!(viewer, Viewer::Host).then(|| t.singers.clone()),
            }),
        });
        let you = device.map(|d| GuestInfo {
            queued: st
                .entries
                .iter()
                .filter(|e| e.owner.as_deref() == Some(d))
                .count(),
            max: slots,
            votes_left: (slots as usize).saturating_sub(votes_given(&st, d)),
            player: my_mic.as_ref().and_then(|k| {
                st.seats
                    .iter()
                    .filter(|s| &s.mic_key == k)
                    .map(|s| s.player)
                    .min()
            }),
            active: st
                .inactive
                .as_ref()
                .zip(my_mic.as_ref())
                .map(|(off, k)| !off.contains(k)),
        });
        QueueView {
            revision,
            config: st.config.clone(),
            now_playing,
            lineup: st
                .lineup
                .as_ref()
                .map(|l| l.view(my_mic.as_deref(), matches!(viewer, Viewer::Host))),
            entries,
            requests: requests::view(&st.requests, device),
            flags: matches!(viewer, Viewer::Host).then(|| flags::view(&st.flags)),
            you,
        }
    }

    /// Takes one add token for `ip`, or says how long to wait.
    fn take_token(&self, ip: IpAddr) -> QResult<()> {
        take_from(
            &self.buckets,
            ip,
            self.limits.add_burst,
            self.limits.add_refill,
            "adding",
        )
    }

    /// Takes one remove/move token for `ip` (guests), or says how long to wait.
    pub fn take_edit_token(&self, ip: IpAddr) -> QResult<()> {
        take_from(
            &self.edit_buckets,
            ip,
            self.limits.edit_burst,
            self.limits.edit_refill,
            "changing the queue",
        )
    }

    /// Adds a song. Guests need a name, are rate limited by `ip` and capped
    /// per device; nobody can queue a song twice.
    pub fn add(
        &self,
        viewer: &Viewer,
        song: QueueSong,
        name: Option<&str>,
        ip: Option<IpAddr>,
    ) -> QResult<EntryView> {
        let (owner, added_by) = match viewer {
            Viewer::Host => (
                None,
                name.and_then(clean_name).unwrap_or_else(|| "Host".into()),
            ),
            Viewer::Guest(d) => {
                let name = name.and_then(clean_name).ok_or_else(|| {
                    QueueError::bad_request("a name of 1 to 24 characters is required")
                })?;
                (Some(d.clone()), name)
            }
            Viewer::Anonymous => {
                return Err(QueueError::bad_request("missing device id"));
            }
        };
        if owner.is_some() {
            let cfg = self.config();
            if !cfg.enabled {
                return Err(QueueError::new(
                    StatusCode::FORBIDDEN,
                    "queue_disabled",
                    "the host has turned the song queue off",
                ));
            }
            if let Some(ip) = ip {
                self.take_token(ip)?;
            }
        }
        let entry = self.mutate(|st| {
            if st.entries.iter().any(|e| e.song.id == song.id) {
                return Err(QueueError::new(
                    StatusCode::CONFLICT,
                    "already_queued",
                    "this song is already in the queue",
                ));
            }
            if let Some(d) = &owner {
                if st.playing.as_ref().is_some_and(|p| p.song.id == song.id) {
                    return Err(QueueError::new(
                        StatusCode::CONFLICT,
                        "already_queued",
                        "this song is playing right now",
                    ));
                }
                let mine = st
                    .entries
                    .iter()
                    .filter(|e| e.owner.as_deref() == Some(d.as_str()))
                    .count();
                let slots = self.slots(&st.config);
                if mine >= slots as usize {
                    return Err(QueueError::new(
                        StatusCode::CONFLICT,
                        "limit_reached",
                        format!(
                            "you already have {} songs in the queue (the limit is {})",
                            mine, slots
                        ),
                    ));
                }
            }
            if st.entries.len() >= MAX_ENTRIES {
                return Err(QueueError::new(
                    StatusCode::CONFLICT,
                    "queue_full",
                    "the queue is full",
                ));
            }
            let e = Entry {
                id: st.next_id,
                song,
                added_by,
                owner,
                added_at: now_unix(),
                votes: Vec::new(),
            };
            st.next_id += 1;
            st.entries.push(e.clone());
            Ok(e)
        })?;
        Ok(EntryView {
            id: entry.id,
            song: entry.song,
            added_by: entry.added_by,
            by_host: entry.owner.is_none(),
            added_at: entry.added_at,
            mine: entry.owner.is_some(),
            votes: 0,
            voted: false,
        })
    }

    /// Removes an entry; guests only their own.
    pub fn remove(&self, viewer: &Viewer, id: u64) -> QResult<()> {
        self.mutate(|st| {
            let i = st
                .entries
                .iter()
                .position(|e| e.id == id)
                .ok_or_else(QueueError::not_found)?;
            check_owner(viewer, &st.entries[i])?;
            st.entries.remove(i);
            Ok(())
        })
    }

    /// Host: moves an entry to position `to` (0 = next; clamped).
    pub fn move_to(&self, id: u64, to: usize) -> QResult<()> {
        self.mutate(|st| {
            let i = st
                .entries
                .iter()
                .position(|e| e.id == id)
                .ok_or_else(QueueError::not_found)?;
            let e = st.entries.remove(i);
            let to = to.min(st.entries.len());
            st.entries.insert(to, e);
            Ok(())
        })
    }

    /// Guest: swaps one of their entries with their own previous (`up`) or
    /// next one. Guests reorder only among their own songs, so nobody can
    /// jump ahead of other guests. At the end of the range it is a no-op.
    pub fn move_own(&self, viewer: &Viewer, id: u64, up: bool) -> QResult<()> {
        self.mutate(|st| {
            let i = st
                .entries
                .iter()
                .position(|e| e.id == id)
                .ok_or_else(QueueError::not_found)?;
            check_owner(viewer, &st.entries[i])?;
            let owner = st.entries[i].owner.clone();
            let same = |e: &Entry| e.owner == owner;
            let other = if up {
                st.entries[..i].iter().rposition(same)
            } else {
                st.entries[i + 1..].iter().position(same).map(|j| i + 1 + j)
            };
            if let Some(j) = other {
                st.entries.swap(i, j);
            }
            Ok(())
        })
    }

    /// Guest: one vote moves somebody else's song up one place. The next song
    /// stays (players are already joining it). The vote is spent until the
    /// song was sung or left the queue.
    pub fn vote(&self, viewer: &Viewer, id: u64) -> QResult<()> {
        let Some(d) = viewer.device() else {
            return Err(QueueError::bad_request("missing device id"));
        };
        let refuse =
            |code, message: &str| Err(QueueError::new(StatusCode::CONFLICT, code, message));
        self.mutate(|st| {
            if !st.config.enabled {
                return Err(QueueError::new(
                    StatusCode::FORBIDDEN,
                    "queue_disabled",
                    "the host has turned the song queue off",
                ));
            }
            let i = st
                .entries
                .iter()
                .position(|e| e.id == id)
                .ok_or_else(QueueError::not_found)?;
            if st.entries[i].owner.as_deref() == Some(d) {
                return refuse("own_song", "you can't vote for your own song");
            }
            if st.entries[i].votes.iter().any(|v| v == d) {
                return refuse("already_voted", "you already voted for this song");
            }
            if i < 2 {
                return refuse("no_higher", "this song can't move up any further");
            }
            if votes_given(st, d) >= self.slots(&st.config) as usize {
                return refuse(
                    "no_votes_left",
                    "no votes left; you get one back when a song you voted for was sung",
                );
            }
            st.entries[i].votes.push(d.to_string());
            st.entries.swap(i, i - 1);
            Ok(())
        })
    }

    /// Guest: asks for a song the library does not have. The same song asked
    /// for by several guests is one request.
    pub fn request(
        &self,
        viewer: &Viewer,
        wish: requests::Wish,
        name: Option<&str>,
    ) -> QResult<()> {
        let Some(d) = viewer.device() else {
            return Err(QueueError::bad_request("missing device id"));
        };
        let name = name
            .and_then(clean_name)
            .ok_or_else(|| QueueError::bad_request("a name of 1 to 24 characters is required"))?;
        self.mutate(|st| {
            let id = st.next_id;
            requests::add(&mut st.requests, id, d, &name, wish)?;
            st.next_id += 1;
            Ok(())
        })
    }

    /// The requests the library can answer, with what identifies their song
    /// (see [`requests::same_song`]). Not those with a note: it may ask for
    /// another version than the library has.
    pub fn open_requests(&self) -> Vec<(u64, String, String)> {
        let st = self.state.lock().unwrap();
        st.requests
            .iter()
            .filter(|r| r.notes.is_empty())
            .map(|r| (r.id, r.title.clone(), r.artist.clone()))
            .collect()
    }

    /// Removes requests (ticked off in the game, or in the library now).
    pub fn remove_requests(&self, ids: &[u64]) -> QResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        self.mutate(|st| {
            let before = st.requests.len();
            st.requests.retain(|r| !ids.contains(&r.id));
            if st.requests.len() == before {
                return Err(QueueError::not_found());
            }
            Ok(())
        })
    }

    /// Notes that something is wrong with a song. Guests need a name.
    pub fn flag(
        &self,
        viewer: &Viewer,
        song: QueueSong,
        name: Option<&str>,
        what: Complaint,
    ) -> QResult<()> {
        let name = name.and_then(clean_name);
        let by = match viewer {
            Viewer::Host => None,
            Viewer::Anonymous => return Err(QueueError::bad_request("missing device id")),
            Viewer::Guest(d) => Some((
                d.as_str(),
                name.as_deref().ok_or_else(|| {
                    QueueError::bad_request("a name of 1 to 24 characters is required")
                })?,
            )),
        };
        self.mutate(|st| {
            let id = st.next_id;
            flags::add(&mut st.flags, id, song, by, what, now_unix())?;
            st.next_id += 1;
            Ok(())
        })
    }

    /// The song of a flag.
    pub fn flagged_song(&self, id: u64) -> Option<QueueSong> {
        let st = self.state.lock().unwrap();
        st.flags.iter().find(|f| f.id == id).map(|f| f.song.clone())
    }

    /// Ticks a flagged song off, with all its reports.
    pub fn remove_flag(&self, id: u64) -> QResult<()> {
        self.mutate(|st| {
            let before = st.flags.len();
            st.flags.retain(|f| f.id != id);
            if st.flags.len() == before {
                return Err(QueueError::not_found());
            }
            Ok(())
        })
    }

    /// A song is being sung now: the game reported its start and not yet its
    /// end. A start older than an hour counts as over (a game that crashed
    /// mid-song leaves its start behind until it restarts).
    pub fn song_playing(&self) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.playing
            .as_ref()
            .is_some_and(|p| now_unix().saturating_sub(p.started_at) < 3600)
    }

    /// Song ids the queue refers to: its entries and the song playing now.
    pub fn song_ids(&self) -> Vec<String> {
        let st = self.state.lock().unwrap();
        let mut ids: Vec<String> = st
            .entries
            .iter()
            .map(|e| e.song.id.clone())
            .chain(st.playing.as_ref().map(|p| p.song.id.clone()))
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }

    /// Drops entries (and the song playing now) whose song id `keep` rejects,
    /// e.g. after the library was switched. Returns how many were dropped.
    pub fn retain_songs(&self, keep: impl Fn(&str) -> bool) -> usize {
        let mut removed = 0;
        let _ = self.change_live(|st| {
            let gone = st.lineup.as_ref().is_some_and(|l| !keep(&l.song.id));
            if gone {
                st.lineup = None;
            }
            Ok(gone)
        });
        {
            let st = self.state.lock().unwrap();
            let gone = st.entries.iter().filter(|e| !keep(&e.song.id)).count()
                + st.playing
                    .as_ref()
                    .map_or(0, |p| usize::from(!keep(&p.song.id)));
            if gone == 0 {
                return 0;
            }
        }
        let _ = self.mutate(|st| {
            let before = st.entries.len();
            st.entries.retain(|e| keep(&e.song.id));
            removed = before - st.entries.len();
            if st.playing.as_ref().is_some_and(|p| !keep(&p.song.id)) {
                st.playing = None;
                removed += 1;
            }
            Ok(())
        });
        removed
    }

    /// Host: empties the queue (the song playing now stays).
    pub fn clear(&self) -> QResult<()> {
        self.mutate(|st| {
            st.entries.clear();
            Ok(())
        })
    }

    /// The game started a song. With `entry_id`, that entry leaves the queue;
    /// without, the first entry for the same song does (a queued song started
    /// from song select counts as played), else it plays as a direct start.
    pub fn start(&self, song: QueueSong, entry_id: Option<u64>) -> QResult<PlayingView> {
        self.mutate(|st| {
            let i = match entry_id {
                Some(id) => {
                    let i = st
                        .entries
                        .iter()
                        .position(|e| e.id == id)
                        .ok_or_else(QueueError::not_found)?;
                    if st.entries[i].song.id != song.id {
                        return Err(QueueError::bad_request("entry is for a different song"));
                    }
                    Some(i)
                }
                None => st.entries.iter().position(|e| e.song.id == song.id),
            };
            let playing = match i {
                Some(i) => {
                    let e = st.entries.remove(i);
                    Playing {
                        entry_id: Some(e.id),
                        song: e.song,
                        added_by: Some(e.added_by),
                        owner: e.owner,
                        started_at: now_unix(),
                        votes: e.votes,
                        lanes: Vec::new(),
                        parts: None,
                    }
                }
                None => Playing {
                    entry_id: None,
                    song,
                    added_by: None,
                    owner: None,
                    started_at: now_unix(),
                    votes: Vec::new(),
                    lanes: Vec::new(),
                    parts: None,
                },
            };
            st.playing = Some(playing);
            st.lineup = None;
            Ok(())
        })?;
        Ok(self.view(&Viewer::Host).now_playing.expect("just set"))
    }

    /// The song ended (finished, skipped or quit). With `requeue`, a song
    /// that came from the queue goes back to its front (used when the game
    /// UI restarts while a song was playing).
    pub fn stop(&self, requeue: bool) -> QResult<()> {
        self.mutate(|st| {
            // The game UI opens the next line-up after this (or restarted).
            st.lineup = None;
            if let Some(p) = st.playing.take()
                && requeue
                && let (Some(id), Some(added_by)) = (p.entry_id, p.added_by)
                && !st.entries.iter().any(|e| e.song.id == p.song.id)
            {
                st.entries.insert(
                    0,
                    Entry {
                        id,
                        song: p.song,
                        added_by,
                        owner: p.owner,
                        added_at: p.started_at,
                        votes: p.votes,
                    },
                );
            }
            Ok(())
        })
    }

    /// Live lanes of the song playing now (not persisted). Ignored when
    /// nothing plays.
    pub fn set_lanes(&self, lanes: Vec<Lane>) -> QResult<()> {
        if lanes.len() > MAX_LANES {
            return Err(QueueError::bad_request("too many lanes"));
        }
        let lanes: Vec<Lane> = lanes
            .into_iter()
            .map(|l| Lane {
                player: l.player.filter(|p| (1..=MAX_LANES as u8).contains(p)),
                name: l.name.chars().take(32).collect(),
                color: l.color.filter(|c| valid_color(c)),
                score: l.score.map(|s| s.min(10_000)),
                gecko: l.gecko,
                mic_key: l.mic_key.filter(|k| k.len() <= MIC_KEY_MAX_LEN),
            })
            .collect();
        let mut st = self.state.lock().unwrap();
        let Some(p) = st.playing.as_mut() else {
            return Ok(());
        };
        if p.lanes == lanes {
            return Ok(());
        }
        p.lanes = lanes;
        drop(st);
        self.revision.send_modify(|r| *r += 1);
        Ok(())
    }

    /// The game asks who sings which part of the duet it is about to play
    /// (`None`: it has been decided). Ignored when nothing plays.
    pub fn set_parts(&self, parts: Option<Parts>) -> QResult<()> {
        if let Some(p) = &parts {
            let known = |s: &PartOf| {
                usize::from(s.part) < p.voices.len() && s.mic_key.len() <= MIC_KEY_MAX_LEN
            };
            if p.voices.len() > MAX_VOICES
                || p.voices.iter().any(|v| v.chars().count() > VOICE_MAX_CHARS)
                || p.singers.len() > MAX_LANES
                || !p.singers.iter().all(known)
            {
                return Err(QueueError::bad_request("invalid parts"));
            }
        }
        self.change_live(|st| {
            let Some(p) = st.playing.as_mut() else {
                return Ok(false);
            };
            let changed = p.parts != parts;
            p.parts = parts;
            Ok(changed)
        })
    }

    /// Changes one singer's part while the game asks for it. The host names
    /// the microphone; a guest can only change their own phone's.
    pub fn set_part(&self, viewer: &Viewer, mic_key: Option<&str>, part: u8) -> QResult<()> {
        let key = mic_key_of(viewer, mic_key)?;
        self.change_live(|st| {
            let parts = st.playing.as_mut().and_then(|p| p.parts.as_mut());
            let closed = || {
                QueueError::new(
                    StatusCode::CONFLICT,
                    "parts_closed",
                    "the parts can't be changed any more",
                )
            };
            let parts = parts.ok_or_else(closed)?;
            if usize::from(part) >= parts.voices.len() {
                return Err(QueueError::bad_request("no such voice"));
            }
            let singer = parts.singers.iter_mut().find(|s| s.mic_key == key);
            let singer = singer.ok_or_else(|| {
                QueueError::new(
                    StatusCode::CONFLICT,
                    "not_a_singer",
                    "you are not singing this song",
                )
            })?;
            let changed = singer.part != part;
            singer.part = part;
            Ok(changed)
        })
    }

    /// The players and their microphones (not persisted). Lets a phone know
    /// which player it is before a song starts, and whether it is switched
    /// off (`inactive`). Returns whether anything changed.
    pub fn set_seats(&self, seats: Vec<Seat>, inactive: Vec<String>) -> QResult<bool> {
        if seats.len() > MAX_SEATS {
            return Err(QueueError::bad_request("too many seats"));
        }
        if let Some(s) = seats
            .iter()
            .find(|s| !(1..=MAX_SEATS as u8).contains(&s.player))
        {
            return Err(QueueError::bad_request(format!(
                "player must be 1 to {MAX_SEATS}, got {}",
                s.player
            )));
        }
        if inactive.len() > MAX_INACTIVE {
            return Err(QueueError::bad_request("too many inactive phones"));
        }
        if seats
            .iter()
            .map(|s| &s.mic_key)
            .chain(&inactive)
            .any(|k| k.len() > MIC_KEY_MAX_LEN)
        {
            return Err(QueueError::bad_request("mic_key too long"));
        }
        let mut st = self.state.lock().unwrap();
        let inactive = Some(inactive);
        if st.seats == seats && st.inactive == inactive {
            return Ok(false);
        }
        st.seats = seats;
        st.inactive = inactive;
        drop(st);
        self.revision.send_modify(|r| *r += 1);
        Ok(true)
    }

    /// Changes live state that is not persisted; subscribers are notified when
    /// `f` says it changed.
    fn change_live(&self, f: impl FnOnce(&mut State) -> QResult<bool>) -> QResult<()> {
        let changed = f(&mut self.state.lock().unwrap())?;
        if changed {
            self.revision.send_modify(|r| *r += 1);
        }
        Ok(())
    }

    /// Lets `players` join `song`. For the song that already has a line-up
    /// (same queue entry) everyone who joined stays in: the results screen
    /// opens it, and the song's own screen takes it over.
    pub fn open_lineup(
        &self,
        song: QueueSong,
        entry_id: Option<u64>,
        mut players: Vec<LineupPlayer>,
        voices: Vec<String>,
    ) -> QResult<()> {
        lineup::check_players(&mut players)?;
        self.change_live(|st| {
            if let Some(l) = &mut st.lineup
                && l.is_for(&song.id, entry_id)
            {
                return Ok(l.set_players(players));
            }
            // Whoever queued the song sings it, unless they leave.
            let mut adder = None;
            if let Some(id) = entry_id {
                let e = st
                    .entries
                    .iter()
                    .find(|e| e.id == id && e.song.id == song.id)
                    .ok_or_else(QueueError::not_found)?;
                adder = e.owner.as_ref().map(|d| format!("phone:{d}"));
            }
            let id = st.next_id;
            st.next_id += 1;
            st.lineup = Some(Lineup::new(id, song, entry_id, adder, voices, players));
            Ok(true)
        })
    }

    /// The players changed (a phone connected, a name). Ignored without a line-up.
    pub fn set_lineup_players(&self, mut players: Vec<LineupPlayer>) -> QResult<()> {
        lineup::check_players(&mut players)?;
        self.change_live(|st| Ok(st.lineup.as_mut().is_some_and(|l| l.set_players(players))))
    }

    pub fn close_lineup(&self) -> QResult<()> {
        self.change_live(|st| Ok(st.lineup.take().is_some()))
    }

    /// Joins or leaves line-up `id`; joining again says that a player who was
    /// put in by themselves is there, or changes their part in a duet. The host names the player's microphone; a
    /// guest can only be their own phone.
    pub fn set_joined(
        &self,
        viewer: &Viewer,
        id: u64,
        mic_key: Option<&str>,
        join: bool,
        part: Option<u8>,
    ) -> QResult<()> {
        let key = mic_key_of(viewer, mic_key)?;
        self.change_live(|st| {
            let l = st.lineup.as_mut().filter(|l| l.id == id).ok_or_else(|| {
                QueueError::new(
                    StatusCode::CONFLICT,
                    "lineup_closed",
                    "this song is not open for singers any more",
                )
            })?;
            if join {
                l.check_part(part)?;
                l.join(&key)?;
                l.confirm(&key, part);
            } else {
                l.leave(&key);
            }
            Ok(true)
        })
    }

    pub fn set_config(&self, cfg: QueueConfig) -> QResult<QueueConfig> {
        if cfg.max_per_guest > MAX_PER_GUEST_LIMIT {
            return Err(QueueError::bad_request(format!(
                "max_per_guest must be 1 to {MAX_PER_GUEST_LIMIT}, or 0 (automatic)"
            )));
        }
        if self.config() == cfg {
            return Ok(cfg);
        }
        self.mutate(|st| {
            st.config = cfg.clone();
            Ok(cfg)
        })
    }
}

fn sanitize_config(mut c: QueueConfig) -> QueueConfig {
    c.max_per_guest = c.max_per_guest.min(MAX_PER_GUEST_LIMIT);
    c
}

/// [`AUTO_SLOTS`] shared between `phones`.
fn auto_slots(phones: usize) -> u32 {
    AUTO_SLOTS.div_ceil(phones.max(1)).clamp(1, AUTO_MOST) as u32
}

/// Votes of `device` that are spent: their songs are waiting or being sung.
fn votes_given(st: &State, device: &str) -> usize {
    st.entries
        .iter()
        .map(|e| &e.votes)
        .chain(st.playing.as_ref().map(|p| &p.votes))
        .filter(|v| v.iter().any(|x| x == device))
        .count()
}

fn check_owner(viewer: &Viewer, e: &Entry) -> QResult<()> {
    match viewer {
        Viewer::Host => Ok(()),
        Viewer::Guest(d) if e.owner.as_deref() == Some(d.as_str()) => Ok(()),
        _ => Err(QueueError::new(
            StatusCode::FORBIDDEN,
            "not_yours",
            "only the guest who added a song can change it",
        )),
    }
}

/// `#rgb`, `#rrggbb` or `#rrggbbaa`.
fn valid_color(c: &str) -> bool {
    c.strip_prefix('#').is_some_and(|hex| {
        matches!(hex.len(), 3 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEV: &str = "aaaaaaaaaaaaaaaaaaaaaaaa";

    fn seat(player: u8, mic_key: &str) -> Seat {
        Seat {
            player,
            mic_key: mic_key.into(),
        }
    }

    fn queue() -> (tempfile::TempDir, Arc<Queue>) {
        let tmp = tempfile::tempdir().unwrap();
        let q = Queue::open(tmp.path(), Limits::default());
        (tmp, q)
    }

    fn player_of(q: &Queue, dev: &str) -> Option<u8> {
        q.view(&Viewer::Guest(dev.into())).you.unwrap().player
    }

    /// A queue.json written before tags existed (with `variant`, without
    /// `display_title` and `tags`) loads; its songs get both.
    #[test]
    fn old_queue_files_load_with_tags() {
        let tmp = tempfile::tempdir().unwrap();
        let song = |title: &str, duet: bool| {
            serde_json::json!({"id": "a".repeat(24), "title": title, "artist": "Kip", "year": null,
                "duet": duet, "has_cover": false, "variant": "3:12 · From Juno"})
        };
        let old = serde_json::json!({
            "next_id": 3,
            "config": {"enabled": true, "auto_advance": true, "max_per_guest": 3},
            "entries": [
                {"id": 1, "song": song("Slow Blink [DUET]", true), "added_by": "Anna", "owner": null, "added_at": 1},
                {"id": 2, "song": song("Paper Moon (Live)", false), "added_by": "Anna", "owner": null, "added_at": 2}
            ],
            "playing": {"entry_id": null, "song": song("Plain", false), "added_by": null, "owner": null, "started_at": 1}
        });
        std::fs::write(tmp.path().join("queue.json"), old.to_string()).unwrap();
        let q = Queue::open(tmp.path(), Limits::default());
        let v = serde_json::to_value(q.view(&Viewer::Host)).unwrap();
        assert_eq!(v["entries"][0]["song"]["display_title"], "Slow Blink");
        assert_eq!(
            v["entries"][0]["song"]["tags"],
            serde_json::json!([{"kind": "duet", "text": "Duet"}])
        );
        assert_eq!(v["entries"][1]["song"]["display_title"], "Paper Moon");
        assert_eq!(
            v["entries"][1]["song"]["tags"],
            serde_json::json!([{"kind": "version", "text": "Live"}])
        );
        assert_eq!(v["now_playing"]["song"]["display_title"], "Plain");
        assert_eq!(v["now_playing"]["song"]["tags"], serde_json::json!([]));
        assert!(v["entries"][0]["song"].get("variant").is_none());
    }

    #[test]
    fn seats_tell_a_phone_its_player() {
        let (_tmp, q) = queue();
        assert_eq!(player_of(&q, DEV), None);
        let rev = *q.subscribe().borrow();
        let seats = vec![
            seat(1, "local:usb-1"),
            seat(3, &format!("phone:{DEV}")),
            seat(2, &format!("phone:{DEV}")),
        ];
        assert_eq!(q.set_seats(seats.clone(), Vec::new()), Ok(true));
        let rev2 = *q.subscribe().borrow();
        assert!(rev2 > rev);
        // Lowest player number wins; other phones and the host see none.
        assert_eq!(player_of(&q, DEV), Some(2));
        assert_eq!(player_of(&q, "bbbbbbbbbbbbbbbbbbbbbbbb"), None);
        assert!(q.view(&Viewer::Host).you.is_none());
        // Unchanged seats do not bump the revision.
        assert_eq!(q.set_seats(seats, Vec::new()), Ok(false));
        assert_eq!(*q.subscribe().borrow(), rev2);
        // Clearing them unassigns the phone.
        assert_eq!(q.set_seats(Vec::new(), Vec::new()), Ok(true));
        assert_eq!(player_of(&q, DEV), None);
    }

    #[test]
    fn a_phone_learns_whether_it_is_switched_off() {
        let (_tmp, q) = queue();
        let active = |q: &Queue| q.view(&Viewer::Guest(DEV.into())).you.unwrap().active;
        assert_eq!(active(&q), None, "the game has not said yet");
        assert_eq!(q.set_seats(Vec::new(), Vec::new()), Ok(true));
        assert_eq!(active(&q), Some(true));
        let off = vec![format!("phone:{DEV}")];
        assert_eq!(q.set_seats(Vec::new(), off.clone()), Ok(true));
        assert_eq!(q.set_seats(Vec::new(), off), Ok(false));
        assert_eq!(active(&q), Some(false));
        let many = vec!["phone:x".to_string(); MAX_INACTIVE + 1];
        assert_eq!(
            q.set_seats(Vec::new(), many).unwrap_err().code,
            "bad_request"
        );
    }

    #[test]
    fn seats_are_validated_and_not_persisted() {
        let (tmp, q) = queue();
        let err = |seats: Vec<Seat>| q.set_seats(seats, Vec::new()).unwrap_err().code;
        assert_eq!(err(vec![seat(0, "phone:x")]), "bad_request");
        assert_eq!(err(vec![seat(10, "phone:x")]), "bad_request");
        assert_eq!(err(vec![seat(1, &"x".repeat(97))]), "bad_request");
        assert_eq!(
            err((1..=10).map(|_| seat(1, "phone:x")).collect()),
            "bad_request"
        );
        let key = format!("phone:{DEV}");
        q.set_seats(vec![seat(4, &key)], Vec::new()).unwrap();
        // The JSON shape: `player` only when known.
        let you = serde_json::to_value(q.view(&Viewer::Guest(DEV.into())).you).unwrap();
        assert_eq!(you["player"], 4);
        let other = serde_json::to_value(
            q.view(&Viewer::Guest("bbbbbbbbbbbbbbbbbbbbbbbb".into()))
                .you,
        )
        .unwrap();
        assert!(other.get("player").is_none());
        // A change persists the state; seats are not part of it.
        q.clear().unwrap();
        drop(q);
        let q = Queue::open(tmp.path(), Limits::default());
        assert_eq!(player_of(&q, DEV), None);
    }

    fn song(id: &str) -> QueueSong {
        serde_json::from_value(serde_json::json!({
            "id": id, "title": id, "artist": "A", "year": null, "duet": false, "has_cover": false,
        }))
        .unwrap()
    }

    fn guest(c: char) -> Viewer {
        Viewer::Guest(String::from(c).repeat(24))
    }

    fn add(q: &Queue, by: char, id: &str) -> u64 {
        q.add(&guest(by), song(id), Some("Kip"), None).unwrap().id
    }

    fn order(q: &Queue) -> Vec<String> {
        let v = q.view(&Viewer::Host);
        v.entries.into_iter().map(|e| e.song.id).collect()
    }

    fn votes_left(q: &Queue, by: char) -> usize {
        q.view(&guest(by)).you.unwrap().votes_left
    }

    #[test]
    fn a_vote_moves_a_song_up_and_comes_back_once_it_was_sung() {
        let (_tmp, q) = queue();
        for id in ["s0", "s1", "s2"] {
            add(&q, 'a', id);
        }
        let s3 = add(&q, 'b', "s3");
        let code = |by: char, id: u64| q.vote(&guest(by), id).unwrap_err().code;
        assert_eq!(votes_left(&q, 'c'), 3);
        q.vote(&guest('c'), s3).unwrap();
        assert_eq!(order(&q), ["s0", "s1", "s3", "s2"]);
        assert_eq!(votes_left(&q, 'c'), 2);
        let v = q.view(&guest('c'));
        assert!(v.entries[2].voted && v.entries[2].votes == 1);
        assert_eq!(code('c', s3), "already_voted");
        assert_eq!(code('b', s3), "own_song");
        q.vote(&guest('d'), s3).unwrap();
        assert_eq!(order(&q), ["s0", "s3", "s1", "s2"]);
        assert_eq!(code('e', s3), "no_higher", "the next song stays");
        // Playing it does not give the vote back yet, its end does.
        q.start(song("s3"), Some(s3)).unwrap();
        assert_eq!(votes_left(&q, 'c'), 2);
        q.stop(false).unwrap();
        assert_eq!(votes_left(&q, 'c'), 3);
    }

    #[test]
    fn votes_are_as_many_as_queue_places_and_survive_removal() {
        let (_tmp, q) = queue();
        q.set_config(QueueConfig {
            max_per_guest: 1,
            ..q.config()
        })
        .unwrap();
        for (by, id) in [('a', "s0"), ('b', "s1"), ('c', "s2"), ('d', "s3")] {
            add(&q, by, id);
        }
        let ids: Vec<u64> = q.view(&Viewer::Host).entries.iter().map(|e| e.id).collect();
        q.vote(&guest('e'), ids[3]).unwrap();
        assert_eq!(
            q.vote(&guest('e'), ids[2]).unwrap_err().code,
            "no_votes_left"
        );
        q.remove(&Viewer::Host, ids[3]).unwrap();
        assert_eq!(votes_left(&q, 'e'), 1);
    }

    #[test]
    fn automatic_places_follow_the_phones() {
        assert_eq!(
            [0, 1, 2, 3, 4, 6, 10, 12, 40].map(auto_slots),
            [5, 5, 5, 4, 3, 2, 2, 1, 1]
        );
        let (_tmp, q) = queue();
        q.set_config(QueueConfig {
            max_per_guest: AUTO_MAX_PER_GUEST,
            ..q.config()
        })
        .unwrap();
        let ip: IpAddr = "10.0.0.1".parse().unwrap();
        let mut guards: Vec<_> = ('a'..='c')
            .map(|c| q.stream_guard(ip, Some(String::from(c).repeat(24))))
            .collect();
        let max = |q: &Queue| q.view(&guest('a')).you.unwrap().max;
        assert_eq!(max(&q), 4);
        // The same phone again is no other phone; one that left still counts.
        guards.push(q.stream_guard(ip, Some("a".repeat(24))));
        guards.remove(1);
        assert_eq!(max(&q), 4);
    }

    #[test]
    fn who_queued_a_song_is_in_but_has_to_say_they_are_there() {
        let (_tmp, q) = queue();
        let id = add(&q, 'a', "s0");
        let player = |c: char| LineupPlayer {
            mic_key: format!("phone:{}", String::from(c).repeat(24)),
            name: c.into(),
            connected: true,
            place: None,
        };
        let players = vec![player('b'), player('a')];
        let voices = vec!["Ann".to_string(), "Bo".to_string()];
        q.open_lineup(song("s0"), Some(id), players, voices)
            .unwrap();
        let place = || {
            let l = q.view(&guest('a')).lineup.unwrap();
            (l.id, l.places.into_iter().flatten().find(|p| p.mine))
        };
        let (lineup, p) = place();
        assert!(p.unwrap().waiting);
        q.set_joined(&guest('a'), lineup, None, true, Some(1))
            .unwrap();
        let p = place().1.unwrap();
        assert!(!p.waiting && p.part == Some(1));
        let bad = q.set_joined(&guest('a'), lineup, None, true, Some(2));
        assert_eq!(bad.unwrap_err().code, "bad_request");
        q.set_joined(&guest('a'), lineup, None, false, None)
            .unwrap();
        assert!(place().1.is_none());
    }

    #[test]
    fn requests_are_merged_counted_and_kept() {
        let (tmp, q) = queue();
        let ask = |by: char, title: &str, artist: &str| {
            let wish = requests::Wish {
                title,
                artist,
                note: "",
            };
            q.request(&guest(by), wish, Some("Kip"))
        };
        ask('a', "Slow Blink", "Mona").unwrap();
        ask('b', " slow  blink! ", "MONA").unwrap();
        ask('b', "Paper Moon", "").unwrap();
        assert_eq!(
            ask('a', "slow blink", "mona").unwrap_err().code,
            "already_requested"
        );
        assert_eq!(ask('a', " ", "Mona").unwrap_err().code, "bad_request");
        drop(q);
        let q = Queue::open(tmp.path(), Limits::default());
        let r = q.view(&guest('a')).requests;
        let got: Vec<_> = r
            .iter()
            .map(|r| (r.title.as_str(), r.count, r.mine))
            .collect();
        assert_eq!(got, [("Slow Blink", 2, true), ("Paper Moon", 1, false)]);
        q.remove_requests(&[r[0].id]).unwrap();
        assert_eq!(q.view(&Viewer::Host).requests.len(), 1);
    }
}
