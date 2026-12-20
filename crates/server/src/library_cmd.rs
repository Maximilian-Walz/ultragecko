//! `ultragecko library plan|apply`: merge song libraries (see
//! `ultragecko_server::consolidate`).

use std::path::PathBuf;

use clap::{Args, Subcommand};
use ultragecko_server::consolidate::{
    self, ApplyOptions, PlanOptions, PlanRequest, Policy, Rules, SourceSpec, model::RULES,
};

#[derive(Args, Debug)]
pub struct LibraryArgs {
    #[command(subcommand)]
    cmd: LibraryCmd,
}

#[derive(Subcommand, Debug)]
enum LibraryCmd {
    /// Analyse sources and write a merge plan (writes nothing to DEST).
    Plan(PlanArgs),
    /// Execute a plan into its (empty or absent) destination.
    Apply(ApplyArgs),
}

#[derive(Args, Debug)]
struct PlanArgs {
    /// Source library `DIR=ORIGIN` (repeatable; earlier sources win ties).
    /// A hidden directory can be given explicitly; nested source roots are
    /// excluded from their parent source.
    #[arg(long = "source", value_name = "DIR=ORIGIN", required = true)]
    sources: Vec<String>,
    /// Destination library (must be empty or absent when applying).
    #[arg(long, value_name = "DEST")]
    into: PathBuf,
    /// Where to write plan.json, report.md, prepared charts and the cache.
    #[arg(long, value_name = "PLAN_DIR")]
    out: PathBuf,
    /// Duplicate policy: quality (default), source-order, newest, keep-all.
    #[arg(long, default_value = "quality")]
    policy: String,
    /// Never combine the winner's chart with another copy's video/cover/background.
    #[arg(long)]
    no_combine: bool,
    /// Switch a fix rule, e.g. `--rule mojibake=off`, `--rule eol=crlf` (repeatable).
    #[arg(long = "rule", value_name = "NAME=on|off")]
    rules: Vec<String>,
    /// Skip measuring the video encoder speed.
    #[arg(long)]
    no_benchmark: bool,
}

#[derive(Args, Debug)]
struct ApplyArgs {
    /// The plan directory written by `plan`.
    plan_dir: PathBuf,
    /// Also copy losing duplicates to a `_duplicates` folder (outside the library).
    #[arg(long)]
    duplicates: bool,
    /// Folder for `--duplicates` (default: <PLAN_DIR>/_duplicates).
    #[arg(long)]
    duplicates_dir: Option<PathBuf>,
    /// Keep the originals of converted files (default folder <PLAN_DIR>/_originals).
    #[arg(long)]
    keep_originals: bool,
    #[arg(long)]
    originals_dir: Option<PathBuf>,
    /// Parallel ffmpeg conversions.
    #[arg(long, default_value_t = 2)]
    jobs: usize,
    /// Verify sizes only instead of re-hashing every file.
    #[arg(long)]
    quick_verify: bool,
}

fn log(msg: &str) {
    eprintln!("{msg}");
}

pub fn run(args: LibraryArgs) -> anyhow::Result<()> {
    // Without them every media file would be reported unreadable: say so up front.
    require_tools(&["ffprobe", "ffmpeg"])?;
    match args.cmd {
        LibraryCmd::Plan(a) => plan(a),
        LibraryCmd::Apply(a) => apply(a),
    }
}

/// Fails with an install hint unless every tool runs (`<tool> -version`).
fn require_tools(tools: &[&str]) -> anyhow::Result<()> {
    let missing: Vec<&str> = tools
        .iter()
        .copied()
        .filter(|t| {
            !std::process::Command::new(t)
                .arg("-version")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    anyhow::bail!(
        "`ultragecko library` needs {} (part of FFmpeg, https://ffmpeg.org/download.html), \
         which could not be run. Install FFmpeg so that ffmpeg and ffprobe are on the PATH \
         (Debian/Ubuntu: `sudo apt install ffmpeg`; Windows: a build linked from that page), \
         then try again. The game itself does not need FFmpeg.",
        missing.join(" and ")
    )
}

fn plan(a: PlanArgs) -> anyhow::Result<()> {
    let mut sources = Vec::new();
    for s in &a.sources {
        let (dir, origin) = s
            .rsplit_once('=')
            .ok_or_else(|| anyhow::anyhow!("--source {s:?}: expected DIR=ORIGIN"))?;
        if origin.trim().is_empty() || origin.contains(',') {
            anyhow::bail!("--source {s:?}: origin must be a non-empty name without commas");
        }
        sources.push(SourceSpec {
            root: PathBuf::from(dir),
            origin: origin.trim().to_string(),
        });
    }
    let policy = Policy::parse(&a.policy).ok_or_else(|| {
        anyhow::anyhow!(
            "unknown policy {:?}; one of: {}",
            a.policy,
            Policy::ALL.map(Policy::as_str).join(", ")
        )
    })?;
    let mut rules = Rules::default();
    for r in &a.rules {
        rules.set(r).map_err(|e| {
            let names: Vec<String> = RULES.iter().map(|(n, d)| format!("  {n}: {d}")).collect();
            anyhow::anyhow!("{e}\n{}", names.join("\n"))
        })?;
    }
    let req = PlanRequest {
        sources,
        dest: a.into,
        plan_dir: a.out.clone(),
        options: PlanOptions {
            policy,
            combine: !a.no_combine,
            rules,
        },
        benchmark: !a.no_benchmark,
    };
    let p = consolidate::plan_and_write(&req, &log)?;
    println!(
        "{} charts -> {} songs ({} playable), {} duplicate groups, {} conversions, {} suspicious findings",
        p.candidates.len(),
        p.songs.len(),
        p.songs.iter().filter(|s| s.playable).count(),
        p.groups.len(),
        p.files
            .iter()
            .filter(|f| matches!(f.action, consolidate::model::Action::Convert { .. }))
            .count(),
        p.suspects.len()
    );
    println!("plan:   {}", a.out.join("plan.json").display());
    println!("report: {}", a.out.join("report.md").display());
    Ok(())
}

fn apply(a: ApplyArgs) -> anyhow::Result<()> {
    let opts = ApplyOptions {
        plan_dir: a.plan_dir.clone(),
        duplicates: a.duplicates,
        duplicates_dir: a.duplicates_dir,
        keep_originals: a.keep_originals,
        originals_dir: a.originals_dir,
        jobs: a.jobs,
        verify_hash: !a.quick_verify,
    };
    let r = consolidate::apply(&opts, &log)?;
    println!(
        "copied {}, converted {}, already done {}, failed {}; verified {} files ({} problems); \
         {} playable songs, {} not playable; {} unexpected files",
        r.copied,
        r.converted,
        r.already_done,
        r.failed.len(),
        r.verified_files,
        r.verify_failures.len(),
        r.songs_playable,
        r.songs_unplayable.len(),
        r.unexpected_files.len()
    );
    println!(
        "log: {}",
        a.plan_dir.join("apply").join("apply-log.md").display()
    );
    if !r.failed.is_empty() || !r.verify_failures.is_empty() {
        anyhow::bail!("apply finished with errors; see the log");
    }
    Ok(())
}
