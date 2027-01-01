//! The active song library: which folder it is, where its index lives, and
//! switching to another folder while the server runs.
//!
//! - The folder is chosen per device and saved in `<data-dir>/library.json`
//!   (`{"path": "…"}`). `--library` on the command line overrides it for one
//!   run without changing the saved value.
//! - Every library gets its own index, `<data-dir>/index/<hash>.sqlite`, keyed
//!   by a hash of its canonical folder path(s), so two libraries never share
//!   one index (and switching back to a library finds its index again).
//! - A configured folder that cannot be opened (an external drive not
//!   mounted, a synced folder not there yet) is not an error at startup: the
//!   server runs without a library, reports why (`GET /api/v1/library`) and
//!   opens it on `POST /api/v1/library/retry`.
//! - `PUT /api/v1/library` switches the folder at runtime: it opens the new
//!   index, swaps it in for every route that reads the library (the `/api/v1`
//!   library API, file serving, the host queue API and the guests' `/guest/v1`)
//!   and scans it. When that scan ends, queue entries whose song is not in
//!   the new library are dropped.
//!
//! These routes are nested on the loopback listener only: they reveal and
//! change local paths.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, RwLock, Weak},
    time::Duration,
};

use anyhow::Context;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    api::types::{ErrorBody, ErrorInfo, ScanStatus},
    library::{Library, query},
    queue::Queue,
};

/// The saved library choice, in the data directory.
pub const SAVED_FILE: &str = "library.json";
/// Folder of the per-library indexes, in the data directory.
pub const INDEX_DIR: &str = "index";

/// Where the active library's folder came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// `--library` on the command line (this run only).
    CommandLine,
    /// The folder saved in `<data-dir>/library.json`.
    Saved,
    /// The folders recorded in an index given with `--index`.
    Index,
}

/// Why a library folder cannot be used.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Problem {
    /// `not_found`, `not_a_folder` or `unreadable`.
    pub code: String,
    /// One plain sentence for the user.
    pub message: String,
}

/// `GET /api/v1/library`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LibraryInfo {
    /// `ready`, `not_configured` (no folder chosen yet) or `unavailable`
    /// (the configured folder cannot be opened; see `problem`).
    pub status: String,
    pub source: Option<Source>,
    /// The library folder (the first one if several were given with
    /// `--library`); absolute.
    pub path: Option<String>,
    /// Every library folder; absolute.
    pub roots: Vec<String>,
    pub problem: Option<Problem>,
    /// Distinct songs in the index (`null` without a library).
    pub songs: Option<u64>,
    pub scan: Option<ScanStatus>,
    /// The folder can be changed with `PUT` (false only for libraries fixed
    /// by embedding code, e.g. tests).
    pub can_change: bool,
}

/// How the server was started.
#[derive(Clone, Debug, Default)]
pub struct Config {
    pub data_dir: PathBuf,
    /// `--library` folders (override the saved folder for this run).
    pub cli_roots: Vec<PathBuf>,
    /// `--index FILE`: index of the startup library (default: per library in
    /// `<data-dir>/index/`).
    pub index: Option<PathBuf>,
    /// Where library indexes and caches go (`index/`, `cache/`); `None`: the
    /// data directory. On Windows the server puts them in the local (not
    /// roaming) app data folder, see [`crate::data_dir::default_local_dir`].
    pub local_dir: Option<PathBuf>,
}

impl Config {
    /// The folder of indexes and caches.
    pub fn local_dir(&self) -> &Path {
        self.local_dir.as_deref().unwrap_or(&self.data_dir)
    }
}

/// Which folders to use and where their index is.
#[derive(Clone, Debug)]
pub struct Resolved {
    pub roots: Vec<PathBuf>,
    pub source: Source,
    pub index: PathBuf,
}

#[derive(Clone)]
struct Active {
    library: Option<Arc<Library>>,
    roots: Vec<PathBuf>,
    source: Option<Source>,
    problem: Option<Problem>,
}

pub struct LibraryHost {
    /// `None`: a fixed library (tests); it cannot be switched.
    data_dir: Option<PathBuf>,
    /// Indexes and caches (see [`Config::local_dir`]).
    local_dir: Option<PathBuf>,
    index_override: Option<PathBuf>,
    /// Shared with the scan threads' completion callbacks, which act only
    /// while their library is still the active one.
    active: Arc<RwLock<Active>>,
    /// Serializes switches.
    switching: Mutex<()>,
    /// Shared with the libraries' busy probes (see `open_library`).
    queue: Arc<OnceLock<Arc<Queue>>>,
    /// Every opened library by index file, so switching back to a library
    /// whose old instance is still alive (a scan winding down, a request in
    /// flight) reuses it: never two instances, and two scanners, on one index.
    opened: Mutex<HashMap<PathBuf, Weak<Library>>>,
}

/// How long a switch waits for the previous library's scan to stop.
const STOP_SCAN_TIMEOUT: Duration = Duration::from_secs(30);

impl LibraryHost {
    /// A host with a fixed library (or none) that cannot be switched.
    pub fn fixed(library: Option<Arc<Library>>) -> Arc<Self> {
        let roots = library
            .as_ref()
            .map(|l| l.roots().to_vec())
            .unwrap_or_default();
        Arc::new(Self {
            data_dir: None,
            local_dir: None,
            index_override: None,
            active: Arc::new(RwLock::new(Active {
                source: library.as_ref().map(|_| Source::CommandLine),
                library,
                roots,
                problem: None,
            })),
            switching: Mutex::new(()),
            queue: Arc::default(),
            opened: Mutex::default(),
        })
    }

    /// Opens the library the configuration names (command line, else saved,
    /// else the roots in `--index`). A folder that cannot be opened is
    /// reported through [`LibraryHost::info`], not as an error; an index that
    /// cannot be opened is an error.
    pub fn open(cfg: &Config) -> anyhow::Result<Arc<Self>> {
        let host = Arc::new(Self {
            data_dir: Some(cfg.data_dir.clone()),
            local_dir: Some(cfg.local_dir().to_path_buf()),
            index_override: cfg.index.clone(),
            active: Arc::new(RwLock::new(Active {
                library: None,
                roots: Vec::new(),
                source: None,
                problem: None,
            })),
            switching: Mutex::new(()),
            queue: Arc::default(),
            opened: Mutex::default(),
        });
        if let Some(r) = resolve(cfg)? {
            let lib = match check_roots(&r.roots) {
                Ok(()) => Some(
                    host.open_library(&r.index, &r.roots)
                        .with_context(|| format!("library index {}", r.index.display()))?,
                ),
                Err(p) => {
                    tracing::warn!("song library unavailable: {}", p.message);
                    host.write().problem = Some(p);
                    None
                }
            };
            let mut a = host.write();
            a.roots = r.roots.clone();
            a.source = Some(r.source);
            if let Some(lib) = lib {
                a.library = Some(lib);
            }
        }
        Ok(host)
    }

    /// Opens the library with `index`, or returns the instance already open
    /// on it. Sets its thumbnail cache, and pauses its loudness pass while a
    /// song is being sung (the game reports songs to the queue).
    fn open_library(&self, index: &Path, roots: &[PathBuf]) -> anyhow::Result<Arc<Library>> {
        let mut opened = self.opened.lock().unwrap_or_else(|e| e.into_inner());
        opened.retain(|_, w| w.strong_count() > 0);
        if let Some(lib) = opened.get(index).and_then(Weak::upgrade)
            && lib.roots() == roots
        {
            return Ok(lib);
        }
        let lib = Library::open(index, roots)?;
        if let Some(cache) = self.cache_dir() {
            lib.set_covers_dir(cache.join("covers"));
        }
        let queue = Arc::clone(&self.queue);
        lib.set_busy_probe(move || queue.get().is_some_and(|q| q.song_playing()));
        opened.insert(index.to_path_buf(), Arc::downgrade(&lib));
        Ok(lib)
    }

    /// Stops the active library's scan and thumbnail pass (server shutdown).
    pub fn shutdown(&self) {
        if let Some(lib) = self.current() {
            lib.cancel();
        }
    }

    /// The queue to clean up after a switch.
    pub fn set_queue(&self, queue: Arc<Queue>) {
        let _ = self.queue.set(queue);
    }

    /// Generated files that can be rebuilt at any time (cover thumbnails):
    /// `<local-dir>/cache`. `None` for a fixed host (tests).
    pub fn cache_dir(&self) -> Option<PathBuf> {
        self.local_dir.as_ref().map(|d| d.join("cache"))
    }

    /// The library routes read now (`None`: none configured or unavailable).
    pub fn current(&self) -> Option<Arc<Library>> {
        self.read().library.clone()
    }

    /// The state for `GET /api/v1/library`. Blocking (counts songs).
    pub fn info(&self) -> LibraryInfo {
        let a = self.read().clone();
        let status = if a.library.is_some() {
            "ready"
        } else if a.roots.is_empty() {
            "not_configured"
        } else {
            "unavailable"
        };
        let songs = a
            .library
            .as_ref()
            .and_then(|lib| lib.with_conn(query::stats).ok())
            .map(|s| s.songs);
        LibraryInfo {
            status: status.into(),
            source: a.source,
            path: a.roots.first().map(|p| p.display().to_string()),
            roots: a.roots.iter().map(|p| p.display().to_string()).collect(),
            problem: a.problem.clone(),
            songs,
            scan: a.library.as_ref().map(|l| l.scan_status()),
            can_change: self.data_dir.is_some(),
        }
    }

    /// Switches to the library in `path`, saves it as this device's choice
    /// and starts scanning it. Blocking.
    /// The choice is saved only once the folder's index opened.
    pub fn set_path(&self, path: &Path) -> Result<(), Problem> {
        let (Some(data_dir), Some(local_dir)) = (self.data_dir.clone(), self.local_dir.clone())
        else {
            return Err(problem("fixed", "This library cannot be changed."));
        };
        let root = check_root(path)?;
        let _switching = self.switching.lock().unwrap_or_else(|e| e.into_inner());
        let save_choice = || {
            save(&data_dir, &root).map_err(|e| {
                tracing::error!("saving the library choice: {e:#}");
                problem("unwritable", "Could not save the choice of folder.")
            })
        };
        let roots = vec![root.clone()];
        let same = {
            let a = self.read();
            a.library.is_some() && a.roots == roots
        };
        if same {
            // Same folder: nothing to switch; remember it.
            save_choice()?;
            self.write().source = Some(Source::Saved);
            return Ok(());
        }
        let index = index_path(&local_dir, &roots);
        self.activate(roots, Source::Saved, &index)?;
        save_choice()
    }

    /// Tries the configured folder again (it was unavailable). Blocking.
    pub fn retry(&self) -> Result<(), Problem> {
        let _switching = self.switching.lock().unwrap_or_else(|e| e.into_inner());
        let (roots, source) = {
            let a = self.read();
            if a.library.is_some() || a.roots.is_empty() {
                return Ok(());
            }
            (a.roots.clone(), a.source.unwrap_or(Source::Saved))
        };
        if let Err(p) = check_roots(&roots) {
            self.write().problem = Some(p.clone());
            return Err(p);
        }
        let index = match (&self.index_override, &self.local_dir) {
            (Some(i), _) => i.clone(),
            (None, Some(d)) => index_path(d, &roots),
            (None, None) => return Ok(()),
        };
        self.activate(roots, source, &index)
    }

    /// Opens `roots` with `index`, makes it the active library and scans it;
    /// afterwards the queue keeps only songs of the new library.
    ///
    /// The previous library's scan and thumbnail pass are cancelled and
    /// awaited first (bounded by [`STOP_SCAN_TIMEOUT`]). The queue is pruned
    /// only if the scan completed and its library is still the active one.
    fn activate(&self, roots: Vec<PathBuf>, source: Source, index: &Path) -> Result<(), Problem> {
        let lib = self.open_library(index, &roots).map_err(|e| {
            tracing::error!("opening library index {}: {e:#}", index.display());
            problem("index", "Could not open the song index for this folder.")
        })?;
        let previous = {
            let mut a = self.write();
            let previous = a.library.replace(Arc::clone(&lib));
            a.roots = roots;
            a.source = Some(source);
            a.problem = None;
            previous
        };
        if let Some(prev) = previous.filter(|p| !Arc::ptr_eq(p, &lib)) {
            prev.cancel();
            if !prev.wait_idle(STOP_SCAN_TIMEOUT) {
                tracing::warn!(index = %prev.db_path().display(), "the previous library's scan did not stop in time");
            }
        }
        // A library switched away from earlier and back to now scans again.
        lib.resume();
        tracing::info!(index = %index.display(), "song library: {}", lib.roots().iter().map(|r| r.display().to_string()).collect::<Vec<_>>().join(", "));
        let queue = self.queue.get().cloned();
        let active = Arc::clone(&self.active);
        let started = lib.start_scan_then(move |lib| {
            let still_active = active
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .library
                .as_ref()
                .is_some_and(|cur| std::ptr::eq(Arc::as_ptr(cur), lib));
            if let (Some(q), true) = (queue, still_active) {
                prune_queue(&q, lib);
            }
        });
        if !started {
            tracing::warn!(index = %index.display(), "a scan of this library is still running; not starting another");
        }
        Ok(())
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, Active> {
        self.active.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, Active> {
        self.active.write().unwrap_or_else(|e| e.into_inner())
    }
}

/// Drops queue entries (and the song playing now) that `lib` does not have.
pub fn prune_queue(queue: &Queue, lib: &Library) {
    let ids = queue.song_ids();
    if ids.is_empty() {
        return;
    }
    let present: Result<HashSet<String>, anyhow::Error> = lib.with_conn(|c| {
        let mut stmt = c.prepare("SELECT 1 FROM songs WHERE song_id = ? LIMIT 1")?;
        let mut out = HashSet::new();
        for id in &ids {
            if stmt.exists([id])? {
                out.insert(id.clone());
            }
        }
        Ok(out)
    });
    match present {
        Ok(present) => {
            let removed = queue.retain_songs(|id| present.contains(id));
            if removed > 0 {
                tracing::info!(
                    removed,
                    "queue: dropped songs that are not in the new library"
                );
            }
        }
        Err(e) => tracing::error!("checking queued songs against the library: {e:#}"),
    }
}

/// Which folders the configuration names, and their index. `Ok(None)`: no
/// library configured.
pub fn resolve(cfg: &Config) -> anyhow::Result<Option<Resolved>> {
    let (roots, source) = if !cfg.cli_roots.is_empty() {
        (
            cfg.cli_roots.iter().map(|r| canonical(r)).collect(),
            Source::CommandLine,
        )
    } else if let Some(saved) = load_saved(&cfg.data_dir) {
        (vec![saved], Source::Saved)
    } else if let Some(index) = cfg.index.as_ref().filter(|i| i.exists()) {
        let lib = Library::open(index, &[])?;
        let roots = lib.roots().to_vec();
        if roots.is_empty() {
            return Ok(None);
        }
        (roots, Source::Index)
    } else {
        return Ok(None);
    };
    let index = cfg
        .index
        .clone()
        .unwrap_or_else(|| index_path(cfg.local_dir(), &roots));
    Ok(Some(Resolved {
        roots,
        source,
        index,
    }))
}

/// `<local-dir>/index/<hash of the roots>.sqlite`.
pub fn index_path(local_dir: &Path, roots: &[PathBuf]) -> PathBuf {
    let mut h = Sha256::new();
    for r in roots {
        h.update(r.to_string_lossy().as_bytes());
        h.update(b"\n");
    }
    let hash = hex::encode(&h.finalize()[..8]);
    local_dir.join(INDEX_DIR).join(format!("{hash}.sqlite"))
}

/// The saved library folder, if any.
pub fn load_saved(data_dir: &Path) -> Option<PathBuf> {
    #[derive(Deserialize)]
    struct Saved {
        path: PathBuf,
    }
    let file = data_dir.join(SAVED_FILE);
    let bytes = std::fs::read(&file).ok()?;
    match serde_json::from_slice::<Saved>(&bytes) {
        Ok(s) if !s.path.as_os_str().is_empty() => Some(s.path),
        Ok(_) => None,
        Err(e) => {
            tracing::warn!(path = %file.display(), "ignoring the saved library choice: {e}");
            None
        }
    }
}

/// Saves `root` as this device's library folder (atomic write).
pub fn save(data_dir: &Path, root: &Path) -> anyhow::Result<()> {
    let body = serde_json::to_vec_pretty(&serde_json::json!({ "path": root }))?;
    crate::fsutil::write_atomic(&data_dir.join(SAVED_FILE), &body)?;
    Ok(())
}

/// The canonical form of `p` (symbolic links resolved), else its absolute
/// form. On Windows without the `\\?\` prefix `canonicalize` adds, as far as
/// that does not change the meaning ([`simplify_verbatim`]).
pub fn canonical(p: &Path) -> PathBuf {
    let c = p
        .canonicalize()
        .or_else(|_| std::path::absolute(p))
        .unwrap_or_else(|_| p.to_path_buf());
    if cfg!(windows) {
        match c.to_str().and_then(simplify_verbatim) {
            Some(s) => PathBuf::from(s),
            None => c,
        }
    } else {
        c
    }
}

/// `\\?\C:\dir` → `C:\dir` and `\\?\UNC\server\share` → `\\server\share`
/// (what the `dunce` crate does), when the short form means the same path:
/// under the classic length limit, and no component that Windows would
/// change without the prefix (trailing dot or space, reserved device
/// names, `.`/`..`, forbidden characters). `None`: keep the path as it is.
pub fn simplify_verbatim(path: &str) -> Option<String> {
    const MAX_PATH: usize = 260;
    let (short, rest) = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        (format!(r"\\{rest}"), rest)
    } else {
        let rest = path.strip_prefix(r"\\?\")?;
        let b = rest.as_bytes();
        let drive = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\';
        if !drive {
            return None;
        }
        (rest.to_string(), &rest[3..])
    };
    if short.len() >= MAX_PATH {
        return None;
    }
    let ok = rest.split('\\').filter(|c| !c.is_empty()).all(|c| {
        let stem = c
            .split('.')
            .next()
            .unwrap_or("")
            .trim_end()
            .to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || ((stem.starts_with("COM") || stem.starts_with("LPT"))
                && stem.len() == 4
                && stem.as_bytes()[3].is_ascii_digit());
        c != "."
            && c != ".."
            && !c.ends_with('.')
            && !c.ends_with(' ')
            && !reserved
            && !c
                .chars()
                .any(|ch| matches!(ch, '<' | '>' | ':' | '"' | '/' | '|' | '?' | '*') || ch < ' ')
    });
    ok.then_some(short)
}

fn problem(code: &str, message: impl Into<String>) -> Problem {
    Problem {
        code: code.into(),
        message: message.into(),
    }
}

/// Checks that `path` is a readable folder; returns its canonical form.
pub fn check_root(path: &Path) -> Result<PathBuf, Problem> {
    let shown = path.display();
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(problem(
                "not_found",
                format!(
                    "The folder {shown} is not there. If it is on an external drive or a synced folder, connect or sync it."
                ),
            ));
        }
        Err(e) => {
            return Err(problem(
                "unreadable",
                format!("The folder {shown} cannot be opened ({e})."),
            ));
        }
    };
    if !meta.is_dir() {
        return Err(problem(
            "not_a_folder",
            format!("{shown} is a file, not a folder."),
        ));
    }
    let canon = canonical(path);
    // A network share's root (`\\server\share`) is a normal place for songs.
    let share = matches!(
        canon.components().next(),
        Some(std::path::Component::Prefix(p))
            if matches!(p.kind(), std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..))
    );
    if canon.parent().is_none() && !share {
        // `/`, `C:\`: scanning a whole drive is never what was meant, and
        // would index and serve far more than songs.
        return Err(problem(
            "too_broad",
            format!("{shown} is a whole drive. Choose the folder that holds your songs."),
        ));
    }
    if let Err(e) = std::fs::read_dir(path) {
        return Err(problem(
            "unreadable",
            format!("The folder {shown} cannot be read ({e})."),
        ));
    }
    Ok(canon)
}

fn check_roots(roots: &[PathBuf]) -> Result<(), Problem> {
    roots.iter().try_for_each(|r| check_root(r).map(|_| ()))
}

// ---------------------------------------------------------------- routes

/// Router for `/api/v1/library`; nest it at that path on the loopback listener.
pub fn router(host: Arc<LibraryHost>) -> Router {
    Router::new()
        .route("/", get(get_info).put(put_path))
        .route("/retry", post(post_retry))
        .route("/file", get(get_file))
        .with_state(host)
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

async fn info_response(host: Arc<LibraryHost>) -> Response {
    match tokio::task::spawn_blocking(move || host.info()).await {
        Ok(info) => Json(info).into_response(),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("{e}"),
        ),
    }
}

async fn get_info(State(host): State<Arc<LibraryHost>>) -> Response {
    info_response(host).await
}

async fn put_path(State(host): State<Arc<LibraryHost>>, body: Bytes) -> Response {
    #[derive(Deserialize)]
    struct Body {
        path: String,
    }
    let path = match serde_json::from_slice::<Body>(&body) {
        Ok(b) if !b.path.trim().is_empty() => PathBuf::from(b.path.trim()),
        _ => {
            return error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "body must be {\"path\": \"<folder>\"}",
            );
        }
    };
    if !path.is_absolute() {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "the path must be absolute",
        );
    }
    let h = Arc::clone(&host);
    match tokio::task::spawn_blocking(move || h.set_path(&path)).await {
        Ok(Ok(())) => info_response(host).await,
        Ok(Err(p)) => error(StatusCode::UNPROCESSABLE_ENTITY, &p.code, p.message),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("{e}"),
        ),
    }
}

#[derive(Deserialize)]
struct FileQuery {
    library_id: i64,
    path: String,
}

/// Where a file the library API names is on this computer.
async fn get_file(State(host): State<Arc<LibraryHost>>, Query(q): Query<FileQuery>) -> Response {
    let Some(lib) = host.current() else {
        return crate::api::no_library();
    };
    let found = tokio::task::spawn_blocking(move || {
        lib.with_conn(|c| query::file_path(c, q.library_id, &q.path).map_err(anyhow::Error::from))
    })
    .await;
    match found {
        Ok(Ok(Some(p))) => {
            Json(serde_json::json!({ "path": p.display().to_string() })).into_response()
        }
        Ok(Ok(None)) => error(StatusCode::NOT_FOUND, "not_found", "no such song file"),
        Ok(Err(e)) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("{e:#}"),
        ),
        Err(e) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("{e}"),
        ),
    }
}

async fn post_retry(State(host): State<Arc<LibraryHost>>) -> Response {
    let h = Arc::clone(&host);
    // The outcome is in the info (status, problem).
    let _ = tokio::task::spawn_blocking(move || h.retry()).await;
    info_response(host).await
}

#[cfg(test)]
mod tests {
    //! Switching libraries while scans run, and scans that crash.

    use std::{
        fs,
        time::{Duration, Instant},
    };

    use super::*;
    use crate::{
        library::{CANCELLED, scan::hooks},
        queue::{Limits, QueueSong, Viewer},
    };

    fn song(root: &Path, folder: &str, title: &str) {
        let dir = root.join(folder);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("song.txt"),
            format!("#TITLE:{title}\n#ARTIST:Tester\n#MP3:song.ogg\n#BPM:100\n: 0 4 0 la\nE\n"),
        )
        .unwrap();
        fs::write(dir.join("song.ogg"), b"OggS-audio").unwrap();
    }

    /// Only files the index knows, and only as the index spells them.
    #[test]
    fn a_song_file_is_found_on_this_computer() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        song(&root, "Tester - One", "One");
        fs::write(tmp.path().join("private.txt"), "secret").unwrap();
        let host = host(&tmp.path().join("data"));
        host.set_path(&root).unwrap();
        let lib = host.current().unwrap();
        wait_scan(&lib);
        let find = |path: &str| {
            lib.with_conn(|c| query::file_path(c, 1, path).map_err(anyhow::Error::from))
                .unwrap()
        };
        let txt = find("Tester - One/song.txt").unwrap();
        assert!(txt.is_absolute() && txt.is_file(), "{}", txt.display());
        for other in [
            "../private.txt",
            "Tester - One/../../private.txt",
            "",
            "/etc/passwd",
            "Tester - One",
        ] {
            assert_eq!(find(other), None, "{other}");
        }
    }

    fn host(data: &Path) -> Arc<LibraryHost> {
        LibraryHost::open(&Config {
            data_dir: data.to_path_buf(),
            ..Default::default()
        })
        .unwrap()
    }

    fn wait_scan(lib: &Library) {
        let until = Instant::now() + Duration::from_secs(60);
        while lib.scan_status().running || lib.scan_status().last.is_none() {
            assert!(Instant::now() < until, "scan did not finish");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn song_id(lib: &Library, title: &str) -> String {
        lib.with_conn(|c| {
            c.query_row("SELECT song_id FROM songs WHERE title = ?", [title], |r| {
                r.get(0)
            })
            .map_err(anyhow::Error::from)
        })
        .unwrap()
    }

    fn queue_song(id: &str) -> QueueSong {
        QueueSong {
            id: id.into(),
            title: "t".into(),
            display_title: "t".into(),
            artist: "a".into(),
            display_artist: "a".into(),
            year: None,
            duet: false,
            has_cover: false,
            cover_version: None,
            tags: Vec::new(),
        }
    }

    /// X (slow scan) → Y: the switch cancels and awaits X's scan, and X's
    /// queue prune never runs against Y. A song only Y has stays queued.
    #[test]
    fn switch_cancels_the_previous_scan_and_its_prune() {
        let tmp = tempfile::tempdir().unwrap();
        let (x, y) = (tmp.path().join("X"), tmp.path().join("Y"));
        for i in 0..40 {
            song(&x, &format!("x{i}"), &format!("X song {i}"));
        }
        song(&y, "only", "Only in Y");
        let data = tmp.path().join("data");
        let h = host(&data);
        let q = Queue::open(&data, Limits::default());
        h.set_queue(Arc::clone(&q));

        // Learn Y's song id, then queue it.
        h.set_path(&y).unwrap();
        let ylib = h.current().unwrap();
        wait_scan(&ylib);
        let id = song_id(&ylib, "Only in Y");
        q.add(&Viewer::Host, queue_song(&id), None, None).unwrap();

        let xc = canonical(&x);
        hooks::set(&xc, hooks::Hook::SlowParse(Duration::from_millis(300)));
        h.set_path(&x).unwrap();
        let xlib = h.current().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(xlib.scan_status().running);
        let t = Instant::now();
        h.set_path(&y).unwrap();
        assert!(
            t.elapsed() < Duration::from_secs(10),
            "switch waited {:?}",
            t.elapsed()
        );
        assert!(!xlib.scan_status().running, "X's scan was awaited");
        assert_eq!(xlib.scan_status().last_error.as_deref(), Some(CANCELLED));
        hooks::clear(&xc);
        wait_scan(&h.current().unwrap());
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(q.song_ids(), vec![id], "Y's song stays queued");
        // The choice saved is the last one.
        assert_eq!(load_saved(&data), Some(canonical(&y)));
    }

    /// A → B → A while the first A instance is still alive: the same
    /// instance is used again, never two on one index file.
    #[test]
    fn switching_back_reuses_the_open_library() {
        let tmp = tempfile::tempdir().unwrap();
        let (a, b) = (tmp.path().join("A"), tmp.path().join("B"));
        song(&a, "s", "A song");
        song(&b, "s", "B song");
        let h = host(&tmp.path().join("data"));
        h.set_path(&a).unwrap();
        let a1 = h.current().unwrap();
        h.set_path(&b).unwrap();
        h.set_path(&a).unwrap();
        let a2 = h.current().unwrap();
        assert!(Arc::ptr_eq(&a1, &a2));
        // It was resumed after the cancel and scans normally.
        wait_scan(&a2);
        assert!(!a2.is_cancelled());
        assert!(a2.scan_status().last_error.is_none());
    }

    #[test]
    fn a_panicking_file_or_scan_does_not_wedge_the_library() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        song(&root, "good", "Good");
        song(&root, "bad", "Bad");
        let root = canonical(&root);
        let lib = Library::open(&tmp.path().join("i.sqlite"), std::slice::from_ref(&root)).unwrap();

        // One file panics in the parser: the scan goes on without it.
        hooks::set(&root, hooks::Hook::PanicParse("bad/song.txt".into()));
        let report = lib.scan_blocking().unwrap().unwrap();
        assert_eq!(report.parsed, 1);
        assert_eq!(report.unreadable, 1);
        hooks::clear(&root);

        // The whole scan panics: it ends with an error, not "running" forever.
        hooks::set(&root, hooks::Hook::PanicWalk);
        let err = lib.scan_blocking().unwrap_err();
        assert!(format!("{err:#}").contains("crashed"), "{err:#}");
        let st = lib.scan_status();
        assert!(!st.running);
        assert!(st.last_error.unwrap().contains("crashed"));
        hooks::clear(&root);

        // And the next scan works (the failed file is parsed again).
        let report = lib.scan_blocking().unwrap().unwrap();
        assert_eq!(report.unreadable, 0);
        assert!(!lib.scan_status().running);
    }

    #[test]
    fn whole_drives_and_files_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("f.txt");
        fs::write(&file, "x").unwrap();
        assert_eq!(check_root(&file).unwrap_err().code, "not_a_folder");
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        assert_eq!(check_root(Path::new(root)).unwrap_err().code, "too_broad");
        let h = host(&tmp.path().join("data"));
        assert_eq!(h.set_path(Path::new(root)).unwrap_err().code, "too_broad");
        // Nothing was saved.
        assert_eq!(load_saved(&tmp.path().join("data")), None);
    }

    /// The choice is saved only after the folder's index opened.
    #[test]
    fn a_folder_whose_index_cannot_open_is_not_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("A");
        song(&a, "s", "A song");
        let data = tmp.path().join("data");
        // A file where the index directory should be.
        fs::create_dir_all(&data).unwrap();
        fs::write(data.join(INDEX_DIR), "not a folder").unwrap();
        let h = host(&data);
        assert_eq!(h.set_path(&a).unwrap_err().code, "index");
        assert_eq!(load_saved(&data), None);
    }

    #[test]
    fn verbatim_paths_are_simplified() {
        assert_eq!(
            simplify_verbatim(r"\\?\C:\Songs\ABBA").as_deref(),
            Some(r"C:\Songs\ABBA")
        );
        assert_eq!(
            simplify_verbatim(r"\\?\UNC\nas\music").as_deref(),
            Some(r"\\nas\music")
        );
        assert_eq!(simplify_verbatim(r"C:\Songs"), None);
        assert_eq!(simplify_verbatim(r"\\?\C:\Songs\trailing."), None);
        assert_eq!(simplify_verbatim(r"\\?\C:\Songs\CON"), None);
        assert_eq!(simplify_verbatim(r"\\?\Volume{1234}\x"), None);
        let long = format!(r"\\?\C:\{}", "a".repeat(300));
        assert_eq!(simplify_verbatim(&long), None);
    }

    /// After a background scan the missing 256 px thumbnails are made; a
    /// cancelled library makes none.
    #[test]
    fn thumbnails_are_made_after_a_scan() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        for (i, name) in ["a", "b"].iter().enumerate() {
            let dir = root.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("song.txt"),
                format!(
                    "#TITLE:T{i}\n#ARTIST:A\n#MP3:s.ogg\n#COVER:c.png\n#BPM:100\n: 0 4 0 la\nE\n"
                ),
            )
            .unwrap();
            fs::write(dir.join("s.ogg"), b"OggS").unwrap();
            image::RgbImage::from_pixel(600, 600, image::Rgb([9, 99, 199]))
                .save(dir.join("c.png"))
                .unwrap();
        }
        let root = canonical(&root);
        let covers = tmp.path().join("covers");
        let lib = Library::open(&tmp.path().join("i.sqlite"), std::slice::from_ref(&root)).unwrap();
        lib.set_covers_dir(covers.clone());
        let count = || {
            fs::read_dir(&covers)
                .map(|d| {
                    d.filter(|e| {
                        e.as_ref()
                            .unwrap()
                            .file_name()
                            .to_string_lossy()
                            .ends_with(".jpg")
                    })
                    .count()
                })
                .unwrap_or(0)
        };

        lib.scan_blocking().unwrap();
        lib.cancel();
        lib.make_thumbnails();
        assert_eq!(count(), 0, "cancelled: no thumbnails");
        lib.resume();

        // While a song is sung the pass waits (like the loudness pass).
        let busy = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let b = Arc::clone(&busy);
        lib.set_busy_probe(move || b.load(std::sync::atomic::Ordering::SeqCst));
        assert!(lib.start_scan());
        let until = Instant::now() + Duration::from_secs(10);
        while !lib.scan_status().thumbnails.running {
            assert!(Instant::now() < until, "thumbnail pass not started");
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(400));
        let t = lib.scan_status().thumbnails;
        assert!(
            t.running && t.total == 2 && t.done == 0,
            "paused while busy: {t:?}"
        );
        assert_eq!(count(), 0, "paused while busy: no thumbnails");
        busy.store(false, std::sync::atomic::Ordering::SeqCst);

        let until = Instant::now() + Duration::from_secs(30);
        while count() < 2 {
            assert!(Instant::now() < until, "thumbnails not made");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(lib.wait_idle(Duration::from_secs(10)));
        let t = lib.scan_status().thumbnails;
        assert!(!t.running && t.total == 2 && t.done == 2, "{t:?}");
        // Served from the cache from now on: the same files.
        let path = root.join("a/c.png");
        let t = crate::api::thumbs::cover(&path, "image/png", 240, &covers);
        assert!(t.path.starts_with(&covers));
        assert!(!crate::api::thumbs::ensure(
            &path,
            "image/png",
            256,
            &covers
        ));
    }

    /// Linked song folders are scanned; a link back to an ancestor (a loop)
    /// is reported and not followed.
    #[cfg(unix)]
    #[test]
    fn symlinked_folders_are_followed_and_loops_end() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Songs");
        let elsewhere = tmp.path().join("Elsewhere");
        song(&root, "own", "Own");
        song(&elsewhere, "linked", "Linked");
        std::os::unix::fs::symlink(&elsewhere, root.join("other-drive")).unwrap();
        std::os::unix::fs::symlink(&root, root.join("own/loop")).unwrap();
        let root = canonical(&root);
        let lib = Library::open(&tmp.path().join("i.sqlite"), std::slice::from_ref(&root)).unwrap();
        let report = lib.scan_blocking().unwrap().unwrap();
        assert_eq!(report.parsed, 2, "{report:?}");
        assert!(report.unreadable >= 1, "the loop is reported: {report:?}");
    }
}
