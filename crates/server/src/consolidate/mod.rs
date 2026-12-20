//! Merging several song libraries into one (`ultragecko library plan` and
//! `ultragecko library apply`).
//!
//! `plan` reads the sources (never writing to them), groups duplicates,
//! picks winners by a selectable policy, prepares fixed charts, names and
//! conversions, and writes `plan.json`, `report.md` and the prepared charts
//! into a plan directory. `apply` executes exactly that plan into an empty
//! destination, resumably, and verifies the result.
//!
//! - [`identity`]: name-based identity (artist/title normalisation, variants).
//! - [`mojibake`]: repair of mis-decoded UTF-8.
//! - [`doctor`]: the per-chart fix rules.
//! - [`naming`]: safe folder/file names and collisions.
//! - [`probe`]: hashing and ffprobe, cached in the plan directory.
//! - [`planner`]: the plan itself; [`report`]: `report.md`; [`apply`].

pub mod apply;
pub mod doctor;
pub mod identity;
pub mod model;
pub mod mojibake;
pub mod naming;
pub mod planner;
pub mod probe;
pub mod report;

pub use apply::{ApplyOptions, ApplyReport, apply};
pub use model::{Plan, PlanOptions, Policy, Rules, SourceSpec};
pub use planner::{PlanRequest, plan, read_plan, write_plan};

/// Plans and writes `plan.json` and `report.md`.
pub fn plan_and_write(req: &PlanRequest, log: planner::Log) -> anyhow::Result<Plan> {
    let p = plan(req, log)?;
    write_plan(&p, &req.plan_dir)?;
    std::fs::write(req.plan_dir.join("report.md"), report::render(&p))?;
    Ok(p)
}
