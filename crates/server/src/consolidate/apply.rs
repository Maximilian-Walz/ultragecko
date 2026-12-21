//! `ultragecko library apply`: executes a plan into the destination.
//!
//! - The destination must be empty or absent; a destination holding the
//!   marker of the same plan is a resumed run.
//! - Files are copied by reading and writing (never linked or reflinked),
//!   hashed on the way and compared with the plan; a file is written under a
//!   temporary name and renamed when complete, then recorded in the journal
//!   (`<plan>/apply/journal.jsonl`). A re-run skips journaled files whose
//!   size and mtime still match, so apply is resumable and idempotent.
//! - Sources are only read. A source file whose size or mtime differs from
//!   the plan is not copied (re-run `plan`).
//! - A final verification pass checks every planned file and every chart
//!   and writes `<plan>/apply/apply-log.md` and `verify.json`.

use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::Instant,
};

use anyhow::bail;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ultragecko_core::song;

use super::{
    model::*,
    planner::{Log, read_plan},
    probe,
};

/// Marker file in the destination root (hidden, so the scanner ignores it).
pub const MARKER: &str = ".ultragecko-merge.json";

pub struct ApplyOptions {
    pub plan_dir: PathBuf,
    /// Copy losing duplicates to `duplicates_dir` (default `<plan>/_duplicates`).
    pub duplicates: bool,
    pub duplicates_dir: Option<PathBuf>,
    /// Keep originals of converted files in `originals_dir` (default `<plan>/_originals`).
    pub keep_originals: bool,
    pub originals_dir: Option<PathBuf>,
    /// Parallel ffmpeg processes.
    pub jobs: usize,
    /// Re-hash every file in the verification pass (else size only).
    pub verify_hash: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct JournalEntry {
    dest: String,
    size: u64,
    mtime_ns: i64,
    sha256: String,
}

/// Outcome of one song in the verification.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SongCheck {
    pub txt: String,
    pub playable: bool,
    pub problems: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ApplyReport {
    pub plan_id: String,
    pub dest: PathBuf,
    pub copied: usize,
    pub converted: usize,
    pub already_done: usize,
    pub failed: Vec<(String, String)>,
    pub duplicates_copied: usize,
    pub originals_kept: usize,
    pub verified_files: usize,
    pub verify_failures: Vec<(String, String)>,
    pub songs_playable: usize,
    pub songs_unplayable: Vec<SongCheck>,
    pub unexpected_files: Vec<String>,
    pub seconds: f64,
}

#[derive(Serialize, Deserialize)]
struct Marker {
    plan_id: String,
    created_at: i64,
}

struct Journal {
    done: HashMap<String, JournalEntry>,
    out: Mutex<File>,
}

impl Journal {
    fn open(path: &Path) -> anyhow::Result<Self> {
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        let mut done = HashMap::new();
        if let Ok(f) = File::open(path) {
            for line in BufReader::new(f).lines().map_while(Result::ok) {
                if let Ok(e) = serde_json::from_str::<JournalEntry>(&line) {
                    done.insert(e.dest.clone(), e);
                }
            }
        }
        let out = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?;
        Ok(Self {
            done,
            out: Mutex::new(out),
        })
    }

    fn is_done(&self, dest_root: &Path, rel: &str) -> bool {
        let Some(e) = self.done.get(rel) else {
            return false;
        };
        std::fs::metadata(dest_root.join(rel))
            .map(|m| probe::stamp_of(&m))
            .is_ok_and(|s| s.size == e.size && s.mtime_ns == e.mtime_ns)
    }

    fn record(&self, dest_root: &Path, rel: &str, sha256: &str) -> anyhow::Result<()> {
        let m = std::fs::metadata(dest_root.join(rel))?;
        let s = probe::stamp_of(&m);
        let e = JournalEntry {
            dest: rel.to_string(),
            size: s.size,
            mtime_ns: s.mtime_ns,
            sha256: sha256.to_string(),
        };
        let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
        writeln!(out, "{}", serde_json::to_string(&e)?)?;
        out.flush()?;
        Ok(())
    }
}

fn tmp_name(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map_or("file".into(), |n| n.to_string_lossy().into_owned());
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (name.clone(), String::new()),
    };
    path.with_file_name(format!(".{stem}.partial{ext}"))
}

/// Copies by reading and writing; returns (size, sha256).
fn copy_hashed(src: &Path, dst: &Path) -> std::io::Result<(u64, String)> {
    let mut r = File::open(src)?;
    let mut w = File::create(dst)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut n_total = 0u64;
    loop {
        let n = r.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        w.write_all(&buf[..n])?;
        n_total += n as u64;
    }
    w.flush()?;
    w.sync_all()?;
    Ok((n_total, hex::encode(h.finalize())))
}

fn set_mtime(path: &Path, mtime_ns: i64) {
    if mtime_ns <= 0 {
        return;
    }
    let t = std::time::UNIX_EPOCH + std::time::Duration::from_nanos(mtime_ns as u64);
    if let Ok(f) = File::options().write(true).open(path) {
        let _ = f.set_modified(t);
    }
}

fn check_source(pf: &PlannedFile) -> Result<(), String> {
    let (Some(src), Some(st)) = (&pf.src, &pf.src_stamp) else {
        return Ok(());
    };
    match std::fs::metadata(src) {
        Ok(m) if probe::stamp_of(&m) == *st => Ok(()),
        Ok(_) => Err(format!(
            "source {} changed since planning; re-run plan",
            src.display()
        )),
        Err(e) => Err(format!("source {}: {e}", src.display())),
    }
}

/// Runs one planned file. Returns Ok(true) if work was done.
fn run_file(
    plan_dir: &Path,
    dest: &Path,
    pf: &PlannedFile,
    journal: &Journal,
    originals: Option<&Path>,
) -> Result<bool, String> {
    if journal.is_done(dest, &pf.dest) {
        return Ok(false);
    }
    let target = dest.join(&pf.dest);
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    let tmp = tmp_name(&target);
    let result = (|| -> Result<String, String> {
        match &pf.action {
            Action::Copy => {
                check_source(pf)?;
                let src = pf.src.as_ref().ok_or("no source")?;
                let (size, sha) = copy_hashed(src, &tmp).map_err(|e| format!("copy: {e}"))?;
                if pf.size.is_some_and(|s| s != size)
                    || pf.sha256.as_ref().is_some_and(|h| *h != sha)
                {
                    return Err(format!(
                        "content of {} differs from the plan (size {size}); re-run plan",
                        src.display()
                    ));
                }
                crate::fsutil::rename_replacing(&tmp, &target)
                    .map_err(|e| format!("rename: {e}"))?;
                if let Some(st) = &pf.src_stamp {
                    set_mtime(&target, st.mtime_ns);
                }
                Ok(sha)
            }
            Action::Chart { chart } => {
                let bytes = std::fs::read(plan_dir.join(chart))
                    .map_err(|e| format!("read {chart}: {e}"))?;
                let sha = super::planner::sha_hex(&bytes);
                if pf.sha256.as_ref().is_some_and(|h| *h != sha) {
                    return Err(format!("{chart} was modified after planning"));
                }
                std::fs::write(&tmp, &bytes).map_err(|e| format!("write: {e}"))?;
                crate::fsutil::rename_replacing(&tmp, &target)
                    .map_err(|e| format!("rename: {e}"))?;
                Ok(sha)
            }
            Action::Convert {
                args, duration_s, ..
            } => {
                check_source(pf)?;
                let src = pf.src.as_ref().ok_or("no source")?;
                let args: Vec<String> = args
                    .iter()
                    .map(|a| match a.as_str() {
                        "{in}" => src.to_string_lossy().into_owned(),
                        "{out}" => tmp.to_string_lossy().into_owned(),
                        _ => a.clone(),
                    })
                    .collect();
                let out = Command::new("ffmpeg")
                    .args(&args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .output()
                    .map_err(|e| format!("cannot run ffmpeg: {e}"))?;
                if !out.status.success() {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!(
                        "ffmpeg failed: {}",
                        String::from_utf8_lossy(&out.stderr)
                            .lines()
                            .last()
                            .unwrap_or("")
                    ));
                }
                let f = probe::ffprobe(&tmp);
                if let Some(e) = f.error {
                    return Err(format!("converted file unreadable: {e}"));
                }
                if let (Some(a), Some(b)) = (duration_s, f.duration_s)
                    && (a - b).abs() > 1.0_f64.max(a * 0.01)
                {
                    return Err(format!(
                        "converted duration {b:.1} s differs from source {a:.1} s"
                    ));
                }
                if let Some(dir) = originals {
                    let o = dir.join(&pf.dest);
                    if let Some(d) = o.parent() {
                        let _ = std::fs::create_dir_all(d);
                    }
                    let keep = o.with_file_name(
                        src.file_name()
                            .map_or("original".into(), |n| n.to_string_lossy().into_owned()),
                    );
                    if !keep.exists() {
                        copy_hashed(src, &keep).map_err(|e| format!("keep original: {e}"))?;
                    }
                }
                crate::fsutil::rename_replacing(&tmp, &target)
                    .map_err(|e| format!("rename: {e}"))?;
                probe::hash_file(&target).map_err(|e| e.to_string())
            }
        }
    })();
    match result {
        Ok(sha) => {
            journal
                .record(dest, &pf.dest, &sha)
                .map_err(|e| e.to_string())?;
            Ok(true)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn prepare_dest(dest: &Path, plan: &Plan) -> anyhow::Result<()> {
    if dest.exists() {
        let mut entries = std::fs::read_dir(dest)?.flatten().map(|e| e.file_name());
        let non_empty = entries.next().is_some();
        let marker = dest.join(MARKER);
        if non_empty {
            let m: Option<Marker> = std::fs::read(&marker)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok());
            match m {
                Some(m) if m.plan_id == plan.id => return Ok(()),
                Some(m) => bail!(
                    "{} holds the result of another plan ({}); use an empty destination",
                    dest.display(),
                    m.plan_id
                ),
                None => bail!("destination {} is not empty", dest.display()),
            }
        }
    }
    std::fs::create_dir_all(dest)?;
    let m = Marker {
        plan_id: plan.id.clone(),
        created_at: crate::library::unix_now(),
    };
    std::fs::write(dest.join(MARKER), serde_json::to_vec_pretty(&m)?)?;
    Ok(())
}

/// Executes the plan.
pub fn apply(opts: &ApplyOptions, log: Log) -> anyhow::Result<ApplyReport> {
    let started = Instant::now();
    let plan_dir = std::path::absolute(&opts.plan_dir)?;
    let plan = read_plan(&plan_dir)?;
    let dest = plan.dest.clone();
    for s in &plan.sources {
        if dest.starts_with(&s.root) {
            bail!("destination is inside source {}", s.root.display());
        }
    }
    prepare_dest(&dest, &plan)?;
    let journal = Journal::open(&plan_dir.join("apply").join("journal.jsonl"))?;
    let originals = opts.keep_originals.then(|| {
        opts.originals_dir
            .clone()
            .unwrap_or_else(|| plan_dir.join("_originals"))
    });
    let mut report = ApplyReport {
        plan_id: plan.id.clone(),
        dest: dest.clone(),
        ..Default::default()
    };

    let (conv, copies): (Vec<&PlannedFile>, Vec<&PlannedFile>) = plan
        .files
        .iter()
        .partition(|f| matches!(f.action, Action::Convert { .. }));
    log(&format!("copying {} files", copies.len()));
    let failed = Mutex::new(Vec::new());
    let counts = Mutex::new((0usize, 0usize, 0usize));
    let copy_pool = rayon::ThreadPoolBuilder::new().num_threads(4).build()?;
    copy_pool.install(|| {
        copies
            .par_iter()
            .for_each(|pf| match run_file(&plan_dir, &dest, pf, &journal, None) {
                Ok(true) => counts.lock().unwrap_or_else(|e| e.into_inner()).0 += 1,
                Ok(false) => counts.lock().unwrap_or_else(|e| e.into_inner()).2 += 1,
                Err(e) => failed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push((pf.dest.clone(), e)),
            });
    });
    log(&format!(
        "converting {} files with {} ffmpeg process(es)",
        conv.len(),
        opts.jobs.max(1)
    ));
    let conv_pool = rayon::ThreadPoolBuilder::new()
        .num_threads(opts.jobs.max(1))
        .build()?;
    conv_pool.install(|| {
        conv.par_iter().for_each(|pf| {
            match run_file(&plan_dir, &dest, pf, &journal, originals.as_deref()) {
                Ok(true) => {
                    let mut c = counts.lock().unwrap_or_else(|e| e.into_inner());
                    c.1 += 1;
                    log(&format!("  converted {}", pf.dest));
                }
                Ok(false) => counts.lock().unwrap_or_else(|e| e.into_inner()).2 += 1,
                Err(e) => failed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push((pf.dest.clone(), e)),
            }
        });
    });
    let (copied, converted, done) = *counts.lock().unwrap_or_else(|e| e.into_inner());
    report.copied = copied;
    report.converted = converted;
    report.already_done = done;
    report.failed = failed.into_inner().unwrap_or_default();
    report.originals_kept = if originals.is_some() { converted } else { 0 };

    if opts.duplicates {
        let dir = opts
            .duplicates_dir
            .clone()
            .unwrap_or_else(|| plan_dir.join("_duplicates"));
        report.duplicates_copied = copy_duplicates(&plan, &dir, &mut report.failed)?;
    }

    log("verifying");
    verify(&plan, &dest, opts.verify_hash, &mut report);
    report.seconds = started.elapsed().as_secs_f64();
    let apply_dir = plan_dir.join("apply");
    std::fs::create_dir_all(&apply_dir)?;
    std::fs::write(
        apply_dir.join("verify.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    std::fs::write(apply_dir.join("apply-log.md"), render_log(&report))?;
    Ok(report)
}

/// Copies each losing duplicate (its chart and the media it references,
/// bit for bit) into `<dir>/<group> <name>/<origin> <n>/`.
fn copy_duplicates(
    plan: &Plan,
    dir: &Path,
    failed: &mut Vec<(String, String)>,
) -> anyhow::Result<usize> {
    let mut n = 0;
    for g in &plan.groups {
        let gdir = dir.join(format!(
            "{:05} {}",
            g.id,
            super::naming::safe_component(&g.name)
        ));
        for (i, l) in g.losers.iter().enumerate() {
            if l.relation == Relation::Identical {
                continue; // byte-identical to what the library got
            }
            let c = &plan.candidates[l.candidate];
            let sub = gdir.join(format!(
                "{} {}",
                super::naming::safe_component(&c.origin),
                i + 1
            ));
            std::fs::create_dir_all(&sub)?;
            let mut srcs: Vec<(PathBuf, u64)> = vec![(c.txt.clone(), c.stamp.size)];
            for m in &c.media {
                if let (Some(f), Some(s)) = (&m.file, m.size) {
                    srcs.push((f.clone(), s));
                }
            }
            let mut seen = HashSet::new();
            for (src, size) in srcs {
                if !seen.insert(src.clone()) {
                    continue;
                }
                let name = src
                    .file_name()
                    .map_or("file".into(), |x| x.to_string_lossy().into_owned());
                let target = sub.join(&name);
                if std::fs::metadata(&target).is_ok_and(|m| m.len() == size) {
                    continue;
                }
                let tmp = tmp_name(&target);
                match copy_hashed(&src, &tmp)
                    .and_then(|_| crate::fsutil::rename_replacing(&tmp, &target))
                {
                    Ok(()) => n += 1,
                    Err(e) => failed.push((target.display().to_string(), e.to_string())),
                }
            }
        }
    }
    Ok(n)
}

fn verify(plan: &Plan, dest: &Path, hash: bool, report: &mut ApplyReport) {
    let fails = Mutex::new(Vec::new());
    plan.files.par_iter().for_each(|pf| {
        let p = dest.join(&pf.dest);
        let fail = |m: String| {
            fails
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push((pf.dest.clone(), m))
        };
        let Ok(meta) = std::fs::metadata(&p) else {
            fail("missing".into());
            return;
        };
        if let Some(s) = pf.size
            && meta.len() != s
        {
            fail(format!("size {} instead of {s}", meta.len()));
            return;
        }
        if hash && let Some(h) = &pf.sha256 {
            match probe::hash_file(&p) {
                Ok(x) if x == *h => {}
                Ok(_) => fail("content differs from the plan".into()),
                Err(e) => fail(e.to_string()),
            }
        }
        if matches!(pf.action, Action::Convert { .. })
            && let Some(e) = probe::ffprobe(&p).error
        {
            fail(format!("converted file unreadable: {e}"));
        }
    });
    report.verify_failures = fails.into_inner().unwrap_or_default();
    report.verified_files = plan.files.len() - report.verify_failures.len();

    // Songs.
    let checks: Vec<SongCheck> = plan
        .songs
        .par_iter()
        .map(|s| {
            let mut problems = Vec::new();
            let path = dest.join(&s.txt);
            match std::fs::read(&path) {
                Err(e) => problems.push(format!("chart missing: {e}")),
                Ok(bytes) => {
                    let parsed = song::parse(&bytes);
                    for d in parsed.errors() {
                        problems.push(format!("chart error: {}", d.message));
                    }
                    let h = &parsed.song.headers;
                    let dir = path.parent().unwrap_or(dest);
                    match h.audio_file() {
                        None => problems.push("no audio header".into()),
                        Some(a) => {
                            let ap = dir.join(a);
                            if !ap.is_file() {
                                problems.push(format!("audio {a:?} not found"));
                            } else {
                                let f = probe::ffprobe(&ap);
                                if probe::audio_playability(&f) != Playability::Playable {
                                    problems.push(format!(
                                        "audio not playable: {}",
                                        f.error
                                            .unwrap_or_else(|| f.audio_codec.unwrap_or_default())
                                    ));
                                }
                            }
                        }
                    }
                    for (k, v) in [
                        ("video", &h.video),
                        ("cover", &h.cover),
                        ("background", &h.background),
                        ("vocals", &h.vocals),
                        ("instrumental", &h.instrumental),
                    ] {
                        if let Some(v) = v
                            && !dir.join(v).is_file()
                        {
                            problems.push(format!("{k} {v:?} not found"));
                        }
                    }
                }
            }
            SongCheck {
                txt: s.txt.clone(),
                playable: problems.is_empty(),
                problems,
            }
        })
        .collect();
    report.songs_playable = checks.iter().filter(|c| c.playable).count();
    report.songs_unplayable = checks.into_iter().filter(|c| !c.playable).collect();

    // Files in the destination that the plan does not know.
    let known: HashSet<&str> = plan.files.iter().map(|f| f.dest.as_str()).collect();
    for e in walkdir::WalkDir::new(dest)
        .into_iter()
        .filter_map(Result::ok)
    {
        if !e.file_type().is_file() {
            continue;
        }
        let Ok(rel) = e.path().strip_prefix(dest) else {
            continue;
        };
        let rel = rel.to_string_lossy().replace('\\', "/");
        if rel == MARKER || known.contains(rel.as_str()) {
            continue;
        }
        report.unexpected_files.push(rel);
    }
}

fn render_log(r: &ApplyReport) -> String {
    use std::fmt::Write as _;
    let mut o = String::new();
    let _ = writeln!(o, "# Apply log\n");
    let _ = writeln!(
        o,
        "Plan `{}` into `{}` in {:.0} s.\n",
        r.plan_id,
        r.dest.display(),
        r.seconds
    );
    let _ = writeln!(o, "- copied/written: {}", r.copied);
    let _ = writeln!(o, "- converted: {}", r.converted);
    let _ = writeln!(o, "- already done by an earlier run: {}", r.already_done);
    let _ = writeln!(
        o,
        "- losing duplicates copied to _duplicates: {}",
        r.duplicates_copied
    );
    let _ = writeln!(o, "- originals kept: {}", r.originals_kept);
    let _ = writeln!(o, "- failed: {}", r.failed.len());
    for (d, e) in &r.failed {
        let _ = writeln!(o, "  - `{d}`: {e}");
    }
    let _ = writeln!(o, "\n## Verification\n");
    let _ = writeln!(o, "- files as planned: {}", r.verified_files);
    let _ = writeln!(o, "- file problems: {}", r.verify_failures.len());
    for (d, e) in &r.verify_failures {
        let _ = writeln!(o, "  - `{d}`: {e}");
    }
    let _ = writeln!(o, "- playable songs: {}", r.songs_playable);
    let _ = writeln!(o, "- songs not playable: {}", r.songs_unplayable.len());
    for s in &r.songs_unplayable {
        let _ = writeln!(o, "  - `{}`: {}", s.txt, s.problems.join("; "));
    }
    let _ = writeln!(o, "- files not in the plan: {}", r.unexpected_files.len());
    for f in &r.unexpected_files {
        let _ = writeln!(o, "  - `{f}`");
    }
    o
}
