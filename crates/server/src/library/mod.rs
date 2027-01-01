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
pub mod loudness;
pub(crate) mod media;
pub mod probe;
pub mod query;
pub mod scan;
mod schema;
pub mod tags;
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

use crate::api::types::{LoudnessPass, ScanReport, ScanStatus, ThumbnailPass};

/// Threads of the loudness pass: a quarter of the logical CPUs, 1 to 3. Each
/// decodes one file at a time at low priority (`docs/performance.md`: the
/// pass over 1,361 songs).
fn loudness_threads() -> usize {
    std::thread::available_parallelism().map_or(1, |n| (n.get() / 4).clamp(1, 3))
}
/// While a song is being sung the loudness pass waits, checking this often.
const BUSY_POLL: Duration = Duration::from_millis(500);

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
    /// Covers the running (or last) thumbnail pass looks at, and of those
    /// done so far.
    thumbs_total: AtomicU64,
    thumbs_done: AtomicU64,
    /// Cover thumbnail cache; set by the library host. Without it no
    /// thumbnails are made after scans.
    covers_dir: OnceLock<PathBuf>,
    progress: Progress,
    status: Mutex<StatusInner>,
    /// A loudness pass is running.
    loudness_running: AtomicBool,
    /// Another loudness pass was asked for while one ran: it runs again.
    loudness_again: AtomicBool,
    loudness_total: AtomicU64,
    loudness_done: AtomicU64,
    /// Whether the game is busy (a song is being sung); the loudness and
    /// thumbnail passes wait meanwhile. Set by the library host.
    busy: OnceLock<Box<dyn Fn() -> bool + Send + Sync>>,
}

/// An audio file the loudness pass measures.
struct LoudnessJob {
    library_id: i64,
    root: PathBuf,
    rel: String,
    probe_key: String,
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
            thumbs_total: AtomicU64::new(0),
            thumbs_done: AtomicU64::new(0),
            covers_dir: OnceLock::new(),
            progress: Progress::default(),
            status: Mutex::new(StatusInner {
                phase: Phase::Idle,
                started_at: None,
                last: None,
                last_error: None,
            }),
            loudness_running: AtomicBool::new(false),
            loudness_again: AtomicBool::new(false),
            loudness_total: AtomicU64::new(0),
            loudness_done: AtomicU64::new(0),
            busy: OnceLock::new(),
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
    /// it was cancelled). Afterwards starts the loudness pass
    /// ([`Library::measure_loudness`], on threads of its own) and, if a cover
    /// cache is set, makes the missing tile thumbnails
    /// ([`Library::make_thumbnails`]).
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
                    lib.start_loudness_pass();
                    // Like the loudness pass: low priority. This thread ends after it.
                    loudness::lower_thread_priority();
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

    /// Stops the running scan, thumbnail and loudness passes at their next check (used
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

    /// Waits until no scan, thumbnail or loudness pass runs, at most `timeout`; `true`
    /// if idle.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let until = Instant::now() + timeout;
        loop {
            if !self.running.load(Ordering::SeqCst)
                && !self.thumbs_running.load(Ordering::SeqCst)
                && !self.loudness_running.load(Ordering::SeqCst)
            {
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
    /// waiting while the game is busy (see [`Library::set_busy_probe`]) and
    /// stopping on [`Library::cancel`]. Requests never wait for it (they make
    /// a missing thumbnail themselves). Blocking; no-op without a cover cache
    /// or while another pass runs. After a background scan it runs on the
    /// scan thread at lowered priority ([`loudness::lower_thread_priority`]).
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
        self.thumbs_total
            .store(covers.len() as u64, Ordering::Relaxed);
        self.thumbs_done.store(0, Ordering::Relaxed);
        let started = Instant::now();
        let mut made = 0usize;
        for (path, content_type) in covers {
            // Pauses while a song is sung (decoding covers would compete with it).
            if !self.keep_measuring() {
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
            self.thumbs_done.fetch_add(1, Ordering::Relaxed);
        }
        if made > 0 {
            loudness::release_free_memory();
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
            loudness: LoudnessPass {
                running: self.loudness_running.load(Ordering::SeqCst),
                total: self.loudness_total.load(Ordering::Relaxed),
                done: self.loudness_done.load(Ordering::Relaxed),
            },
            thumbnails: ThumbnailPass {
                running: self.thumbs_running.load(Ordering::SeqCst),
                total: self.thumbs_total.load(Ordering::Relaxed),
                done: self.thumbs_done.load(Ordering::Relaxed),
            },
        }
    }

    /// Tells the loudness and thumbnail passes when the game is busy (a song
    /// is being sung): they then wait. Only the first call has an effect.
    pub fn set_busy_probe(&self, busy: impl Fn() -> bool + Send + Sync + 'static) {
        let _ = self.busy.set(Box::new(busy));
    }

    /// [`Library::measure_loudness`] on a thread of its own.
    pub fn start_loudness_pass(self: &Arc<Self>) {
        let lib = Arc::clone(self);
        let spawned = std::thread::Builder::new()
            .name("library-loudness".into())
            .spawn(move || lib.measure_loudness());
        if let Err(e) = spawned {
            tracing::warn!("cannot start the loudness pass: {e}");
        }
    }

    /// Measures the loudness ([`loudness::measure`]) of every resolved audio
    /// file that was not measured at its current size and mtime, on
    /// [`loudness_threads`] low-priority threads, writing each result as it
    /// comes. Waits while the game is busy (see
    /// [`Library::set_busy_probe`]) and stops on [`Library::cancel`].
    /// Blocking. If a pass is already running, it runs once more when done
    /// instead (the scan that asked may have found new files).
    pub fn measure_loudness(&self) {
        self.loudness_again.store(true, Ordering::SeqCst);
        loop {
            if self.loudness_running.swap(true, Ordering::SeqCst) {
                return; // the running pass sees `loudness_again`
            }
            {
                let _running = ClearOnDrop(&self.loudness_running);
                while self.loudness_again.swap(false, Ordering::SeqCst) && !self.is_cancelled() {
                    self.loudness_pass();
                }
            }
            // Asked again between the last check and clearing the flag?
            if !self.loudness_again.load(Ordering::SeqCst) || self.is_cancelled() {
                return;
            }
        }
    }

    fn loudness_pass(&self) {
        let jobs = match self.with_conn(loudness_jobs) {
            Ok(j) => j,
            Err(e) => {
                tracing::warn!("listing audio files for the loudness pass: {e:#}");
                return;
            }
        };
        self.loudness_total
            .store(jobs.len() as u64, Ordering::Relaxed);
        self.loudness_done.store(0, Ordering::Relaxed);
        if jobs.is_empty() {
            return;
        }
        let started = Instant::now();
        let next = AtomicU64::new(0);
        let counts: Mutex<std::collections::BTreeMap<&'static str, u64>> = Mutex::default();
        std::thread::scope(|scope| {
            for _ in 0..loudness_threads().min(jobs.len()) {
                scope.spawn(|| {
                    loudness::lower_thread_priority();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed) as usize;
                        let Some(job) = jobs.get(i) else { break };
                        if !self.keep_measuring() {
                            break;
                        }
                        let outcome = self.measure_job(job);
                        if outcome == loudness::Outcome::Stopped {
                            break;
                        }
                        *counts
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .entry(outcome.note().unwrap_or("measured"))
                            .or_default() += 1;
                        self.loudness_done.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
        });
        loudness::release_free_memory();
        tracing::info!(
            files = jobs.len(),
            outcomes = ?counts.into_inner().unwrap_or_else(|e| e.into_inner()),
            ms = started.elapsed().as_millis() as u64,
            cancelled = self.is_cancelled(),
            "loudness pass finished"
        );
    }

    /// Measures one file and records the result.
    fn measure_job(&self, job: &LoudnessJob) -> loudness::Outcome {
        let path = job.root.join(&job.rel);
        // Changed since the scan sniffed it: the next scan probes it again
        // (and clears its loudness), the next pass measures it then.
        if scan::file_stamp(&path).as_deref() != Some(job.probe_key.as_str()) {
            return loudness::Outcome::Failed("changed since the scan".into());
        }
        let outcome = std::panic::catch_unwind(AssertUnwindSafe(|| {
            loudness::measure(&path, &mut || self.keep_measuring())
        }))
        .unwrap_or_else(|_| loudness::Outcome::Failed("the decoder crashed on this file".into()));
        match &outcome {
            loudness::Outcome::Stopped => return outcome,
            loudness::Outcome::Unsupported(why) | loudness::Outcome::Failed(why) => {
                tracing::debug!(path = %path.display(), "loudness not measured: {why}");
            }
            _ => {}
        }
        let (lufs, peak, audio_ms) = match &outcome {
            loudness::Outcome::Measured(l) => (Some(l.lufs), Some(l.peak_db), l.audio_ms),
            _ => (None, None, None),
        };
        let written = self.with_conn(|conn| -> anyhow::Result<usize> {
            Ok(conn
                .prepare_cached(
                    "UPDATE media SET loudness_lufs = ?1, loudness_peak_db = ?2, loudness_key = ?3,
                     loudness_note = ?4, audio_ms = ?7
                     WHERE kind = 'audio' AND resolved = ?5 AND probe_key = ?3
                       AND song_rowid IN (SELECT rowid FROM songs WHERE library_id = ?6)",
                )?
                .execute(rusqlite::params![
                    lufs,
                    peak,
                    job.probe_key,
                    outcome.note(),
                    job.rel,
                    job.library_id,
                    audio_ms
                ])?)
        });
        if let Err(e) = written {
            tracing::warn!("recording loudness: {e:#}");
        }
        outcome
    }

    /// Waits while the game is busy; `false` once the pass should stop. Used
    /// by the loudness and thumbnail passes.
    fn keep_measuring(&self) -> bool {
        while !self.is_cancelled() && self.busy.get().is_some_and(|busy| busy()) {
            std::thread::sleep(BUSY_POLL);
        }
        !self.is_cancelled()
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

/// Audio files whose loudness was not measured at their current stamp:
/// one per file (songs sharing a file share the measurement), listed songs
/// first. Files the game cannot play (MPEG Layer I/II) are skipped.
fn loudness_jobs(conn: &Connection) -> anyhow::Result<Vec<LoudnessJob>> {
    let mut stmt = conn.prepare(
        "SELECT s.library_id, l.path, m.resolved, m.probe_key, max(s.is_primary) AS p, min(s.rowid) AS r
         FROM media m JOIN songs s ON s.rowid = m.song_rowid JOIN libraries l ON l.id = s.library_id
         WHERE m.kind = 'audio' AND m.resolved IS NOT NULL AND m.probe_key IS NOT NULL
           AND m.loudness_key IS NOT m.probe_key AND l.available
           AND (m.codec IS NULL OR m.codec NOT IN ('mp1', 'mp2'))
         GROUP BY s.library_id, m.resolved, m.probe_key
         ORDER BY p DESC, r",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(LoudnessJob {
            library_id: r.get(0)?,
            root: PathBuf::from(r.get::<_, String>(1)?),
            rel: r.get(2)?,
            probe_key: r.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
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

#[cfg(test)]
mod tests {
    use std::{fs, sync::atomic::AtomicBool};

    use super::*;
    use crate::library::loudness::tests::{sine, write_wav};

    /// A library of `levels.len()` songs whose audio is a stereo sine of
    /// the given peak level (dBFS), 3 s each.
    fn library(dir: &Path, levels: &[f64]) -> (PathBuf, Arc<Library>) {
        let root = dir.join("Songs");
        for (i, level) in levels.iter().enumerate() {
            let song = root.join(format!("s{i}"));
            fs::create_dir_all(&song).unwrap();
            fs::write(
                song.join("song.txt"),
                format!("#TITLE:T{i}\n#ARTIST:A\n#MP3:a.wav\n#BPM:100\n: 0 4 0 la\nE\n"),
            )
            .unwrap();
            let amp = 10f64.powf(level / 20.0);
            write_wav(
                &song.join("a.wav"),
                44_100,
                2,
                &sine(44_100, 2, 997.0, amp, 3.0),
            );
        }
        let root = fs::canonicalize(&root).unwrap();
        let lib = Library::open(&dir.join("i.sqlite"), std::slice::from_ref(&root)).unwrap();
        (root, lib)
    }

    fn loudness_of(lib: &Library) -> Vec<(String, Option<f64>, Option<f64>)> {
        lib.with_conn(|c| -> anyhow::Result<_> {
            let mut s = c.prepare(
                "SELECT m.resolved, m.loudness_lufs, m.loudness_peak_db FROM media m
                 WHERE m.kind = 'audio' ORDER BY m.resolved",
            )?;
            Ok(s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<_, _>>()?)
        })
        .unwrap()
    }

    /// The pass measures every file, is incremental, re-measures a changed
    /// file after the next scan, and the listing carries the result.
    #[test]
    fn loudness_pass_is_incremental() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, lib) = library(tmp.path(), &[-20.0, -8.0]);
        lib.scan_blocking().unwrap();
        lib.measure_loudness();
        let got = loudness_of(&lib);
        assert_eq!(got.len(), 2);
        assert!((got[0].1.unwrap() + 20.0).abs() < 0.1, "{got:?}");
        assert!((got[1].1.unwrap() + 8.0).abs() < 0.1, "{got:?}");
        assert!((got[1].2.unwrap() + 8.0).abs() < 0.2, "{got:?}");
        let status = lib.scan_status().loudness;
        assert_eq!((status.running, status.total, status.done), (false, 2, 2));

        // Nothing new: nothing measured.
        lib.scan_blocking().unwrap();
        lib.measure_loudness();
        assert_eq!(lib.scan_status().loudness.total, 0);

        // A replaced audio file: cleared by the scan, measured again.
        write_wav(
            &root.join("s0/a.wav"),
            44_100,
            2,
            &sine(44_100, 2, 997.0, 0.05, 4.0),
        );
        lib.scan_blocking().unwrap();
        assert_eq!(loudness_of(&lib)[0].1, None, "stale value cleared");
        lib.measure_loudness();
        assert_eq!(lib.scan_status().loudness.total, 1);
        let l = loudness_of(&lib)[0].1.unwrap();
        assert!((l - 20.0 * 0.05f64.log10()).abs() < 0.1, "{l}");

        // The listing carries it.
        let page = lib
            .with_conn(|c| query::list_songs(c, &Default::default()))
            .unwrap();
        assert!(
            page.items
                .iter()
                .all(|s| s.loudness_lufs.is_some() && s.peak_db.is_some())
        );
    }

    /// Notes that go on after the music has ended are found once its length is known.
    #[test]
    fn notes_after_the_end_of_the_audio_are_a_fault() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, lib) = library(tmp.path(), &[-20.0, -20.0]);
        // 3 s of music; the last note ends after 16 beats of 150 ms at 100 BPM, or after 60.
        for (i, last) in [(0, 12), (1, 56)] {
            fs::write(
                root.join(format!("s{i}/song.txt")),
                format!("#TITLE:T{i}\n#ARTIST:A\n#MP3:a.wav\n#BPM:100\n: 0 4 0 la\n- 6\n: {last} 4 0 la\nE\n"),
            )
            .unwrap();
        }
        let faults = || {
            let q = crate::api::types::ProblemQuery {
                filter: Some("warnings".into()),
                ..Default::default()
            };
            let got = lib.with_conn(|c| query::problems(c, &q)).unwrap();
            got.page
                .items
                .into_iter()
                .map(|p| (p.title, p.cut_short_ms.map(|ms| ms.round())))
                .collect::<Vec<_>>()
        };
        lib.scan_blocking().unwrap();
        assert_eq!(faults(), []);
        lib.measure_loudness();
        assert_eq!(faults(), [("T1".to_string(), Some(6000.0))]);
    }

    /// A cancelled library measures nothing; a busy game pauses the pass
    /// until it is no longer busy.
    #[test]
    fn loudness_pass_cancels_and_pauses() {
        let tmp = tempfile::tempdir().unwrap();
        let (_root, lib) = library(tmp.path(), &[-20.0, -10.0, -15.0]);
        lib.scan_blocking().unwrap();
        lib.cancel();
        lib.measure_loudness();
        assert!(loudness_of(&lib).iter().all(|r| r.1.is_none()));
        lib.resume();

        let busy = Arc::new(AtomicBool::new(true));
        let b = Arc::clone(&busy);
        lib.set_busy_probe(move || b.load(Ordering::SeqCst));
        lib.start_loudness_pass();
        std::thread::sleep(Duration::from_millis(600));
        let s = lib.scan_status().loudness;
        assert!(s.running && s.done == 0, "paused while busy: {s:?}");
        busy.store(false, Ordering::SeqCst);
        assert!(lib.wait_idle(Duration::from_secs(30)));
        assert!(loudness_of(&lib).iter().all(|r| r.1.is_some()));

        // Cancelling a paused pass ends it.
        lib.with_conn(|c| -> anyhow::Result<()> {
            c.execute_batch("UPDATE media SET loudness_key = NULL")?;
            Ok(())
        })
        .unwrap();
        busy.store(true, Ordering::SeqCst);
        lib.start_loudness_pass();
        std::thread::sleep(Duration::from_millis(200));
        lib.cancel();
        assert!(lib.wait_idle(Duration::from_secs(5)), "the pass stopped");
    }

    /// A rescan while another connection keeps writing (the loudness pass records each file
    /// as it is measured, right after a scan) succeeds and indexes the new songs: its
    /// transactions take the write lock when they begin, so the busy timeout applies,
    /// instead of failing at once with "database is locked" when a read snapshot goes stale.
    #[test]
    fn rescan_while_another_connection_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, lib) = library(tmp.path(), &[-20.0; 4]);
        lib.scan_blocking().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let writer = {
            let stop = Arc::clone(&stop);
            let db = tmp.path().join("i.sqlite");
            std::thread::spawn(move || {
                let conn = schema::open(&db).unwrap();
                while !stop.load(Ordering::SeqCst) {
                    conn.execute(
                        "UPDATE media SET loudness_note = 'x' WHERE kind = 'audio'",
                        [],
                    )
                    .unwrap();
                }
            })
        };
        for i in 0..20 {
            let song = root.join(format!("new{i}"));
            fs::create_dir_all(&song).unwrap();
            fs::write(
                song.join("song.txt"),
                format!("#TITLE:N{i}\n#ARTIST:A\n#MP3:a.wav\n#BPM:100\n: 0 4 0 la\nE\n"),
            )
            .unwrap();
            fs::copy(root.join("s0/a.wav"), song.join("a.wav")).unwrap();
            let report = lib.scan_blocking();
            assert!(
                matches!(report, Ok(Some(_))),
                "rescan {i}: {:?}",
                report.map_err(|e| format!("{e:#}"))
            );
            let total = lib
                .with_conn(|c| query::list_songs(c, &Default::default()))
                .unwrap()
                .total;
            assert_eq!(total, 5 + i as u64, "rescan {i}: the new song is listed");
        }
        stop.store(true, Ordering::SeqCst);
        writer.join().unwrap();
    }
}
