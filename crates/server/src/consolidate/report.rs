//! The readable plan summary (`report.md`).

use std::{
    collections::{BTreeMap, HashMap},
    fmt::Write as _,
};

use super::model::*;

fn gb(b: u64) -> String {
    if b >= 1_000_000_000 {
        format!("{:.1} GB", b as f64 / 1e9)
    } else {
        format!("{:.0} MB", b as f64 / 1e6)
    }
}

fn hms(s: f64) -> String {
    let s = s.round() as u64;
    if s < 3600 {
        format!("{} min {:02} s", s / 60, s % 60)
    } else {
        format!("{} h {:02} min", s / 3600, (s % 3600) / 60)
    }
}

fn short(p: &std::path::Path, plan: &Plan) -> String {
    for s in &plan.sources {
        if let Ok(r) = p.strip_prefix(&s.root) {
            return format!("[{}] {}", s.origin, r.display());
        }
    }
    p.display().to_string()
}

/// Renders the report.
pub fn render(plan: &Plan) -> String {
    let mut o = String::new();
    let c = &plan.candidates;
    let _ = writeln!(o, "# Library merge plan\n");
    let _ = writeln!(
        o,
        "Plan `{}`, destination `{}`. Nothing has been copied yet: `ultragecko library apply <this folder>` \
         carries out exactly this plan.\n",
        plan.id,
        plan.dest.display()
    );

    // Headline.
    let playable = plan.songs.iter().filter(|s| s.playable).count();
    let dropped_identical: usize = plan
        .groups
        .iter()
        .flat_map(|g| &g.losers)
        .filter(|l| l.relation == Relation::Identical)
        .count();
    let dropped_other: usize = plan
        .groups
        .iter()
        .flat_map(|g| &g.losers)
        .filter(|l| l.relation != Relation::Identical)
        .count();
    let _ = writeln!(o, "## In short\n");
    let _ = writeln!(
        o,
        "- **{}** charts found in {} sources; the merged library gets **{} songs** ({} playable).",
        c.len(),
        plan.sources.len(),
        plan.songs.len(),
        playable
    );
    let _ = writeln!(
        o,
        "- {} copies are exact duplicates and are dropped; {} other copies lose against a better copy \
         of the same song (listed below, nothing is dropped silently).",
        dropped_identical, dropped_other
    );
    let _ = writeln!(
        o,
        "- Size: sources {} -> new library about {} ({} files).",
        gb(plan.totals.source_bytes),
        gb(plan.totals.dest_bytes_estimate),
        plan.totals.dest_files
    );
    let conv: Vec<&PlannedFile> = plan
        .files
        .iter()
        .filter(|f| matches!(f.action, Action::Convert { .. }))
        .collect();
    let _ = writeln!(
        o,
        "- {} media files will be converted (estimated {} of computing).",
        conv.len(),
        hms(plan.totals.conversion_seconds_estimate)
    );
    let _ = writeln!(
        o,
        "- {} suspicious findings (see the last section).\n",
        plan.suspects.len()
    );
    let _ = writeln!(
        o,
        "Duplicate policy: **{}**: {}.\n",
        plan.options.policy.as_str(),
        plan.options.policy.describe()
    );

    // Per source.
    let _ = writeln!(o, "## Sources\n");
    let _ = writeln!(
        o,
        "| # | Origin | Folder | Charts | Kept | Exact copies dropped | Lost to a better copy |"
    );
    let _ = writeln!(o, "|---|---|---|---:|---:|---:|---:|");
    let winners: std::collections::HashSet<usize> =
        plan.songs.iter().map(|s| s.candidate).collect();
    let mut loser_rel: HashMap<usize, Relation> = HashMap::new();
    for g in &plan.groups {
        for l in &g.losers {
            loser_rel.insert(l.candidate, l.relation);
        }
    }
    for (i, s) in plan.sources.iter().enumerate() {
        let mine: Vec<&Candidate> = c.iter().filter(|x| x.source == i).collect();
        let kept = mine.iter().filter(|x| winners.contains(&x.id)).count();
        let ident = mine
            .iter()
            .filter(|x| loser_rel.get(&x.id) == Some(&Relation::Identical))
            .count();
        let other = mine
            .iter()
            .filter(|x| matches!(loser_rel.get(&x.id), Some(r) if *r != Relation::Identical))
            .count();
        let _ = writeln!(
            o,
            "| {} | {} | `{}` | {} | {} | {} | {} |",
            i + 1,
            s.origin,
            s.root.display(),
            mine.len(),
            kept,
            ident,
            other
        );
    }
    let _ = writeln!(
        o,
        "\nSongs in the merged library per origin (a song from two libraries counts for both):\n"
    );
    let mut per_origin: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for s in &plan.songs {
        for og in &s.origins {
            let e = per_origin.entry(og.as_str()).or_default();
            e.0 += 1;
            if s.origins.len() == 1 {
                e.1 += 1;
            }
        }
    }
    let _ = writeln!(o, "| Origin | Songs | Only from this origin |");
    let _ = writeln!(o, "|---|---:|---:|");
    for (og, (n, only)) in &per_origin {
        let _ = writeln!(o, "| {og} | {n} | {only} |");
    }
    let multi = plan.songs.iter().filter(|s| s.origins.len() > 1).count();
    let _ = writeln!(o, "\n{multi} songs come from more than one origin.\n");

    // Duplicates.
    let _ = writeln!(o, "## Duplicates\n");
    let mut by_class: BTreeMap<Relation, usize> = BTreeMap::new();
    for g in &plan.groups {
        *by_class.entry(g.class).or_default() += 1;
    }
    let _ = writeln!(o, "| Group class | Groups |");
    let _ = writeln!(o, "|---|---:|");
    for (k, v) in &by_class {
        let _ = writeln!(o, "| {} | {v} |", k.label());
    }
    let _ = writeln!(
        o,
        "| distinct versions of one name, all kept | {} |\n",
        plan.versions.len()
    );
    let borrowed: usize = plan
        .groups
        .iter()
        .filter(|g| !g.borrowed.is_empty())
        .count();
    let _ = writeln!(
        o,
        "Combined copies (winner's chart with another copy's video/cover/background): {borrowed}.\n"
    );
    let _ = writeln!(o, "### Non-identical groups: winner and why\n");
    let mut ng: Vec<&DuplicateGroup> = plan
        .groups
        .iter()
        .filter(|g| g.class != Relation::Identical)
        .collect();
    ng.sort_by_key(|g| g.name.to_lowercase());
    for g in ng {
        let w = &c[g.winner];
        let _ = writeln!(o, "- **{}**: kept {} `{}`", g.name, w.origin, w.rel);
        for l in &g.losers {
            let lc = &c[l.candidate];
            let _ = writeln!(
                o,
                "  - dropped {} `{}` ({}): {}",
                lc.origin,
                lc.rel,
                l.relation.label(),
                l.reason
            );
        }
        for b in &g.borrowed {
            let _ = writeln!(o, "  - combined: {b}");
        }
        for b in &g.not_borrowed {
            let _ = writeln!(o, "  - {b}");
        }
    }
    let ident: Vec<&DuplicateGroup> = plan
        .groups
        .iter()
        .filter(|g| g.class == Relation::Identical)
        .collect();
    let mut pairs: BTreeMap<String, usize> = BTreeMap::new();
    for g in &ident {
        let mut os: Vec<&str> = std::iter::once(c[g.winner].origin.as_str())
            .chain(g.losers.iter().map(|l| c[l.candidate].origin.as_str()))
            .collect();
        os.sort();
        *pairs.entry(os.join(" + ")).or_default() += 1;
    }
    let _ = writeln!(o, "\n### Identical groups (same chart, same media)\n");
    for (k, v) in &pairs {
        let _ = writeln!(o, "- {k}: {v}");
    }
    if !plan.versions.is_empty() {
        let _ = writeln!(o, "\n### Distinct versions kept side by side\n");
        for v in &plan.versions {
            let kept: Vec<String> = v
                .kept
                .iter()
                .map(|&k| format!("{} `{}`", c[k].origin, c[k].rel))
                .collect();
            let _ = writeln!(o, "- **{}**: {} ({})", v.name, kept.join(", "), v.why);
        }
    }

    // Fixes.
    let _ = writeln!(o, "\n## Fixes (library doctor)\n");
    let _ = writeln!(o, "Rules (switch with `--rule NAME=on|off`):\n");
    let r = &plan.options.rules;
    let state = |b: bool| if b { "on" } else { "off" };
    let rows: Vec<(&str, String)> = vec![
        ("utf8", state(r.utf8).into()),
        ("eol", format!("{:?}", r.eol).to_lowercase()),
        ("mojibake", state(r.mojibake).into()),
        ("language", state(r.language).into()),
        ("metadata_case", state(r.metadata_case).into()),
        ("explicit_duet", state(r.explicit_duet).into()),
        ("invalid_version", state(r.invalid_version).into()),
        ("media_case", state(r.media_case).into()),
        ("drop_missing_media", state(r.drop_missing_media).into()),
        ("parser_corrections", state(r.parser_corrections).into()),
        ("naming", state(r.naming).into()),
        ("junk", state(r.junk).into()),
        ("highscores", state(r.highscores).into()),
        ("origin_header", state(r.origin_header).into()),
        ("drop_unreferenced", state(r.drop_unreferenced).into()),
        ("convert_media", state(r.convert_media).into()),
    ];
    let mut per_rule: BTreeMap<String, (usize, usize, Vec<String>)> = BTreeMap::new();
    for s in &plan.songs {
        let mut seen = std::collections::HashSet::new();
        for f in &s.fixes {
            let e = per_rule.entry(f.rule.clone()).or_default();
            e.1 += 1;
            if seen.insert(f.rule.clone()) {
                e.0 += 1;
            }
            if e.2.len() < 3 {
                e.2.push(format!(
                    "{} - {}: `{}` -> `{}`",
                    s.artist, s.title, f.before, f.after
                ));
            }
        }
    }
    let _ = writeln!(
        o,
        "| Rule | Setting | Songs changed | Changes | What it does |"
    );
    let _ = writeln!(o, "|---|---|---:|---:|---|");
    for (name, setting) in &rows {
        let desc = RULES.iter().find(|x| x.0 == *name).map_or("", |x| x.1);
        let (songs, n, _) = per_rule.get(*name).cloned().unwrap_or_default();
        let _ = writeln!(o, "| {name} | {setting} | {songs} | {n} | {desc} |");
    }
    if let Some((songs, n, _)) = per_rule.get("combine") {
        let _ = writeln!(
            o,
            "| combine | (policy) | {songs} | {n} | media taken from another copy |"
        );
    }
    let _ = writeln!(o, "\nExamples:\n");
    for (rule, (_, _, ex)) in &per_rule {
        let _ = writeln!(o, "- **{rule}**");
        for e in ex {
            let _ = writeln!(o, "  - {}", e.replace('\n', " "));
        }
    }
    if !plan.languages_after.is_empty() {
        let mut langs: Vec<(&String, &usize)> = plan.languages_after.iter().collect();
        langs.sort_by(|a, b| b.1.cmp(a.1));
        let l: Vec<String> = langs.iter().map(|(k, v)| format!("{k} {v}")).collect();
        let _ = writeln!(o, "\n#LANGUAGE values after the fixes: {}.", l.join(", "));
    }

    // Conversions.
    let _ = writeln!(o, "\n## Conversions (the only lossy step)\n");
    let mut kinds: BTreeMap<String, (usize, u64)> = BTreeMap::new();
    for f in &conv {
        if let Action::Convert { what, .. } = &f.action {
            let key = what.split(' ').take(3).collect::<Vec<_>>().join(" ");
            let e = kinds.entry(key).or_default();
            e.0 += 1;
            e.1 += f.src_stamp.as_ref().map_or(0, |s| s.size);
        }
    }
    if conv.is_empty() {
        let _ = writeln!(o, "None.");
    } else {
        for (k, (n, b)) in &kinds {
            let _ = writeln!(o, "- {k}: {n} files ({})", gb(*b));
        }
        let _ = writeln!(
            o,
            "\nEstimated time: {} ({}). Settings: video H.264 (libx264 `-preset slow -crf 18 -profile:v high -pix_fmt yuv420p`, \
             deinterlaced with yadif when flagged interlaced) + AAC 192 kbit/s in MP4 with `+faststart`; H.264 in a wrong container \
             is only remuxed; audio to MP3 LAME VBR `-q:a 0` (V0, ~245 kbit/s). Originals are kept in `_originals` when apply \
             gets `--keep-originals`.\n",
            hms(plan.totals.conversion_seconds_estimate),
            match plan.totals.video_encode_speed {
                Some(s) => format!("encoder measured at {s:.1}x realtime on a sample"),
                None => "not measured; rough default".into(),
            }
        );
        for f in conv.iter().take(400) {
            if let (Action::Convert { what, .. }, Some(src)) = (&f.action, &f.src) {
                let _ = writeln!(o, "- `{}` -> `{}`: {what}", short(src, plan), f.dest);
            }
        }
    }

    // Space.
    let _ = writeln!(o, "\n## Space\n");
    let _ = writeln!(
        o,
        "- Sources: {} in {} files.",
        gb(plan.totals.source_bytes),
        plan.totals.source_files
    );
    let _ = writeln!(
        o,
        "- New library: about {} in {} files.",
        gb(plan.totals.dest_bytes_estimate),
        plan.totals.dest_files
    );
    let _ = writeln!(o, "- Not copied: {}:\n", gb(plan.totals.skipped_bytes));
    let mut sk: BTreeMap<SkipReason, (usize, u64, Vec<String>)> = BTreeMap::new();
    for s in &plan.skipped {
        let e = sk.entry(s.reason).or_default();
        e.0 += 1;
        e.1 += s.size;
        if e.2.len() < 3 {
            e.2.push(short(&s.path, plan));
        }
    }
    let _ = writeln!(o, "| Reason | Files | Size | Examples |");
    let _ = writeln!(o, "|---|---:|---:|---|");
    for (k, (n, b, ex)) in &sk {
        let _ = writeln!(
            o,
            "| {} | {n} | {} | {} |",
            k.label(),
            gb(*b),
            ex.join("; ")
        );
    }
    let _ = writeln!(
        o,
        "\nEvery skipped file is listed in `plan.json` (`skipped`). Losing duplicates (except exact copies) can be copied to a \
         `_duplicates` folder outside the library with `apply --duplicates`.\n"
    );
    let _ = writeln!(
        o,
        "### What lossy but transparent re-encoding could save (not done)\n"
    );
    if plan.savings.is_empty() {
        let _ = writeln!(o, "Nothing notable.");
    } else {
        let _ = writeln!(o, "| What | Files | Now | After (estimate) | Saves | How |");
        let _ = writeln!(o, "|---|---:|---:|---:|---:|---|");
        for s in &plan.savings {
            let _ = writeln!(
                o,
                "| {} | {} | {} | {} | {} | {} |",
                s.item,
                s.files,
                gb(s.bytes_now),
                if s.bytes_after > 0 {
                    gb(s.bytes_after)
                } else {
                    "-".into()
                },
                gb(s.bytes_now.saturating_sub(s.bytes_after)),
                s.how
            );
        }
    }
    for n in &plan.notes {
        let _ = writeln!(o, "\n> {n}");
    }

    // Suspicious.
    let _ = writeln!(o, "\n## Suspicious\n");
    let mut sus: BTreeMap<SuspectKind, Vec<&Suspect>> = BTreeMap::new();
    for s in &plan.suspects {
        sus.entry(s.kind).or_default().push(s);
    }
    if sus.is_empty() {
        let _ = writeln!(o, "Nothing.");
    }
    for (k, list) in &sus {
        let _ = writeln!(o, "### {} ({})\n", k.label(), list.len());
        for s in list.iter().take(40) {
            let _ = writeln!(o, "- `{}`: {}", short(&s.path, plan), s.detail);
        }
        if list.len() > 40 {
            let _ = writeln!(o, "- ... {} more in plan.json", list.len() - 40);
        }
        let _ = writeln!(o);
    }
    o
}
