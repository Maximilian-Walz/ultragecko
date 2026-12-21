//! `ultragecko library plan`: inventory of the sources, duplicate grouping,
//! winner selection, fixes, naming and conversions. Writes nothing to the
//! destination; everything goes into the plan directory.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::Instant,
};

use anyhow::{Context, bail};
use rayon::prelude::*;
use ultragecko_core::song::{self, Severity, TimeUnits};

use super::{
    doctor::{self, ChartEdit, MediaChange},
    identity::{self, NameKey},
    model::*,
    mojibake, naming,
    probe::{self, Cache},
};
use crate::library::{
    MediaKind,
    media::{DirIndex, Unresolved, join_rel, parent_rel, resolve},
    scan::{MAX_SONG_FILE, looks_like_song},
    text::song_id,
};

/// Progress output (stderr); silent in tests.
pub type Log<'a> = &'a (dyn Fn(&str) + Sync);

/// Arguments of [`plan`].
pub struct PlanRequest {
    pub sources: Vec<SourceSpec>,
    pub dest: PathBuf,
    pub plan_dir: PathBuf,
    pub options: PlanOptions,
    /// Measure the video encoder speed for the time estimate (runs ffmpeg on 10 s).
    pub benchmark: bool,
}

struct WalkFile {
    source: usize,
    abs: PathBuf,
    /// Relative to the source root.
    rel: String,
    stamp: FileStamp,
    ctime_s: i64,
    junk: Option<SkipReason>,
}

fn ctime_of(meta: &std::fs::Metadata) -> i64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.ctime()
    }
    #[cfg(not(unix))]
    {
        probe::stamp_of(meta).mtime_ns / 1_000_000_000
    }
}

/// Junk classification by file name.
pub fn junk_reason(name: &str) -> Option<SkipReason> {
    let lower = name.to_lowercase();
    if name == ".DS_Store" || name.starts_with("._") || name.starts_with('.') {
        return Some(SkipReason::MacosMetadata);
    }
    if matches!(lower.as_str(), "thumbs.db" | "desktop.ini" | "ehthumbs.db") {
        return Some(SkipReason::WindowsMetadata);
    }
    if [
        ".txt_bak", ".bak", "~", ".tmp", ".txt.new", ".txd", ".old", ".orig", ".txt.old",
    ]
    .iter()
    .any(|s| lower.ends_with(s))
    {
        return Some(SkipReason::EditorBackup);
    }
    let ext = lower.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    if matches!(
        ext,
        "py" | "sh" | "bat" | "cmd" | "ps1" | "exe" | "vbs" | "command" | "lnk" | "url"
    ) {
        return Some(SkipReason::Script);
    }
    if ext == "sco" {
        return Some(SkipReason::Highscore);
    }
    None
}

fn same_path(a: &Path, b: &Path) -> bool {
    let ca = std::fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    ca == cb
}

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

struct SourceWalk {
    files: Vec<WalkFile>,
    dirs: DirIndex,
    dir_ctime: HashMap<String, i64>,
    skipped: Vec<Skipped>,
}

fn dir_size(dir: &Path) -> u64 {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

fn walk_source(index: usize, root: &Path, all_roots: &[PathBuf]) -> SourceWalk {
    let mut w = SourceWalk {
        files: Vec::new(),
        dirs: DirIndex::new(),
        dir_ctime: HashMap::new(),
        skipped: Vec::new(),
    };
    w.dirs.entry(String::new()).or_default();
    let mut it = walkdir::WalkDir::new(root).follow_links(false).into_iter();
    while let Some(entry) = it.next() {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                w.skipped.push(Skipped {
                    path: e.path().map(Path::to_path_buf).unwrap_or_default(),
                    size: 0,
                    reason: SkipReason::Unreadable,
                });
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let ft = entry.file_type();
        if ft.is_symlink() {
            w.skipped.push(Skipped {
                path: path.to_path_buf(),
                size: 0,
                reason: SkipReason::Symlink,
            });
            continue;
        }
        if ft.is_dir() {
            if all_roots.iter().any(|r| same_path(r, path)) {
                it.skip_current_dir();
                continue;
            }
            if name.starts_with('.') {
                w.skipped.push(Skipped {
                    path: path.to_path_buf(),
                    size: dir_size(path),
                    reason: SkipReason::HiddenFolder,
                });
                it.skip_current_dir();
                continue;
            }
        }
        let Some(rel) = rel_string(root, path) else {
            w.skipped.push(Skipped {
                path: path.to_path_buf(),
                size: 0,
                reason: SkipReason::Unreadable,
            });
            continue;
        };
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => {
                w.skipped.push(Skipped {
                    path: path.to_path_buf(),
                    size: 0,
                    reason: SkipReason::Unreadable,
                });
                continue;
            }
        };
        if ft.is_dir() {
            w.dirs
                .entry(parent_rel(&rel).to_string())
                .or_default()
                .insert(name, true);
            w.dir_ctime.insert(rel.clone(), ctime_of(&meta));
            w.dirs.entry(rel).or_default();
            continue;
        }
        let junk = junk_reason(&name);
        if junk.is_none() {
            w.dirs
                .entry(parent_rel(&rel).to_string())
                .or_default()
                .insert(name, false);
        }
        w.files.push(WalkFile {
            source: index,
            abs: path.to_path_buf(),
            rel,
            stamp: probe::stamp_of(&meta),
            ctime_s: ctime_of(&meta),
            junk,
        });
    }
    w
}

/// A parsed chart before media facts are known.
struct Parsed {
    file: usize,
    folder: String,
    chart_id: String,
    sha256: String,
    artist: String,
    title: String,
    key: NameKey,
    encoding: String,
    song: song::Song,
    errors: usize,
    warnings: usize,
    media: Vec<(MediaKind, String, Resolution, Option<String>)>,
}

fn encoding_str(e: song::TextEncoding) -> &'static str {
    use song::TextEncoding as T;
    match e {
        T::Utf8 => "utf8",
        T::Utf8Bom => "utf8_bom",
        T::Utf16Le => "utf16_le",
        T::Utf16Be => "utf16_be",
        T::Windows1252 => "windows1252",
        T::Windows1250 => "windows1250",
    }
}

fn role_of(kind: MediaKind) -> Role {
    match kind {
        MediaKind::Audio => Role::Audio,
        MediaKind::Video => Role::Video,
        MediaKind::Cover => Role::Cover,
        MediaKind::Background => Role::Background,
        MediaKind::Vocals => Role::Vocals,
        MediaKind::Instrumental => Role::Instrumental,
    }
}

/// Header keys of a media role (audio has two).
fn header_keys(role: Role) -> &'static [&'static str] {
    match role {
        Role::Audio => &["AUDIO", "MP3"],
        Role::Video => &["VIDEO"],
        Role::Cover => &["COVER"],
        Role::Background => &["BACKGROUND"],
        Role::Vocals => &["VOCALS"],
        Role::Instrumental => &["INSTRUMENTAL"],
        Role::Chart | Role::Extra => &[],
    }
}

fn role_suffix(role: Role) -> &'static str {
    match role {
        Role::Cover => " [CO]",
        Role::Background => " [BG]",
        Role::Vocals => " [VOC]",
        Role::Instrumental => " [INSTR]",
        _ => "",
    }
}

fn parse_chart(
    f: &WalkFile,
    idx: usize,
    dirs: &DirIndex,
    repair: bool,
) -> Result<Option<Parsed>, String> {
    if f.stamp.size > MAX_SONG_FILE {
        return Ok(None);
    }
    let bytes = std::fs::read(&f.abs).map_err(|e| format!("cannot read: {e}"))?;
    let (parsed, text) = song::parse_decoded(&bytes);
    if !looks_like_song(&text) {
        return Ok(None);
    }
    let h = &parsed.song.headers;
    let stem = Path::new(&f.rel)
        .file_stem()
        .map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    let fixup = |s: &str| {
        if repair {
            mojibake::repair(s).unwrap_or_else(|| s.to_string())
        } else {
            s.to_string()
        }
    };
    let title = fixup(h.title.as_deref().unwrap_or(&stem));
    let artist = fixup(h.artist.as_deref().unwrap_or(""));
    let folder = parent_rel(&f.rel).to_string();
    let mut media = Vec::new();
    for kind in MediaKind::ALL {
        let Some(declared) = kind.declared(h) else {
            continue;
        };
        let (res, path) = match resolve(dirs, &folder, declared) {
            Ok(p) => {
                let parts: Vec<&str> = declared
                    .split(['/', '\\'])
                    .map(str::trim)
                    .filter(|p| !p.is_empty() && *p != ".")
                    .collect();
                let exact = join_rel(&folder, &parts.join("/")) == p;
                (
                    if exact {
                        Resolution::Exact
                    } else {
                        Resolution::CaseOnly
                    },
                    Some(p),
                )
            }
            Err(Unresolved::NotFound) => match loose_resolve(dirs, &folder, declared) {
                Some(p) => (Resolution::Loose, Some(p)),
                None => (Resolution::Missing, None),
            },
            Err(Unresolved::OutsideFolder) => (Resolution::Outside, None),
        };
        media.push((kind, declared.to_string(), res, path));
    }
    let key = identity::name_key(&artist, &title, parsed.song.is_duet());
    Ok(Some(Parsed {
        file: idx,
        folder,
        chart_id: song_id(&text),
        sha256: probe::hash_file(&f.abs).map_err(|e| format!("cannot read: {e}"))?,
        artist,
        title,
        key,
        encoding: encoding_str(parsed.encoding).to_string(),
        errors: parsed.errors().count(),
        warnings: parsed.warnings().count(),
        song: parsed.song,
        media,
    }))
}

/// Key for [`loose_resolve`]: mojibake repaired, macOS SFM substitutes
/// mapped back, characters FAT/Windows cannot store and a Synology
/// sync-conflict suffix removed, case and Unicode form folded.
pub fn loose_key(name: &str) -> String {
    let repaired = mojibake::repair(name).unwrap_or_else(|| name.to_string());
    let mut s: String = repaired
        .chars()
        .map(naming::unsfm)
        .filter(|c| !matches!(c, '?' | ':' | '*' | '"' | '<' | '>' | '|'))
        .collect();
    if let Some(end) = s.find("_CaseConflict") {
        let start = s[..end].rfind("_DiskStation_").unwrap_or(end);
        s.replace_range(start..end + "_CaseConflict".len(), "");
    }
    let key = crate::library::text::name_key(&s);
    let (stem, ext) = match key.rsplit_once('.') {
        Some((a, b)) => (a.to_string(), format!(".{b}")),
        None => (key.clone(), String::new()),
    };
    format!(
        "{}{ext}",
        stem.split_whitespace().collect::<Vec<_>>().join(" ")
    )
}

/// Last-resort resolution of a reference in the song folder itself: a
/// unique file whose [`loose_key`] equals the reference's.
fn loose_resolve(dirs: &DirIndex, folder: &str, declared: &str) -> Option<String> {
    let name = declared.trim();
    if name.contains(['/', '\\']) {
        return None;
    }
    let want = loose_key(name);
    let listing = dirs.get(folder)?;
    let hits: Vec<&str> = listing
        .entries()
        .filter(|(n, d)| !d && loose_key(n) == want)
        .map(|(n, _)| n)
        .collect();
    match hits.as_slice() {
        [one] => Some(join_rel(folder, one)),
        _ => None,
    }
}

struct UnionFind(Vec<usize>);

impl UnionFind {
    fn new(n: usize) -> Self {
        Self((0..n).collect())
    }
    fn find(&mut self, x: usize) -> usize {
        let mut r = x;
        while self.0[r] != r {
            r = self.0[r];
        }
        let mut c = x;
        while self.0[c] != r {
            let n = self.0[c];
            self.0[c] = r;
            c = n;
        }
        r
    }
    fn union(&mut self, a: usize, b: usize) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            self.0[ra.max(rb)] = ra.min(rb);
        }
    }
    fn groups(&mut self) -> Vec<Vec<usize>> {
        let mut m: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for i in 0..self.0.len() {
            let r = self.find(i);
            m.entry(r).or_default().push(i);
        }
        m.into_values().collect()
    }
}

/// One comparison criterion: higher score is better.
#[derive(Clone, Debug)]
pub struct Crit {
    pub name: &'static str,
    pub score: i64,
    pub shown: String,
}

fn kbps(c: &Candidate) -> String {
    c.quality
        .audio_kbps
        .map_or(String::new(), |k| format!(" {k} kbps"))
}

/// The ordered criteria of a policy for one candidate.
pub fn criteria(c: &Candidate, policy: Policy, chart_differs: bool) -> Vec<Crit> {
    let q = &c.quality;
    let pl = |p: Option<Playability>| match p {
        Some(Playability::Playable) => 2,
        Some(Playability::NeedsConversion) => 1,
        _ => 0,
    };
    let pl_name = |p: Option<Playability>, what: &str| match p {
        Some(Playability::Playable) => format!("playable {what}"),
        Some(Playability::NeedsConversion) => format!("{what} needs conversion"),
        _ => format!("no usable {what}"),
    };
    let usable = Crit {
        name: "chart and audio usable",
        score: i64::from(q.chart_ok && pl(q.audio) > 0),
        shown: if q.chart_ok && pl(q.audio) > 0 {
            "usable".into()
        } else {
            "chart errors or no audio".into()
        },
    };
    let newer = Crit {
        name: "newer chart",
        score: q.txt_mtime_ns / 1_000_000_000,
        shown: format_time(q.txt_mtime_ns),
    };
    let source = Crit {
        name: "earlier --source",
        score: -(c.source as i64),
        shown: format!("source #{} ({})", c.source + 1, c.origin),
    };
    let height = q.video_height.unwrap_or(0);
    let mut quality = vec![
        Crit {
            name: "chart without errors",
            score: i64::from(q.chart_ok),
            shown: if q.chart_ok {
                "no errors".into()
            } else {
                format!("{} error(s)", q.errors)
            },
        },
        Crit {
            name: "audio",
            score: pl(q.audio),
            shown: format!(
                "{}{}",
                pl_name(q.audio, q.audio_codec.as_deref().unwrap_or("audio")),
                kbps(c)
            ),
        },
        Crit {
            name: "media complete",
            score: i64::from(!q.media_incomplete),
            shown: if q.media_incomplete {
                "truncated/unreadable media".into()
            } else {
                "complete".into()
            },
        },
        Crit {
            name: "notes fit into the audio",
            score: match q.notes_fit_audio {
                Some(true) => 2,
                None => 1,
                Some(false) => 0,
            },
            shown: match q.notes_fit_audio {
                Some(true) => "notes within audio".into(),
                None => "unknown".into(),
                Some(false) => "notes run past the audio".into(),
            },
        },
        Crit {
            name: "video",
            score: pl(q.video),
            shown: pl_name(
                q.video,
                &format!(
                    "video ({}{})",
                    q.video_codec.as_deref().unwrap_or("?"),
                    q.video_container
                        .as_deref()
                        .map(|c| format!("/{}", c.split(',').next().unwrap_or(c)))
                        .unwrap_or_default()
                ),
            ),
        },
        Crit {
            name: "video resolution",
            score: match height {
                h if h >= 1080 => 3,
                h if h >= 720 => 2,
                h if h >= 480 => 1,
                _ => 0,
            },
            shown: if height > 0 {
                format!("{height}p")
            } else {
                "no video".into()
            },
        },
        Crit {
            name: "audio quality",
            score: if q.audio_lossless {
                3
            } else {
                match q.audio_kbps.unwrap_or(0) {
                    k if k >= 190 => 2,
                    k if k >= 128 => 1,
                    _ => 0,
                }
            },
            shown: if q.audio_lossless {
                "lossless".into()
            } else {
                format!("{} kbps", q.audio_kbps.unwrap_or(0))
            },
        },
        Crit {
            name: "fewer chart warnings",
            score: -(q.warnings as i64),
            shown: format!("{} warning(s)", q.warnings),
        },
        Crit {
            name: "golden notes",
            score: i64::from(q.golden_notes > 0),
            shown: format!("{} golden", q.golden_notes),
        },
        Crit {
            name: "cover",
            score: i64::from(q.cover),
            shown: if q.cover { "cover" } else { "no cover" }.into(),
        },
        Crit {
            name: "cover size",
            score: match q.cover_px.map(|(w, h)| w.min(h)).unwrap_or(0) {
                p if p >= 500 => 2,
                p if p >= 200 => 1,
                _ => 0,
            },
            shown: q.cover_px.map_or("-".into(), |(w, h)| format!("{w}x{h}")),
        },
    ];
    if chart_differs {
        quality.push(newer.clone());
    }
    quality.push(source.clone());
    match policy {
        Policy::Quality | Policy::KeepAll => quality,
        Policy::SourceOrder => {
            let mut v = vec![usable, source];
            v.extend(quality);
            v
        }
        Policy::Newest => {
            let mut v = vec![usable, newer];
            v.extend(quality);
            v
        }
    }
}

fn format_time(ns: i64) -> String {
    let secs = ns.div_euclid(1_000_000_000);
    let days = secs.div_euclid(86_400);
    // Civil date from days since epoch (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn compare(a: &[Crit], b: &[Crit]) -> std::cmp::Ordering {
    for (x, y) in a.iter().zip(b) {
        match x.score.cmp(&y.score) {
            std::cmp::Ordering::Equal => continue,
            o => return o,
        }
    }
    std::cmp::Ordering::Equal
}

/// Why `w` beats `l`, in words.
fn explain(w: &[Crit], l: &[Crit]) -> String {
    for (x, y) in w.iter().zip(l) {
        if x.score > y.score {
            return format!("{}: {} vs {}", x.name, x.shown, y.shown);
        }
    }
    "equal on every criterion; the first one found is kept".into()
}

fn media_hash(c: &Candidate, role: Role) -> Option<&str> {
    c.media
        .iter()
        .find(|m| m.role == role)
        .and_then(|m| m.sha256.as_deref())
}

fn audio_duration(c: &Candidate) -> Option<f64> {
    c.quality.audio_duration_s
}

/// Relation of `c` to the winner `w`.
fn relation(w: &Candidate, c: &Candidate) -> Relation {
    if w.chart_id != c.chart_id {
        return Relation::DifferentChart;
    }
    let roles = |x: &Candidate| -> BTreeMap<Role, Option<String>> {
        x.media.iter().map(|m| (m.role, m.sha256.clone())).collect()
    };
    if roles(w) == roles(c) {
        Relation::Identical
    } else {
        Relation::SameChartDifferentMedia
    }
}

/// Audio duration tolerance for "same recording" (seconds).
const SAME_RECORDING_TOLERANCE_S: f64 = 2.0;
/// Audio duration tolerance for taking a video from another copy (seconds).
const BORROW_TOLERANCE_S: f64 = 0.1;

fn compatible(a: &Candidate, b: &Candidate, keys: &[NameKey], policy: Policy) -> bool {
    if policy == Policy::KeepAll {
        return a.chart_id == b.chart_id && relation(a, b) == Relation::Identical;
    }
    if a.chart_id == b.chart_id {
        return true;
    }
    if !keys[a.id].matches(&keys[b.id]) {
        return false;
    }
    match (media_hash(a, Role::Audio), media_hash(b, Role::Audio)) {
        (Some(x), Some(y)) if x == y => return true,
        _ => {}
    }
    match (audio_duration(a), audio_duration(b)) {
        (Some(x), Some(y)) => (x - y).abs() <= SAME_RECORDING_TOLERANCE_S,
        _ => true,
    }
}

fn fmt_dur(s: f64) -> String {
    let t = s.round() as i64;
    format!("{}:{:02}", t / 60, t % 60)
}

fn display_name(c: &Candidate) -> String {
    format!("{} - {}", c.artist, c.title)
}

/// Video gap of `c` in milliseconds.
fn video_gap_ms(song: &song::Song) -> f64 {
    song.video_gap_ms().unwrap_or(0.0)
}

/// Formats a video gap in the time units of `units`.
fn video_gap_value(ms: f64, units: TimeUnits) -> String {
    let v = match units {
        TimeUnits::Legacy => ms / 1000.0,
        TimeUnits::V2 => ms,
    };
    let s = format!("{:.3}", v);
    let s = s.trim_end_matches('0').trim_end_matches('.').to_string();
    if s.is_empty() || s == "-0" {
        "0".into()
    } else {
        s
    }
}

/// Builds the plan. Reads the sources, writes only into `plan_dir`.
pub fn plan(req: &PlanRequest, log: Log) -> anyhow::Result<Plan> {
    let started = Instant::now();
    let created_at = crate::library::unix_now();
    let rules = req.options.rules.clone();
    if req.sources.is_empty() {
        bail!("no --source given");
    }
    let mut sources = Vec::new();
    for s in &req.sources {
        let root = std::path::absolute(&s.root).unwrap_or_else(|_| s.root.clone());
        if !root.is_dir() {
            bail!("source {} is not a directory", root.display());
        }
        sources.push(SourceSpec {
            root,
            origin: s.origin.clone(),
        });
    }
    let dest = std::path::absolute(&req.dest).unwrap_or_else(|_| req.dest.clone());
    let plan_dir = std::path::absolute(&req.plan_dir).unwrap_or_else(|_| req.plan_dir.clone());
    for s in &sources {
        let canon = std::fs::canonicalize(&s.root).unwrap_or_else(|_| s.root.clone());
        for (what, p) in [("destination", &dest), ("plan directory", &plan_dir)] {
            let cp = std::fs::canonicalize(p).unwrap_or_else(|_| p.clone());
            if cp.starts_with(&canon) || p.starts_with(&s.root) {
                bail!(
                    "the {what} {} is inside source {}",
                    p.display(),
                    s.root.display()
                );
            }
        }
    }
    if dest.exists()
        && std::fs::read_dir(&dest)
            .map(|mut d| d.next().is_some())
            .unwrap_or(false)
    {
        log(&format!(
            "note: destination {} is not empty; apply will refuse it unless it is a resumed run of this plan",
            dest.display()
        ));
    }
    std::fs::create_dir_all(plan_dir.join("charts"))
        .with_context(|| format!("create {}", plan_dir.display()))?;
    // Old charts of an earlier plan in the same directory.
    if let Ok(rd) = std::fs::read_dir(plan_dir.join("charts")) {
        for e in rd.flatten() {
            let _ = std::fs::remove_file(e.path());
        }
    }
    let cache = Cache::open(Some(&plan_dir.join("cache").join("files.jsonl")))?;

    // 1. Walk.
    log("walking sources");
    let roots: Vec<PathBuf> = sources.iter().map(|s| s.root.clone()).collect();
    let walks: Vec<SourceWalk> = sources
        .par_iter()
        .enumerate()
        .map(|(i, s)| walk_source(i, &s.root, &roots))
        .collect();
    let mut files: Vec<WalkFile> = Vec::new();
    let mut skipped: Vec<Skipped> = Vec::new();
    let mut dir_indexes: Vec<DirIndex> = Vec::new();
    let mut dir_ctimes: Vec<HashMap<String, i64>> = Vec::new();
    for w in walks {
        files.extend(w.files);
        skipped.extend(w.skipped);
        dir_indexes.push(w.dirs);
        dir_ctimes.push(w.dir_ctime);
    }
    let mut totals = Totals {
        source_files: files.len(),
        source_bytes: files.iter().map(|f| f.stamp.size).sum(),
        ..Default::default()
    };
    log(&format!(
        "  {} files, {:.1} GB in {} source(s)",
        files.len(),
        totals.source_bytes as f64 / 1e9,
        sources.len()
    ));

    // Sources being written right now (a copy in progress): any file
    // changed in the last 5 minutes.
    let active_sources: HashSet<usize> = files
        .iter()
        .filter(|f| created_at - f.ctime_s < 300)
        .map(|f| f.source)
        .collect();

    // 2. Charts.
    log("reading charts");
    let txt_idx: Vec<usize> = files
        .iter()
        .enumerate()
        .filter(|(_, f)| f.junk.is_none() && f.rel.to_lowercase().ends_with(".txt"))
        .map(|(i, _)| i)
        .collect();
    let parsed: Vec<(usize, Result<Option<Parsed>, String>)> = txt_idx
        .par_iter()
        .map(|&i| {
            let f = &files[i];
            (i, parse_chart(f, i, &dir_indexes[f.source], rules.mojibake))
        })
        .collect();
    let mut charts: Vec<Parsed> = Vec::new();
    let mut chart_files: HashSet<usize> = HashSet::new();
    for (i, r) in parsed {
        match r {
            Ok(Some(p)) => {
                chart_files.insert(i);
                charts.push(p);
            }
            Ok(None) => skipped.push(Skipped {
                path: files[i].abs.clone(),
                size: files[i].stamp.size,
                reason: SkipReason::NotASong,
            }),
            Err(_) => skipped.push(Skipped {
                path: files[i].abs.clone(),
                size: files[i].stamp.size,
                reason: SkipReason::Unreadable,
            }),
        }
    }
    charts.sort_by(|a, b| {
        (files[a.file].source, &files[a.file].rel).cmp(&(files[b.file].source, &files[b.file].rel))
    });
    log(&format!("  {} charts", charts.len()));

    // Song folders: (source, folder rel).
    let song_dirs: HashSet<(usize, String)> = charts
        .iter()
        .map(|c| (files[c.file].source, c.folder.clone()))
        .collect();
    let owner_of = |f: &WalkFile| -> Option<String> {
        let mut d = parent_rel(&f.rel).to_string();
        loop {
            if song_dirs.contains(&(f.source, d.clone())) {
                return Some(d);
            }
            if d.is_empty() {
                return None;
            }
            d = parent_rel(&d).to_string();
        }
    };
    // Files of each song folder (non-junk, non-chart).
    let mut folder_files: HashMap<(usize, String), Vec<usize>> = HashMap::new();
    let mut junk_in_folders: HashMap<(usize, String), Vec<usize>> = HashMap::new();
    for (i, f) in files.iter().enumerate() {
        if chart_files.contains(&i) {
            continue;
        }
        let owner = owner_of(f);
        match (&f.junk, owner) {
            (Some(reason), owner) => {
                let copy_anyway = match reason {
                    SkipReason::Highscore => !rules.highscores,
                    _ => !rules.junk,
                };
                match (copy_anyway, owner) {
                    (true, Some(o)) => junk_in_folders.entry((f.source, o)).or_default().push(i),
                    _ => skipped.push(Skipped {
                        path: f.abs.clone(),
                        size: f.stamp.size,
                        reason: *reason,
                    }),
                }
            }
            (None, Some(o)) => {
                if f.rel.to_lowercase().ends_with(".txt") && skipped.iter().any(|s| s.path == f.abs)
                {
                    continue; // not-a-song .txt already listed
                }
                folder_files.entry((f.source, o)).or_default().push(i);
            }
            (None, None) => {
                if !skipped.iter().any(|s| s.path == f.abs) {
                    skipped.push(Skipped {
                        path: f.abs.clone(),
                        size: f.stamp.size,
                        reason: SkipReason::NoChart,
                    });
                }
            }
        }
    }
    // Junk that is copied anyway (rule off) counts as a folder file.
    for (k, v) in junk_in_folders {
        folder_files.entry(k).or_default().extend(v);
    }

    // 3. Hash and probe every file that may be copied.
    let work: Vec<usize> = folder_files.values().flatten().copied().collect();
    log(&format!(
        "hashing and probing {} files ({:.1} GB; cached results are reused)",
        work.len(),
        work.iter().map(|&i| files[i].stamp.size).sum::<u64>() as f64 / 1e9
    ));
    let done = AtomicUsize::new(0);
    let total = work.len();
    let results: Vec<(usize, Option<String>, Option<MediaFacts>)> = work
        .par_iter()
        .map(|&i| {
            let f = &files[i];
            let hash = cache.sha256(&f.abs, &f.stamp).ok();
            let ext = f.rel.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
            let facts = probe::media_kind_of_ext(ext)
                .map(|kind| cache.facts(&f.abs, &f.stamp, kind != "image"));
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            if n.is_multiple_of(250) || n == total {
                log(&format!("  {n}/{total}"));
            }
            (i, hash, facts)
        })
        .collect();
    cache.flush();
    let mut hashes: HashMap<usize, String> = HashMap::new();
    let mut facts: HashMap<usize, MediaFacts> = HashMap::new();
    for (i, h, f) in results {
        if let Some(h) = h {
            hashes.insert(i, h);
        }
        if let Some(f) = f {
            facts.insert(i, f);
        }
    }
    let file_by_rel: HashMap<(usize, &str), usize> = files
        .iter()
        .enumerate()
        .map(|(i, f)| ((f.source, f.rel.as_str()), i))
        .collect();

    // 4. Candidates with quality facts.
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut keys: Vec<NameKey> = Vec::new();
    let mut songs_by_cand: Vec<song::Song> = Vec::new();
    let mut cand_file: Vec<usize> = Vec::new();
    let mut cand_folder: Vec<String> = Vec::new();
    let mut media_file_idx: Vec<HashMap<Role, usize>> = Vec::new();
    for p in charts {
        let f = &files[p.file];
        let id = candidates.len();
        let mut media = Vec::new();
        let mut idx_map = HashMap::new();
        for (kind, declared, res, path) in &p.media {
            let role = role_of(*kind);
            let fi = path
                .as_deref()
                .and_then(|r| file_by_rel.get(&(f.source, r)).copied());
            if let Some(fi) = fi {
                idx_map.insert(role, fi);
            }
            media.push(MediaRef {
                role,
                declared: declared.clone(),
                resolution: *res,
                file: fi.map(|i| files[i].abs.clone()),
                size: fi.map(|i| files[i].stamp.size),
                sha256: fi.and_then(|i| hashes.get(&i).cloned()),
                facts: fi.and_then(|i| facts.get(&i).cloned()),
            });
        }
        let s = &p.song;
        let audio = media.iter().find(|m| m.role == Role::Audio);
        let video = media.iter().find(|m| m.role == Role::Video);
        let cover = media.iter().find(|m| m.role == Role::Cover);
        let af = audio.and_then(|m| m.facts.as_ref());
        let vf = video.and_then(|m| m.facts.as_ref());
        let notes_end_s = s
            .notes_range_ms()
            .map(|r| r.end_ms / 1000.0)
            .filter(|v| v.is_finite());
        let audio_duration_s = af.and_then(|f| f.duration_s);
        let incomplete = media
            .iter()
            .any(|m| m.facts.as_ref().is_some_and(probe::incomplete) || m.size == Some(0));
        let quality = Quality {
            chart_ok: p.errors == 0,
            errors: p.errors,
            warnings: p.warnings,
            note_count: s.note_count(),
            golden_notes: s
                .voices
                .iter()
                .flat_map(|v| v.notes())
                .filter(|n| n.kind.is_golden())
                .count(),
            duet: s.is_duet(),
            audio: audio.map(|m| match &m.facts {
                Some(f) => probe::audio_playability(f),
                None if m.file.is_some() => Playability::None,
                None => Playability::None,
            }),
            audio_codec: af.and_then(|f| f.audio_codec.clone()),
            audio_kbps: af
                .and_then(|f| f.audio_bit_rate.or(f.bit_rate))
                .map(|b| (b / 1000) as u32),
            audio_lossless: af
                .and_then(|f| f.audio_codec.as_deref())
                .is_some_and(probe::is_lossless),
            audio_duration_s,
            video: video.map(|m| {
                m.facts
                    .as_ref()
                    .map_or(Playability::None, probe::video_playability)
            }),
            video_codec: vf.and_then(|f| f.video_codec.clone()),
            video_container: vf.map(|f| f.container.clone()),
            video_height: vf.and_then(|f| f.height),
            video_width: vf.and_then(|f| f.width),
            video_kbps: vf.and_then(|f| f.bit_rate).map(|b| (b / 1000) as u32),
            cover: cover.is_some_and(|m| m.file.is_some()),
            cover_px: cover
                .and_then(|m| m.facts.as_ref())
                .and_then(|f| Some((f.width?, f.height?))),
            notes_end_s,
            notes_fit_audio: match (notes_end_s, audio_duration_s) {
                (Some(n), Some(a)) => Some(n <= a + 1.0),
                _ => None,
            },
            media_incomplete: incomplete,
            txt_mtime_ns: f.stamp.mtime_ns,
        };
        candidates.push(Candidate {
            id,
            source: f.source,
            origin: sources[f.source].origin.clone(),
            txt: f.abs.clone(),
            rel: f.rel.clone(),
            stamp: f.stamp.clone(),
            sha256: p.sha256.clone(),
            chart_id: p.chart_id.clone(),
            artist: p.artist.clone(),
            title: p.title.clone(),
            title_key: p.key.title.clone(),
            artist_keys: p.key.artists.clone(),
            variant: p.key.variant.clone(),
            encoding: p.encoding.clone(),
            media,
            quality,
        });
        keys.push(p.key);
        songs_by_cand.push(p.song);
        cand_file.push(p.file);
        cand_folder.push(p.folder);
        media_file_idx.push(idx_map);
    }

    // 5. Clusters and slots.
    log("grouping duplicates");
    let n = candidates.len();
    let mut uf = UnionFind::new(n);
    let mut by_key: HashMap<String, usize> = HashMap::new();
    for c in &candidates {
        let mut link = |k: String| match by_key.get(&k) {
            Some(&o) => uf.union(o, c.id),
            None => {
                by_key.insert(k, c.id);
            }
        };
        link(format!("chart:{}", c.chart_id));
        for k in keys[c.id].group_keys() {
            link(format!("name:{k}"));
        }
        for role in [Role::Audio, Role::Video] {
            if let Some(h) = media_hash(c, role) {
                link(format!("{}:{h}", role.as_str()));
            }
        }
    }
    let clusters = uf.groups();
    let policy = req.options.policy;
    let mut groups: Vec<DuplicateGroup> = Vec::new();
    let mut versions: Vec<VersionCluster> = Vec::new();
    // Winners with their slot members (for origins and combining).
    let mut winners: Vec<(usize, Vec<usize>, Option<usize>)> = Vec::new();
    for cluster in &clusters {
        let mut suf = UnionFind::new(cluster.len());
        for i in 0..cluster.len() {
            for j in i + 1..cluster.len() {
                if compatible(
                    &candidates[cluster[i]],
                    &candidates[cluster[j]],
                    &keys,
                    policy,
                ) {
                    suf.union(i, j);
                }
            }
        }
        let slots: Vec<Vec<usize>> = suf
            .groups()
            .into_iter()
            .map(|g| g.into_iter().map(|i| cluster[i]).collect())
            .collect();
        let mut slot_winners = Vec::new();
        for slot in slots {
            let chart_differs = slot
                .iter()
                .any(|&m| candidates[m].chart_id != candidates[slot[0]].chart_id);
            let mut ranked: Vec<(usize, Vec<Crit>)> = slot
                .iter()
                .map(|&m| (m, criteria(&candidates[m], policy, chart_differs)))
                .collect();
            ranked.sort_by(|a, b| compare(&b.1, &a.1).then(a.0.cmp(&b.0)));
            let (w, wc) = ranked[0].clone();
            slot_winners.push(w);
            if ranked.len() == 1 {
                winners.push((w, vec![w], None));
                continue;
            }
            let losers: Vec<Loser> = ranked[1..]
                .iter()
                .map(|(m, mc)| {
                    let rel = relation(&candidates[w], &candidates[*m]);
                    let reason = if rel == Relation::Identical {
                        "identical copy".to_string()
                    } else {
                        explain(&wc, mc)
                    };
                    Loser {
                        candidate: *m,
                        relation: rel,
                        reason,
                    }
                })
                .collect();
            let class = losers
                .iter()
                .map(|l| l.relation)
                .max()
                .unwrap_or(Relation::Identical);
            let gid = groups.len();
            groups.push(DuplicateGroup {
                id: gid,
                name: display_name(&candidates[w]),
                class,
                winner: w,
                losers,
                borrowed: Vec::new(),
                not_borrowed: Vec::new(),
            });
            winners.push((w, ranked.iter().map(|r| r.0).collect(), Some(gid)));
        }
        if slot_winners.len() > 1 {
            let ws: Vec<&Candidate> = slot_winners.iter().map(|&w| &candidates[w]).collect();
            let mut why = Vec::new();
            let duets: BTreeSet<bool> = ws.iter().map(|c| c.quality.duet).collect();
            if duets.len() > 1 {
                why.push("solo and duet charts".to_string());
            }
            let variants: BTreeSet<String> = ws.iter().map(|c| c.variant.join("+")).collect();
            if variants.len() > 1 {
                why.push(format!(
                    "different versions: {}",
                    variants
                        .iter()
                        .map(|v| if v.is_empty() {
                            "(plain)".into()
                        } else {
                            v.clone()
                        })
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            let durs: Vec<String> = ws
                .iter()
                .filter_map(|c| c.quality.audio_duration_s.map(fmt_dur))
                .collect();
            let uniq: BTreeSet<&String> = durs.iter().collect();
            if uniq.len() > 1 {
                why.push(format!("audio lengths differ ({})", durs.join(" vs ")));
            }
            let names: BTreeSet<(Vec<String>, String)> = ws
                .iter()
                .map(|c| (c.artist_keys.clone(), c.title_key.clone()))
                .collect();
            if names.len() > 1 && duets.len() == 1 && variants.len() == 1 {
                why.push("different names sharing a media file".into());
            }
            if why.is_empty() {
                why.push(format!("kept apart by policy {}", policy.as_str()));
            }
            versions.push(VersionCluster {
                name: display_name(ws[0]),
                kept: slot_winners.clone(),
                why: why.join("; "),
            });
        }
    }
    winners.sort_by_key(|w| w.0);

    // 6. Combining (video, cover, background from another copy).
    // Per winner: role -> (donor candidate, file index).
    let mut borrowed: HashMap<usize, Vec<(Role, usize, usize)>> = HashMap::new();
    if req.options.combine && policy != Policy::KeepAll {
        for (w, members, gid) in &winners {
            let Some(gid) = gid else { continue };
            let wc = &candidates[*w];
            let mut taken = Vec::new();
            let mut notes = Vec::new();
            let mut rejected = Vec::new();
            for role in [Role::Video, Role::Cover, Role::Background] {
                let wm = wc.media.iter().find(|m| m.role == role);
                let w_has = wm.is_some_and(|m| m.file.is_some());
                let w_play = match role {
                    Role::Video => wm
                        .and_then(|m| m.facts.as_ref())
                        .map_or(Playability::None, probe::video_playability),
                    _ => {
                        if w_has {
                            Playability::Playable
                        } else {
                            Playability::None
                        }
                    }
                };
                let w_broken = wm
                    .and_then(|m| m.facts.as_ref())
                    .is_some_and(probe::incomplete);
                if w_play == Playability::Playable && !w_broken {
                    continue;
                }
                for &d in members.iter().filter(|&&d| d != *w) {
                    let dc = &candidates[d];
                    let Some(dm) = dc.media.iter().find(|m| m.role == role && m.file.is_some())
                    else {
                        continue;
                    };
                    let d_play = match role {
                        Role::Video => dm
                            .facts
                            .as_ref()
                            .map_or(Playability::None, probe::video_playability),
                        _ => Playability::Playable,
                    };
                    let d_broken = dm.facts.as_ref().is_some_and(probe::incomplete);
                    if d_broken || (d_play <= w_play && !w_broken) || d_play == Playability::None {
                        continue;
                    }
                    if role == Role::Video {
                        let same_audio = media_hash(wc, Role::Audio).is_some()
                            && media_hash(wc, Role::Audio) == media_hash(dc, Role::Audio);
                        let close = match (audio_duration(wc), audio_duration(dc)) {
                            (Some(a), Some(b)) => Some((a - b).abs()),
                            _ => None,
                        };
                        let ok = same_audio || close.is_some_and(|d| d <= BORROW_TOLERANCE_S);
                        if !ok {
                            rejected.push(format!(
                                "video of {} ({}): not taken, {}",
                                dc.origin,
                                dc.rel,
                                match close {
                                    Some(d) => format!(
                                        "audio files differ and their lengths differ by {d:.2} s (limit {BORROW_TOLERANCE_S} s)"
                                    ),
                                    None => "audio length unknown".into(),
                                }
                            ));
                            continue;
                        }
                        notes.push(format!(
                            "video from {} ({}) [{}], with its #VIDEOGAP; {}",
                            dc.origin,
                            dc.rel,
                            dm.facts
                                .as_ref()
                                .map(|f| format!(
                                    "{} {}p",
                                    f.video_codec.as_deref().unwrap_or("?"),
                                    f.height.unwrap_or(0)
                                ))
                                .unwrap_or_default(),
                            if same_audio {
                                "the audio files are identical".to_string()
                            } else {
                                format!(
                                    "audio lengths agree within {:.2} s",
                                    close.unwrap_or_default()
                                )
                            }
                        ));
                    } else {
                        notes.push(format!(
                            "{} from {} ({}); the kept copy has none",
                            role.as_str(),
                            dc.origin,
                            dc.rel
                        ));
                    }
                    let fi = media_file_idx[d][&role];
                    taken.push((role, d, fi));
                    break;
                }
            }
            if !taken.is_empty() {
                borrowed.insert(*w, taken);
            }
            groups[*gid].borrowed = notes;
            groups[*gid].not_borrowed = rejected;
        }
    }

    // 7. Metadata case map over winners.
    let mut case_counts: HashMap<(String, String), BTreeMap<String, usize>> = HashMap::new();
    for (w, _, _) in &winners {
        let h = &songs_by_cand[*w].headers;
        for (field, vals) in [("genre", &h.genre), ("edition", &h.edition)] {
            for v in vals {
                *case_counts
                    .entry((field.to_string(), doctor::case_key(v)))
                    .or_default()
                    .entry(v.split_whitespace().collect::<Vec<_>>().join(" "))
                    .or_default() += 1;
            }
        }
    }
    let mut case_map: HashMap<(String, String), String> = HashMap::new();
    for (k, spellings) in case_counts {
        if spellings.len() < 2 {
            continue;
        }
        let best = spellings
            .iter()
            .max_by(|a, b| {
                a.1.cmp(b.1)
                    .then_with(|| {
                        let caps = |s: &str| {
                            s.split(' ')
                                .filter(|w| w.chars().next().is_some_and(char::is_uppercase))
                                .count()
                        };
                        caps(a.0).cmp(&caps(b.0))
                    })
                    .then_with(|| b.0.cmp(a.0))
            })
            .map(|(s, _)| s.clone())
            .unwrap_or_default();
        case_map.insert(k, best);
    }

    // 8. Destination layout.
    log("planning destination");
    // Winners grouped by source folder.
    let mut by_folder: BTreeMap<(usize, String), Vec<usize>> = BTreeMap::new();
    for (w, _, _) in &winners {
        by_folder
            .entry((candidates[*w].source, cand_folder[*w].clone()))
            .or_default()
            .push(*w);
    }
    let winner_info: HashMap<usize, (Vec<usize>, Option<usize>)> = winners
        .iter()
        .map(|(w, m, g)| (*w, (m.clone(), *g)))
        .collect();
    let mut root_taken = naming::Taken::default();
    let mut planned_files: BTreeMap<String, PlannedFile> = BTreeMap::new();
    let mut songs: Vec<PlannedSong> = Vec::new();
    let mut suspects: Vec<Suspect> = Vec::new();
    let mut conversions_s = 0.0f64;
    let mut converted_src: Vec<(usize, &'static str)> = Vec::new();
    let mut used_files: HashSet<usize> = HashSet::new();
    let mut loser_files: HashSet<usize> = HashSet::new();
    let charts_dir = plan_dir.join("charts");

    for ((source, folder), mut ws) in by_folder {
        // Primary song first: fewest variant markers, then shortest title.
        ws.sort_by_key(|&w| (candidates[w].variant.len(), candidates[w].title.len(), w));
        let primary = &candidates[ws[0]];
        let folder_name = if rules.naming {
            naming::song_stem(&primary.artist, &primary.title)
        } else {
            let base = folder.rsplit('/').next().unwrap_or(&folder);
            if base.is_empty() {
                naming::song_stem(&primary.artist, &primary.title)
            } else {
                naming::safe_component(base)
            }
        };
        let dir = root_taken.reserve(&folder_name, false, Some(&format!("[{}]", primary.origin)));
        let mut taken = naming::Taken::default();
        // Source file index -> destination name within the folder.
        let mut dest_of: HashMap<usize, String> = HashMap::new();
        let mut referenced: HashSet<usize> = HashSet::new();
        for &w in &ws {
            referenced.extend(media_file_idx[w].values().copied());
            if let Some(b) = borrowed.get(&w) {
                referenced.extend(b.iter().map(|x| x.2));
            }
        }
        for &w in &ws {
            let c = &candidates[w];
            let (members, gid) = winner_info[&w].clone();
            let stem = if rules.naming {
                naming::song_stem(&c.artist, &c.title)
            } else {
                Path::new(&c.rel)
                    .file_stem()
                    .map_or("song".into(), |s| s.to_string_lossy().into_owned())
            };
            let variant_suffix = if c.variant.iter().any(|v| v == "duet") {
                Some("[DUET]".to_string())
            } else {
                c.variant
                    .first()
                    .map(|v| format!("[{}]", v.rsplit(':').next().unwrap_or(v)))
            };
            let txt_name = taken.reserve(&format!("{stem}.txt"), true, variant_suffix.as_deref());
            let mut edit = ChartEdit {
                rules: rules.clone(),
                case_map: Some(&case_map),
                ..Default::default()
            };
            let mut origins: Vec<String> = Vec::new();
            let mut by_source: Vec<usize> = members.iter().map(|&m| candidates[m].source).collect();
            by_source.sort();
            for s in by_source {
                let o = &sources[s].origin;
                if !origins.contains(o) {
                    origins.push(o.clone());
                }
            }
            edit.origins = origins.clone();
            let mut remaining: Vec<String> = Vec::new();
            let mut audio_ok = false;
            let mut audio_present = false;
            // Media of this chart (own or borrowed).
            let own_borrowed = borrowed.get(&w).cloned().unwrap_or_default();
            for m in &c.media {
                let borrowed_here = own_borrowed.iter().find(|b| b.0 == m.role);
                let fi = match borrowed_here {
                    Some(b) => Some(b.2),
                    None => media_file_idx[w].get(&m.role).copied(),
                };
                let Some(fi) = fi else {
                    // Missing or outside.
                    let why = if m.resolution == Resolution::Outside {
                        "points outside the song folder"
                    } else {
                        "file not found"
                    };
                    if m.role == Role::Audio {
                        remaining.push(format!("audio {:?} {why}", m.declared));
                    } else if rules.drop_missing_media {
                        for k in header_keys(m.role) {
                            edit.media.insert(
                                (*k).to_string(),
                                MediaChange::Drop {
                                    rule: "drop_missing_media",
                                },
                            );
                        }
                    } else {
                        remaining.push(format!("{} {:?} {why}", m.role.as_str(), m.declared));
                    }
                    let dc = dir_ctimes[source].get(&folder).copied().unwrap_or(0);
                    if active_sources.contains(&source) && created_at - dc < 3600 {
                        suspects.push(Suspect {
                            kind: SuspectKind::MissingInRecentFolder,
                            path: c.txt.clone(),
                            detail: format!(
                                "{} {:?} not found; the folder was written {} min ago (copy in progress?)",
                                m.role.as_str(),
                                m.declared,
                                (created_at - dc) / 60
                            ),
                        });
                    }
                    continue;
                };
                let src = &files[fi];
                let f = facts.get(&fi);
                let ext = src
                    .rel
                    .rsplit_once('.')
                    .map(|(_, e)| e)
                    .unwrap_or("")
                    .to_string();
                // Conversion?
                let play = match m.role {
                    Role::Video => f.map_or(Playability::None, probe::video_playability),
                    Role::Audio | Role::Vocals | Role::Instrumental => {
                        f.map_or(Playability::None, probe::audio_playability)
                    }
                    _ => Playability::Playable,
                };
                let convert = rules.convert_media && play == Playability::NeedsConversion;
                let new_ext = if convert {
                    if m.role == Role::Video { "mp4" } else { "mp3" }
                } else {
                    ext.as_str()
                };
                let name = match dest_of.get(&fi) {
                    Some(n) if !convert || n.ends_with(new_ext) => n.clone(),
                    _ => {
                        let wanted = if rules.naming {
                            let mut sfx = role_suffix(m.role).to_string();
                            if m.role == Role::Video
                                && c.media.iter().any(|a| {
                                    a.role == Role::Audio
                                        && a.file.as_ref().is_some_and(|p| {
                                            p.extension().is_some_and(|e| {
                                                e.to_string_lossy().eq_ignore_ascii_case(new_ext)
                                            })
                                        })
                                })
                            {
                                sfx = " [VD]".into();
                            }
                            naming::safe_file(&format!("{stem}{sfx}"), new_ext)
                        } else {
                            let in_folder = src
                                .rel
                                .strip_prefix(&format!("{folder}/"))
                                .unwrap_or(&src.rel)
                                .to_string();
                            if convert {
                                let base = in_folder
                                    .rsplit_once('.')
                                    .map_or(in_folder.as_str(), |(b, _)| b);
                                format!("{base}.{new_ext}")
                            } else {
                                in_folder
                            }
                        };
                        let n = taken.reserve(&wanted, true, None);
                        dest_of.insert(fi, n.clone());
                        n
                    }
                };
                used_files.insert(fi);
                let rule = if borrowed_here.is_some() {
                    "combine"
                } else if convert {
                    "convert_media"
                } else if rules.naming {
                    "naming"
                } else {
                    "media_case"
                };
                let apply_change = borrowed_here.is_some()
                    || convert
                    || rules.naming
                    || (rules.media_case
                        && matches!(m.resolution, Resolution::CaseOnly | Resolution::Loose));
                if apply_change {
                    for k in header_keys(m.role) {
                        edit.media.insert(
                            (*k).to_string(),
                            MediaChange::Set {
                                value: name.clone(),
                                rule,
                            },
                        );
                    }
                }
                if let (Some(b), Role::Video) = (borrowed_here, m.role) {
                    let gap = video_gap_ms(&songs_by_cand[b.1]);
                    edit.video_gap =
                        Some(video_gap_value(gap, songs_by_cand[w].headers.time_units()));
                }
                if m.role == Role::Audio {
                    audio_present = true;
                    audio_ok = play == Playability::Playable || convert;
                    if play == Playability::NeedsConversion && !convert {
                        remaining.push("audio needs conversion (convert_media is off)".into());
                    }
                    if play == Playability::None {
                        remaining.push(format!(
                            "audio unreadable: {}",
                            f.and_then(|f| f.error.clone())
                                .unwrap_or_else(|| "not audio".into())
                        ));
                    }
                }
                if m.role == Role::Video && play == Playability::NeedsConversion && !convert {
                    remaining.push("video needs conversion (convert_media is off)".into());
                }
                let dest_rel = format!("{dir}/{name}");
                if planned_files.contains_key(&dest_rel) {
                    continue;
                }
                let action = if convert {
                    let f = f.cloned().unwrap_or_default();
                    let (what, args, est) = conversion(m.role, &f, src.stamp.size);
                    conversions_s += est;
                    converted_src.push((
                        fi,
                        if m.role == Role::Video {
                            "video"
                        } else {
                            "audio"
                        },
                    ));
                    Action::Convert {
                        what,
                        args,
                        duration_s: f.duration_s,
                        estimated_s: est,
                    }
                } else {
                    Action::Copy
                };
                planned_files.insert(
                    dest_rel.clone(),
                    PlannedFile {
                        dest: dest_rel,
                        src: Some(src.abs.clone()),
                        role: m.role,
                        src_stamp: Some(src.stamp.clone()),
                        size: if convert { None } else { Some(src.stamp.size) },
                        sha256: if convert {
                            None
                        } else {
                            hashes.get(&fi).cloned()
                        },
                        action,
                    },
                );
            }
            // Borrowed roles that the winner did not declare at all.
            for (role, d, fi) in &own_borrowed {
                if c.media.iter().any(|m| m.role == *role) {
                    continue;
                }
                let src = &files[*fi];
                let ext = src
                    .rel
                    .rsplit_once('.')
                    .map(|(_, e)| e)
                    .unwrap_or("")
                    .to_string();
                let video_conv = *role == Role::Video
                    && rules.convert_media
                    && facts.get(fi).map(probe::video_playability)
                        == Some(Playability::NeedsConversion);
                let new_ext = if video_conv {
                    "mp4".to_string()
                } else {
                    ext.clone()
                };
                let wanted = if rules.naming {
                    naming::safe_file(&format!("{stem}{}", role_suffix(*role)), &new_ext)
                } else {
                    Path::new(&src.rel)
                        .file_name()
                        .map_or("file".into(), |n| n.to_string_lossy().into_owned())
                };
                let name = taken.reserve(&wanted, true, None);
                used_files.insert(*fi);
                for k in header_keys(*role) {
                    edit.media.insert(
                        (*k).to_string(),
                        MediaChange::Set {
                            value: name.clone(),
                            rule: "combine",
                        },
                    );
                }
                if *role == Role::Video {
                    let gap = video_gap_ms(&songs_by_cand[*d]);
                    edit.video_gap =
                        Some(video_gap_value(gap, songs_by_cand[w].headers.time_units()));
                }
                let dest_rel = format!("{dir}/{name}");
                let action = if video_conv {
                    let f = facts.get(fi).cloned().unwrap_or_default();
                    let (what, args, est) = conversion(Role::Video, &f, src.stamp.size);
                    conversions_s += est;
                    converted_src.push((*fi, "video"));
                    Action::Convert {
                        what,
                        args,
                        duration_s: f.duration_s,
                        estimated_s: est,
                    }
                } else {
                    Action::Copy
                };
                planned_files.insert(
                    dest_rel.clone(),
                    PlannedFile {
                        dest: dest_rel,
                        src: Some(src.abs.clone()),
                        role: *role,
                        src_stamp: Some(src.stamp.clone()),
                        size: if video_conv {
                            None
                        } else {
                            Some(src.stamp.size)
                        },
                        sha256: if video_conv {
                            None
                        } else {
                            hashes.get(fi).cloned()
                        },
                        action,
                    },
                );
            }

            // The chart.
            let raw = std::fs::read(&c.txt).unwrap_or_default();
            let out = doctor::fix_chart(&raw, &edit);
            let mut fixes = out.fixes.clone();
            let src_txt_name = Path::new(&c.rel)
                .file_name()
                .map_or(String::new(), |n| n.to_string_lossy().into_owned());
            let new_rel = format!("{dir}/{txt_name}");
            if rules.naming
                && (src_txt_name != txt_name || folder.rsplit('/').next() != Some(dir.as_str()))
            {
                fixes.push(Fix {
                    rule: "naming".into(),
                    before: c.rel.clone(),
                    after: new_rel.clone(),
                });
            }
            let chart_name = format!("{:05}.txt", songs.len() + 1);
            std::fs::write(charts_dir.join(&chart_name), &out.bytes)
                .with_context(|| format!("write chart {chart_name}"))?;
            let reparsed = song::parse(&out.bytes);
            let errors: Vec<String> = reparsed
                .diagnostics
                .iter()
                .filter(|d| d.severity == Severity::Error)
                .map(|d| d.message.clone())
                .collect();
            remaining.extend(errors.iter().map(|e| format!("chart error: {e}")));
            if !audio_present && !remaining.iter().any(|r| r.starts_with("audio")) {
                remaining.push("no audio file".into());
            }
            let playable = errors.is_empty() && audio_ok;
            if !playable {
                suspects.push(Suspect {
                    kind: SuspectKind::UnplayableChart,
                    path: c.txt.clone(),
                    detail: remaining.join("; "),
                });
            }
            if c.quality.notes_fit_audio == Some(false) {
                suspects.push(Suspect {
                    kind: SuspectKind::NotesPastAudio,
                    path: c.txt.clone(),
                    detail: format!(
                        "last note ends at {} but the audio is {} long",
                        fmt_dur(c.quality.notes_end_s.unwrap_or(0.0)),
                        fmt_dur(c.quality.audio_duration_s.unwrap_or(0.0))
                    ),
                });
            }
            planned_files.insert(
                new_rel.clone(),
                PlannedFile {
                    dest: new_rel.clone(),
                    src: Some(c.txt.clone()),
                    role: Role::Chart,
                    src_stamp: Some(c.stamp.clone()),
                    size: Some(out.bytes.len() as u64),
                    sha256: Some(sha_hex(&out.bytes)),
                    action: Action::Chart {
                        chart: format!("charts/{chart_name}"),
                    },
                },
            );
            used_files.insert(cand_file[w]);
            songs.push(PlannedSong {
                dir: dir.clone(),
                txt: new_rel,
                candidate: w,
                group: gid,
                origins,
                artist: c.artist.clone(),
                title: c.title.clone(),
                fixes,
                remaining,
                playable,
            });
        }
        // Files of losing charts in this folder, and extras.
        let mut loser_refs: HashSet<usize> = HashSet::new();
        for (ci, cf) in cand_folder.iter().enumerate() {
            if candidates[ci].source == source && *cf == folder && !ws.contains(&ci) {
                loser_refs.extend(media_file_idx[ci].values().copied());
            }
        }
        if let Some(list) = folder_files.get(&(source, folder.clone())) {
            for &fi in list {
                if referenced.contains(&fi) || used_files.contains(&fi) {
                    continue;
                }
                let f = &files[fi];
                if loser_refs.contains(&fi) {
                    loser_files.insert(fi);
                    continue;
                }
                if rules.drop_unreferenced {
                    skipped.push(Skipped {
                        path: f.abs.clone(),
                        size: f.stamp.size,
                        reason: SkipReason::Unreferenced,
                    });
                    continue;
                }
                let in_folder = f
                    .rel
                    .strip_prefix(&format!("{folder}/"))
                    .unwrap_or(&f.rel)
                    .to_string();
                let wanted = if rules.naming {
                    let flat = in_folder.replace('/', " - ");
                    match flat.rsplit_once('.') {
                        Some((b, e)) => naming::safe_file(b, e),
                        None => naming::safe_component(&flat),
                    }
                } else {
                    in_folder
                };
                let name = taken.reserve(&wanted, true, None);
                let dest_rel = format!("{dir}/{name}");
                used_files.insert(fi);
                planned_files.insert(
                    dest_rel.clone(),
                    PlannedFile {
                        dest: dest_rel,
                        src: Some(f.abs.clone()),
                        role: Role::Extra,
                        src_stamp: Some(f.stamp.clone()),
                        size: Some(f.stamp.size),
                        sha256: hashes.get(&fi).cloned(),
                        action: Action::Copy,
                    },
                );
            }
        }
    }

    // Losing charts and the files only they use.
    let winner_set: HashSet<usize> = winners.iter().map(|w| w.0).collect();
    for c in &candidates {
        if winner_set.contains(&c.id) {
            continue;
        }
        skipped.push(Skipped {
            path: c.txt.clone(),
            size: c.stamp.size,
            reason: SkipReason::DuplicateLoser,
        });
        loser_files.extend(media_file_idx[c.id].values().copied());
    }
    // Whole folders whose charts all lost.
    for ((source, folder), list) in &folder_files {
        let any_winner = winners
            .iter()
            .any(|(w, _, _)| candidates[*w].source == *source && cand_folder[*w] == *folder);
        if !any_winner {
            loser_files.extend(list.iter().copied());
        }
    }
    for fi in loser_files {
        if used_files.contains(&fi) {
            continue;
        }
        skipped.push(Skipped {
            path: files[fi].abs.clone(),
            size: files[fi].stamp.size,
            reason: SkipReason::LoserFolderFile,
        });
    }

    // 9. Suspicious media.
    for (fi, f) in &facts {
        let wf = &files[*fi];
        if wf.stamp.size == 0 {
            suspects.push(Suspect {
                kind: SuspectKind::EmptyFile,
                path: wf.abs.clone(),
                detail: "0 bytes".into(),
            });
        } else if let Some(e) = &f.error {
            suspects.push(Suspect {
                kind: SuspectKind::UnreadableMedia,
                path: wf.abs.clone(),
                detail: format!(
                    "{e} ({} bytes, written {})",
                    wf.stamp.size,
                    age(created_at, wf.ctime_s)
                ),
            });
        } else if let Some(e) = probe::truncation(f) {
            suspects.push(Suspect {
                kind: SuspectKind::Truncated,
                path: wf.abs.clone(),
                detail: format!("{e} (written {})", age(created_at, wf.ctime_s)),
            });
        } else if let Some(e) = probe::decode_warnings(f)
            && used_files.contains(fi)
        {
            suspects.push(Suspect {
                kind: SuspectKind::DecodeWarnings,
                path: wf.abs.clone(),
                detail: e.chars().take(200).collect(),
            });
        }
    }

    // 10. Video encoder speed and conversion estimates.
    let mut speed = None;
    if req.benchmark
        && let Some((fi, _)) = converted_src.iter().find(|(fi, k)| {
            *k == "video" && facts.get(fi).is_some_and(|f| !probe::video_remuxable(f))
        })
    {
        log("measuring the video encoder speed (10 s sample)");
        speed = benchmark_video(&files[*fi].abs, facts.get(fi));
    }
    if let Some((pix_rate, _)) = speed {
        conversions_s = 0.0;
        for pf in planned_files.values_mut() {
            if let Action::Convert {
                what, estimated_s, ..
            } = &mut pf.action
            {
                if what.starts_with("transcode video")
                    && let Some(f) = pf.src.as_ref().and_then(|s| {
                        facts
                            .iter()
                            .find(|(i, _)| files[**i].abs == *s)
                            .map(|x| x.1)
                    })
                {
                    let px = f64::from(f.width.unwrap_or(640) * f.height.unwrap_or(360));
                    *estimated_s = f.duration_s.unwrap_or(240.0) * 25.0 * px / pix_rate;
                }
                conversions_s += *estimated_s;
            }
        }
    }
    totals.video_encode_speed = speed.map(|s| s.1);
    totals.conversion_seconds_estimate = conversions_s;

    // 11. Re-stat every file: did anything change while planning?
    log("checking for files that changed while planning");
    let changed: Vec<Suspect> = files
        .par_iter()
        .filter_map(|f| {
            let now = std::fs::metadata(&f.abs).ok().map(|m| probe::stamp_of(&m));
            match now {
                Some(s) if s == f.stamp => None,
                Some(s) => Some(Suspect {
                    kind: SuspectKind::ChangedDuringPlanning,
                    path: f.abs.clone(),
                    detail: format!(
                        "size {} -> {} bytes while planning (copy in progress?)",
                        f.stamp.size, s.size
                    ),
                }),
                None => Some(Suspect {
                    kind: SuspectKind::ChangedDuringPlanning,
                    path: f.abs.clone(),
                    detail: "disappeared while planning".into(),
                }),
            }
        })
        .collect();
    suspects.extend(changed);
    suspects.sort_by(|a, b| (a.kind, &a.path).cmp(&(b.kind, &b.path)));
    suspects.dedup_by(|a, b| a.kind == b.kind && a.path == b.path);
    skipped.sort_by(|a, b| (a.reason, &a.path).cmp(&(b.reason, &b.path)));
    skipped.dedup_by(|a, b| a.path == b.path);

    // 12. Totals, savings, notes.
    let files_vec: Vec<PlannedFile> = planned_files.into_values().collect();
    totals.dest_files = files_vec.len();
    totals.dest_bytes_estimate = files_vec
        .iter()
        .map(|f| match &f.action {
            Action::Convert {
                what, duration_s, ..
            } => {
                let src_size = f.src_stamp.as_ref().map_or(0, |s| s.size);
                if what.starts_with("transcode video") {
                    (src_size as f64 * 0.8) as u64
                } else if what.starts_with("remux") {
                    src_size
                } else {
                    (duration_s.unwrap_or(240.0) * 245_000.0 / 8.0) as u64
                }
            }
            _ => f.size.unwrap_or(0),
        })
        .sum();
    totals.skipped_bytes = skipped.iter().map(|s| s.size).sum();
    let savings = savings_estimates(&files_vec, &facts, &files);
    let mut notes = Vec::new();
    let tools = [
        "oxipng",
        "optipng",
        "zopflipng",
        "pngcrush",
        "advpng",
        "jpegtran",
        "jpegoptim",
    ];
    let found: Vec<&str> = tools.iter().copied().filter(|t| which(t)).collect();
    if found.is_empty() {
        notes.push(format!(
            "No lossless image optimiser is installed ({}); images are copied as they are.",
            tools.join(", ")
        ));
    } else {
        notes.push(format!(
            "Lossless image optimisers available but not used by this version: {}",
            found.join(", ")
        ));
    }
    if sources.iter().any(|s| {
        files
            .iter()
            .filter(|f| sources[f.source].root == s.root)
            .any(|f| created_at - f.ctime_s < 600)
    }) {
        notes.push(
            "Some source files were written in the last 10 minutes: a copy may still be in progress. \
             Re-run the plan when it has finished (cached hashes make that fast)."
                .into(),
        );
    }
    let mut languages_after: BTreeMap<String, usize> = BTreeMap::new();
    for s in &songs {
        if let Some(pf) = files_vec.iter().find(|f| f.dest == s.txt)
            && let Action::Chart { chart } = &pf.action
            && let Ok(bytes) = std::fs::read(plan_dir.join(chart))
        {
            for l in song::parse(&bytes).song.headers.language {
                *languages_after.entry(l).or_default() += 1;
            }
        }
    }

    let id = sha_hex(format!("{created_at}{}{:?}", dest.display(), sources).as_bytes())[..16]
        .to_string();
    let plan = Plan {
        format: PLAN_FORMAT,
        id,
        created_at,
        dest,
        sources,
        options: req.options.clone(),
        candidates,
        groups,
        versions,
        songs,
        files: files_vec,
        skipped,
        suspects,
        savings,
        notes,
        languages_after,
        totals,
    };
    log(&format!(
        "plan ready in {:.1} s",
        started.elapsed().as_secs_f64()
    ));
    Ok(plan)
}

fn age(now: i64, t: i64) -> String {
    let d = now - t;
    if d < 3600 {
        format!("{} min ago", d / 60)
    } else if d < 86_400 * 2 {
        format!("{} h ago", d / 3600)
    } else {
        format!("{} days ago", d / 86_400)
    }
}

pub(crate) fn sha_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

/// Whether `tool` is on `PATH`. On Windows also with each `PATHEXT`
/// extension (`oxipng.exe`, `cjpeg.cmd`, …), as the shell would find it.
fn which(tool: &str) -> bool {
    let exts: Vec<String> = if cfg!(windows) {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        std::iter::once(String::new())
            .chain(
                pathext
                    .split(';')
                    .filter(|e| !e.is_empty())
                    .map(str::to_string),
            )
            .collect()
    } else {
        vec![String::new()]
    };
    std::env::var_os("PATH").is_some_and(|p| {
        std::env::split_paths(&p)
            .any(|d| exts.iter().any(|e| d.join(format!("{tool}{e}")).is_file()))
    })
}

/// The exact ffmpeg settings. Video: H.264 (libx264, preset slow, CRF 18,
/// yuv420p, High profile) + AAC 192 kbit/s in MP4 with faststart; H.264
/// that is only in the wrong container is remuxed without re-encoding.
/// Audio: MP3 (LAME VBR V0, ~245 kbit/s). Returns (description, args, estimated seconds).
pub fn conversion(role: Role, f: &MediaFacts, size: u64) -> (String, Vec<String>, f64) {
    let dur = f.duration_s.unwrap_or(240.0);
    let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
    let mut args = s(&["-nostdin", "-hide_banner", "-v", "error", "-y"]);
    if role == Role::Video {
        let legacy = ["avi", "mpeg", "flv", "asf", "mpegts"]
            .iter()
            .any(|c| f.container.split(',').any(|x| x == *c));
        if legacy {
            args.extend(s(&["-fflags", "+genpts"]));
        }
        args.extend(s(&["-i", "{in}", "-map", "0:v:0", "-map", "0:a:0?"]));
        let audio_args = if f.audio_codec.as_deref() == Some("aac") {
            s(&["-c:a", "copy"])
        } else {
            s(&["-c:a", "aac", "-b:a", "192k"])
        };
        if probe::video_remuxable(f) {
            args.extend(s(&["-c:v", "copy"]));
            args.extend(audio_args);
            args.extend(s(&["-movflags", "+faststart", "{out}"]));
            let what = format!(
                "remux video {}/{} into MP4 (no re-encoding)",
                f.video_codec.as_deref().unwrap_or("?"),
                f.container.split(',').next().unwrap_or("?")
            );
            return (what, args, size as f64 / 150e6 + 1.0);
        }
        let mut vf = String::new();
        if f.interlaced {
            vf.push_str("yadif,");
        }
        vf.push_str("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        args.extend(s(&[
            "-c:v",
            "libx264",
            "-preset",
            "slow",
            "-crf",
            "18",
            "-profile:v",
            "high",
            "-pix_fmt",
            "yuv420p",
            "-vf",
        ]));
        args.push(vf);
        args.extend(audio_args);
        args.extend(s(&[
            "-max_muxing_queue_size",
            "1024",
            "-movflags",
            "+faststart",
            "{out}",
        ]));
        let px = f64::from(f.width.unwrap_or(640) * f.height.unwrap_or(360));
        // Default estimate: about 2.5 Mpx·frames/s per... refined by the benchmark.
        let est = dur * 25.0 * px / 12e6;
        let what = format!(
            "transcode video {}/{} {}x{} to H.264 (libx264 slow CRF 18) + AAC 192k in MP4",
            f.video_codec.as_deref().unwrap_or("?"),
            f.container.split(',').next().unwrap_or("?"),
            f.width.unwrap_or(0),
            f.height.unwrap_or(0)
        );
        (what, args, est)
    } else {
        args.extend(s(&[
            "-i",
            "{in}",
            "-map",
            "0:a:0",
            "-map_metadata",
            "0",
            "-c:a",
            "libmp3lame",
            "-q:a",
            "0",
            "-id3v2_version",
            "3",
            "-f",
            "mp3",
            "{out}",
        ]));
        let what = format!(
            "convert audio {} to MP3 (LAME VBR V0)",
            f.audio_codec.as_deref().unwrap_or("?")
        );
        (what, args, dur / 40.0 + 0.5)
    }
}

/// Encodes 10 s of `path` with the transcode settings; returns
/// (pixel·frames per second, × realtime).
fn benchmark_video(path: &Path, f: Option<&MediaFacts>) -> Option<(f64, f64)> {
    let f = f?;
    let tmp = std::env::temp_dir().join(format!("ultragecko-bench-{}.mp4", std::process::id()));
    let (_, args, _) = conversion(Role::Video, f, 0);
    let args: Vec<String> = args
        .into_iter()
        .map(|a| match a.as_str() {
            "{in}" => path.to_string_lossy().into_owned(),
            "{out}" => tmp.to_string_lossy().into_owned(),
            _ => a,
        })
        .collect();
    let mut full = vec!["-t".to_string(), "10".to_string()];
    // `-t` must come after `-i` to limit the output.
    full.clear();
    let pos = args.iter().position(|a| a == "-i").unwrap_or(0) + 2;
    full.extend(args[..pos].iter().cloned());
    full.extend(["-t".to_string(), "10".to_string()]);
    full.extend(args[pos..].iter().cloned());
    let t = Instant::now();
    let ok = std::process::Command::new("ffmpeg")
        .args(&full)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok()?
        .success();
    let el = t.elapsed().as_secs_f64();
    let _ = std::fs::remove_file(&tmp);
    if !ok || el <= 0.0 {
        return None;
    }
    let secs = f.duration_s.unwrap_or(10.0).min(10.0);
    let px = f64::from(f.width.unwrap_or(640) * f.height.unwrap_or(360));
    Some((secs * 25.0 * px / el, secs / el))
}

/// What lossy-but-transparent re-encoding could save (reported, not done).
fn savings_estimates(
    planned: &[PlannedFile],
    facts: &HashMap<usize, MediaFacts>,
    files: &[WalkFile],
) -> Vec<SavingsEstimate> {
    let by_path: HashMap<&Path, &MediaFacts> = facts
        .iter()
        .map(|(i, f)| (files[*i].abs.as_path(), f))
        .collect();
    let mut big_video = SavingsEstimate {
        item: "videos above 1080p".into(),
        how: "re-encode to 1080p H.264 CRF 20 (~5 Mbit/s)".into(),
        ..Default::default()
    };
    let mut fat_video = SavingsEstimate {
        item: "videos with a bitrate over twice what H.264 CRF 20 needs for their size".into(),
        how: "re-encode to H.264 CRF 20 (about 5 / 2.5 / 1.2 Mbit/s for 1080p / 720p / SD)".into(),
        ..Default::default()
    };
    let mut lossless_audio = SavingsEstimate {
        item: "WAV/FLAC audio".into(),
        how: "encode to MP3 VBR V0 (~245 kbit/s) or AAC 256k".into(),
        ..Default::default()
    };
    let mut big_audio = SavingsEstimate {
        item: "MP3/AAC/Ogg audio above 256 kbit/s".into(),
        how: "re-encode to 192 kbit/s (transparent for karaoke playback)".into(),
        ..Default::default()
    };
    let mut big_images = SavingsEstimate {
        item: "cover/background images over 500 KB".into(),
        how: "save as JPEG quality 90 at most 1000 px wide (~150-300 KB)".into(),
        ..Default::default()
    };
    let mut extras = SavingsEstimate {
        item: "files no chart references (kept by default)".into(),
        how: "drop them (`--rule drop_unreferenced=on`, not lossy for the game)".into(),
        ..Default::default()
    };
    for pf in planned {
        if !matches!(pf.action, Action::Copy) {
            continue;
        }
        let Some(src) = pf.src.as_deref() else {
            continue;
        };
        let size = pf.size.unwrap_or(0);
        if pf.role == Role::Extra {
            extras.files += 1;
            extras.bytes_now += size;
            continue;
        }
        let Some(f) = by_path.get(src) else { continue };
        let dur = f.duration_s.unwrap_or(0.0);
        match pf.role {
            Role::Video => {
                let h = f.height.unwrap_or(0);
                let model = if h > 720 {
                    5e6
                } else if h > 480 {
                    2.5e6
                } else {
                    1.2e6
                };
                let after = (dur * 5e6 / 8.0) as u64;
                if h > 1080 && after < size {
                    big_video.files += 1;
                    big_video.bytes_now += size;
                    big_video.bytes_after += after;
                } else {
                    let model_bytes = (dur * model / 8.0) as u64;
                    if dur > 0.0 && size > model_bytes * 2 {
                        fat_video.files += 1;
                        fat_video.bytes_now += size;
                        fat_video.bytes_after += model_bytes;
                    }
                }
            }
            Role::Audio | Role::Vocals | Role::Instrumental => {
                let codec = f.audio_codec.as_deref().unwrap_or("");
                if probe::is_lossless(codec) {
                    lossless_audio.files += 1;
                    lossless_audio.bytes_now += size;
                    lossless_audio.bytes_after += (dur * 245_000.0 / 8.0) as u64;
                } else if f.audio_bit_rate.or(f.bit_rate).unwrap_or(0) > 260_000 && dur > 0.0 {
                    big_audio.files += 1;
                    big_audio.bytes_now += size;
                    big_audio.bytes_after += (dur * 192_000.0 / 8.0) as u64;
                }
            }
            Role::Cover | Role::Background if size > 500_000 => {
                big_images.files += 1;
                big_images.bytes_now += size;
                big_images.bytes_after += size.min(250_000);
            }
            _ => {}
        }
    }
    vec![
        big_video,
        fat_video,
        lossless_audio,
        big_audio,
        big_images,
        extras,
    ]
    .into_iter()
    .filter(|s| s.files > 0)
    .collect()
}

/// Writes `plan.json`.
pub fn write_plan(plan: &Plan, plan_dir: &Path) -> anyhow::Result<()> {
    let tmp = plan_dir.join("plan.json.tmp");
    let f = std::fs::File::create(&tmp)?;
    let mut w = std::io::BufWriter::new(f);
    serde_json::to_writer_pretty(&mut w, plan)?;
    use std::io::Write;
    w.flush()?;
    drop(w);
    crate::fsutil::rename_replacing(&tmp, &plan_dir.join("plan.json"))?;
    Ok(())
}

/// Reads `plan.json`.
pub fn read_plan(plan_dir: &Path) -> anyhow::Result<Plan> {
    let p = plan_dir.join("plan.json");
    let bytes = std::fs::read(&p).with_context(|| format!("read {}", p.display()))?;
    let plan: Plan =
        serde_json::from_slice(&bytes).with_context(|| format!("parse {}", p.display()))?;
    if plan.format != PLAN_FORMAT {
        bail!(
            "plan format {} is not supported (expected {PLAN_FORMAT}); re-run plan",
            plan.format
        );
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::loose_key;

    #[test]
    fn loose_keys() {
        assert_eq!(
            loose_key("ABBA - Does Your Mother Know\u{F025}.mp3"),
            loose_key("ABBA - Does Your Mother Know?.mp3")
        );
        assert_eq!(
            loose_key("Born in the U.S.A_DiskStation_Oct-04-2345-2017_CaseConflict.mp3"),
            loose_key("Born in the U.S.A.mp3")
        );
        assert_eq!(
            loose_key("Die Ã„rzte - Junge.mp3"),
            loose_key("Die Ärzte - Junge.mp3")
        );
        assert_ne!(loose_key("a.mp3"), loose_key("b.mp3"));
    }
}
