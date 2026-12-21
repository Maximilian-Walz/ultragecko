//! Song library index.
//!
//! Song folders under one or more library roots are scanned into a SQLite
//! database (the index). The index is a cache: it can be deleted at any time
//! and is rebuilt by the next scan. Rescans are incremental: `.txt` files
//! whose size and mtime did not change are not read again, but their media
//! references are re-resolved against the fresh directory listings, so a
//! cover added later shows up after the next scan.
//!
//! Concurrency: the scanner writes on its own connection while API queries
//! read from a small pool of connections (WAL mode), so the server answers
//! from the previous index state while a scan runs. New songs become visible
//! batch by batch during long scans.

mod convert;
pub(crate) mod media;
pub mod probe;
pub mod query;
pub mod scan;
mod schema;
pub mod text;

use std::{
    panic::AssertUnwindSafe,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::Context;
use rusqlite::Connection;

pub use media::MediaKind;
pub use query::{DiagnosticGroup, MediaFile, QueryError, ScanSummary};

use crate::api::types::{ScanReport, ScanStatus};

/// Width of the thumbnails made after a scan: the song-select tiles
/// (`api.coverUrl` asks for 240 CSS px, snapped up to this).
pub const TILE_THUMB_WIDTH: u32 = 256;

/// Scan phases reported in [`ScanStatus::phase`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Phase {
    Idle,
    Walking,
    Parsing,
    Writing,
    Finishing,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Walking => "walking",
            Self::Parsing => "parsing",
            Self::Writing => "writing",
            Self::Finishing => "finishing",
        }
    }
}

/// Live progress of the running scan.
#[derive(Default)]
pub(crate) struct Progress {
    pub files_found: AtomicU64,
    pub to_parse: AtomicU64,
    pub parsed: AtomicU64,
}

struct StatusInner {
    phase: Phase,
    started_at: Option<i64>,
    last: Option<ScanReport>,
    last_error: Option<String>,
}

/// The song library: index location, library roots, connection pool and scanner state.
pub struct Library {
    db_path: PathBuf,
    roots: Vec<PathBuf>,
    pool: Mutex<Vec<Connection>>,
    running: AtomicBool,
    /// Set by [`Library::cancel`]: the running scan and thumbnail pass stop
    /// at their next check.
    cancelled: AtomicBool,
    /// A background thumbnail pass is running.
    thumbs_running: AtomicBool,
    /// Cover thumbnail cache; set by the library host. Without it no
    /// thumbnails are made after scans.
    covers_dir: OnceLock<PathBuf>,
    progress: Progress,
    status: Mutex<StatusInner>,
}

/// Resets a flag when dropped, also when the scan panics.
struct ClearOnDrop<'a>(&'a AtomicBool);

impl Drop for ClearOnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Error of a scan stopped by [`Library::cancel`].
pub const CANCELLED: &str = "scan cancelled";

impl Library {
    /// Opens (creating if needed) the index at `db_path`.
    ///
    /// `roots` are the library directories to scan. If empty, the roots
    /// stored in the index by earlier runs are used. Otherwise they replace
    /// the stored roots at the next scan, and songs of roots that are no
    /// longer listed are dropped then.
    pub fn open(db_path: &Path, roots: &[PathBuf]) -> anyhow::Result<Arc<Self>> {
        if let Some(dir) = db_path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("create index directory {}", dir.display()))?;
        }
        let conn = schema::open(db_path)?;
        let roots = if roots.is_empty() {
            schema::stored_roots(&conn)?
        } else {
            roots
                .iter()
                .map(|r| std::path::absolute(r).unwrap_or_else(|_| r.clone()))
                .collect()
        };
        Ok(Arc::new(Self {
            db_path: db_path.to_path_buf(),
            roots,
            pool: Mutex::new(vec![conn]),
            running: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            thumbs_running: AtomicBool::new(false),
            covers_dir: OnceLock::new(),
            progress: Progress::default(),
            status: Mutex::new(StatusInner {
                phase: Phase::Idle,
                started_at: None,
                last: None,
                last_error: None,
            }),
        }))
    }

    /// The library roots this instance scans (absolute paths).
    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// Location of the index database.
    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Runs `f` with a pooled read connection. Blocking; call from
    /// `spawn_blocking` in async code.
    pub fn with_conn<T, E: From<anyhow::Error>>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, E>,
    ) -> Result<T, E> {
        let pooled = self.pool.lock().unwrap_or_else(|e| e.into_inner()).pop();
        let conn = match pooled {
            Some(c) => c,
            None => schema::open(&self.db_path)?,
        };
        let result = f(&conn);
        let mut pool = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        if pool.len() < 8 {
            pool.push(conn);
        }
        result
    }

    /// Scans all roots now, on the calling thread. Returns `Ok(None)` if
    /// another scan is already running. A panic while scanning ends the scan
    /// with an error; the library can be scanned again afterwards.
    pub fn scan_blocking(&self) -> anyhow::Result<Option<ScanReport>> {
        if !self.claim_scan() {
            return Ok(None);
        }
        self.scan_claimed().map(Some)
    }

    /// Marks a scan as running (and resets its progress), unless one is
    /// running already. Done on the caller's thread, so that a scan started
    /// in the background shows as running as soon as it was started.
    fn claim_scan(&self) -> bool {
        if self.running.swap(true, Ordering::SeqCst) {
            return false;
        }
        self.progress.files_found.store(0, Ordering::Relaxed);
        self.progress.to_parse.store(0, Ordering::Relaxed);
        self.progress.parsed.store(0, Ordering::Relaxed);
        let mut s = self.lock_status();
        s.started_at = Some(unix_now());
        s.phase = Phase::Walking;
        true
    }

    /// The scan after [`Library::claim_scan`]; clears the running flag.
    fn scan_claimed(&self) -> anyhow::Result<ScanReport> {
        let _running = ClearOnDrop(&self.running);
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
            schema::open(&self.db_path).and_then(|mut conn| scan::run(&mut conn, &self.roots, self))
        }))
        .unwrap_or_else(|panic| {
            let what = panic
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_default();
            Err(anyhow::anyhow!("the scan crashed: {what}"))
        });
        {
            let mut s = self.lock_status();
            s.phase = Phase::Idle;
            match &result {
                Ok(report) => {
                    s.last = Some(report.clone());
                    s.last_error = None;
                }
                Err(e) => s.last_error = Some(format!("{e:#}")),
            }
        }
        result
    }

    /// Starts a scan on a background thread. Returns `false` if one is already running.
    pub fn start_scan(self: &Arc<Self>) -> bool {
        self.start_scan_then(|_| {})
    }

    /// [`Library::start_scan`], then runs `then` on the scan thread when the
    /// scan has ended (also after a failed scan; not if none was started or
    /// it was cancelled). Afterwards, if a cover cache is set, makes the
    /// missing tile thumbnails in the background ([`Library::make_thumbnails`]).
    pub fn start_scan_then(self: &Arc<Self>, then: impl FnOnce(&Library) + Send + 'static) -> bool {
        // Claimed here, not on the scan thread: a status request right after
        // this returns must see the scan running, not the previous report.
        if !self.claim_scan() {
            return false;
        }
        let lib = Arc::clone(self);
        let spawned = std::thread::Builder::new()
            .name("library-scan".into())
            .spawn(move || {
                log_scan(lib.scan_claimed().map(Some));
                if !lib.is_cancelled() {
                    then(&lib);
                    lib.make_thumbnails();
                }
            });
        if spawned.is_err() {
            self.lock_status().phase = Phase::Idle;
            self.running.store(false, Ordering::SeqCst);
            return false;
        }
        true
    }

    /// Stops the running scan and thumbnail pass at their next check (used
    /// when switching libraries and on shutdown). Stays in effect until
    /// [`Library::resume`].
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    /// Allows scans again after [`Library::cancel`].
    pub fn resume(&self) {
        self.cancelled.store(false, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// Waits until no scan or thumbnail pass runs, at most `timeout`; `true`
    /// if idle.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let until = Instant::now() + timeout;
        loop {
            if !self.running.load(Ordering::SeqCst) && !self.thumbs_running.load(Ordering::SeqCst) {
                return true;
            }
            if Instant::now() >= until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Where cover thumbnails of this library are cached.
    pub fn covers_dir(&self) -> PathBuf {
        self.covers_dir
            .get()
            .cloned()
            .unwrap_or_else(|| self.db_path.with_extension("covers"))
    }

    /// Sets the cover thumbnail cache and enables the thumbnail pass after
    /// background scans. Only the first call has an effect.
    pub fn set_covers_dir(&self, dir: PathBuf) {
        let _ = self.covers_dir.set(dir);
    }

    /// Makes the song-select tile thumbnail of every cover that has none yet,
    /// at low priority: one cover at a time, idling as long as each one took,
    /// stopping on [`Library::cancel`]. Requests never wait for it (they make
    /// a missing thumbnail themselves). Blocking; no-op without a cover cache
    /// or while another pass runs.
    pub fn make_thumbnails(&self) {
        let Some(dir) = self.covers_dir.get().cloned() else {
            return;
        };
        if self.thumbs_running.swap(true, Ordering::SeqCst) {
            return;
        }
        let _running = ClearOnDrop(&self.thumbs_running);
        let covers = match self.with_conn(query::cover_files) {
            Ok(c) => c,
            Err(e) => {
                tracing::warn!("listing covers for thumbnails: {e:#}");
                return;
            }
        };
        let started = Instant::now();
        let mut made = 0usize;
        for (path, content_type) in covers {
            if self.is_cancelled() {
                tracing::debug!(made, "thumbnail pass cancelled");
                return;
            }
            let t = Instant::now();
            let outcome = std::panic::catch_unwind(AssertUnwindSafe(|| {
                crate::api::thumbs::ensure(&path, &content_type, TILE_THUMB_WIDTH, &dir)
            }));
            if matches!(outcome, Ok(true)) {
                made += 1;
                // Low priority: at most half of one core.
                std::thread::sleep(t.elapsed().min(Duration::from_millis(200)));
            }
        }
        if made > 0 {
            tracing::info!(
                made,
                ms = started.elapsed().as_millis() as u64,
                "cover thumbnails made"
            );
        }
    }

    /// Current scanner state.
    pub fn scan_status(&self) -> ScanStatus {
        let s = self.lock_status();
        ScanStatus {
            running: self.running.load(Ordering::SeqCst),
            phase: s.phase.as_str().to_string(),
            started_at: s.started_at,
            files_found: self.progress.files_found.load(Ordering::Relaxed),
            to_parse: self.progress.to_parse.load(Ordering::Relaxed),
            parsed: self.progress.parsed.load(Ordering::Relaxed),
            last: s.last.clone(),
            last_error: s.last_error.clone(),
        }
    }

    pub(crate) fn set_phase(&self, phase: Phase) {
        self.lock_status().phase = phase;
    }

    pub(crate) fn progress(&self) -> &Progress {
        &self.progress
    }

    fn lock_status(&self) -> std::sync::MutexGuard<'_, StatusInner> {
        self.status.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn log_scan(result: anyhow::Result<Option<ScanReport>>) {
    match result {
        Ok(Some(r)) => tracing::info!(
            files = r.txt_files,
            parsed = r.parsed,
            unchanged = r.unchanged,
            removed = r.removed,
            ms = r.duration_ms,
            "library scan finished"
        ),
        Ok(None) => {}
        Err(e) => tracing::error!("library scan failed: {e:#}"),
    }
}

pub(crate) fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}
