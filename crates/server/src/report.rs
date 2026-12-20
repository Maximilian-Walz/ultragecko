//! Output of `ultragecko scan`: runs a scan with live progress, then prints
//! a readable summary of the whole index.

use std::{
    io::{IsTerminal, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use ultragecko_server::library::{Library, ScanSummary};

/// `1234567` → `"1,234,567"`.
fn n(v: u64) -> String {
    let s = v.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn pct(part: u64, whole: u64) -> String {
    if whole == 0 {
        String::new()
    } else {
        format!("{:5.1}%", part as f64 * 100.0 / whole as f64)
    }
}

fn secs(ms: u64) -> String {
    format!("{:.2} s", ms as f64 / 1000.0)
}

/// Scans and prints the summary.
pub fn print_scan(library: &Arc<Library>, index: &Path, examples: usize) -> anyhow::Result<()> {
    println!("ultragecko library scan");
    println!("  index      {}", index.display());
    for root in library.roots() {
        println!("  library    {}", root.display());
    }
    println!();

    let done = Arc::new(AtomicBool::new(false));
    let ticker = std::io::stderr().is_terminal().then(|| {
        let (lib, done) = (Arc::clone(library), Arc::clone(&done));
        std::thread::spawn(move || {
            while !done.load(Ordering::Relaxed) {
                let s = lib.scan_status();
                eprint!(
                    "\r  {:<9} {} .txt files found, {} of {} parsed   ",
                    s.phase,
                    n(s.files_found),
                    n(s.parsed),
                    n(s.to_parse)
                );
                let _ = std::io::stderr().flush();
                std::thread::sleep(Duration::from_millis(200));
            }
            eprint!("\r{:79}\r", "");
        })
    });
    let result = library.scan_blocking();
    done.store(true, Ordering::Relaxed);
    if let Some(t) = ticker {
        let _ = t.join();
    }
    let report = result?.ok_or_else(|| anyhow::anyhow!("another scan is already running"))?;

    println!(
        "Scan finished in {} (listing files {}, reading + parsing {}, writing {}, audio probing {})",
        secs(report.duration_ms),
        secs(report.walk_ms),
        secs(report.parse_ms),
        secs(report.write_ms),
        secs(report.probe_ms)
    );
    let rows = [
        (".txt files", report.txt_files, ""),
        ("parsed", report.parsed, "new or changed"),
        (
            "unchanged",
            report.unchanged,
            "skipped: same size and modification time",
        ),
        (
            "removed",
            report.removed,
            "gone from disk since the last scan",
        ),
        (
            "not songs",
            report.not_songs,
            ".txt files without UltraStar headers (readmes etc.)",
        ),
        ("unreadable", report.unreadable, "see below"),
    ];
    for (label, v, note) in rows {
        if v > 0 || label == ".txt files" || label == "parsed" {
            println!("  {label:<12} {:>9}   {note}", n(v));
        }
    }
    for name in &report.unavailable_libraries {
        println!("  ! library {name:?} is unreadable or empty; kept its previously indexed songs");
    }
    println!();

    let summary = library.scan_summary(examples)?;
    print_summary(&summary);
    Ok(())
}

fn print_summary(s: &ScanSummary) {
    let st = &s.stats;
    println!("Songs (whole index)");
    println!("  unique songs        {:>9}", n(st.songs));
    if st.duplicate_files > 0 {
        println!(
            "  duplicate files     {:>9}   same content in several places; listed once",
            n(st.duplicate_files)
        );
    }
    println!(
        "  playable            {:>9}  {}",
        n(st.playable),
        pct(st.playable, st.songs)
    );
    if s.unplayable_parse > 0 {
        println!(
            "    not playable: parser errors     {:>7}",
            n(s.unplayable_parse)
        );
    }
    if s.unplayable_audio > 0 {
        println!(
            "    not playable: audio file missing {:>6}",
            n(s.unplayable_audio)
        );
    }
    if st.needs_conversion > 0 {
        println!(
            "    not playable: audio needs conversion (MPEG Layer I/II) {:>3}",
            n(st.needs_conversion)
        );
    }
    println!(
        "  with warnings       {:>9}  {}",
        n(st.with_warnings),
        pct(st.with_warnings, st.songs)
    );
    println!("  duets               {:>9}", n(st.duets));
    println!(
        "  with video          {:>9}  {}",
        n(st.with_video),
        pct(st.with_video, st.songs)
    );
    println!();

    if !st.missing_media.is_empty() {
        println!("Missing media (declared in the .txt but not found, case-insensitive)");
        for (kind, count) in &st.missing_media {
            println!("  {kind:<14} {:>9}", n(*count));
            for (k, lib, path, declared) in &s.missing_examples {
                if k == kind {
                    let lib = if s.roots.len() > 1 {
                        format!("[{lib}] ")
                    } else {
                        String::new()
                    };
                    println!("             {lib}{path}  wants {declared:?}");
                }
            }
        }
        println!();
    }

    println!("Encodings (files)");
    let mut enc: Vec<_> = st.encodings.iter().collect();
    enc.sort_by(|a, b| b.1.cmp(a.1));
    for (e, count) in enc {
        println!("  {e:<14} {:>9}  {}", n(*count), pct(*count, st.files));
    }
    println!();

    if !st.languages.is_empty() {
        let langs: Vec<String> = st
            .languages
            .iter()
            .take(8)
            .map(|v| format!("{} {}", v.value, n(v.count)))
            .collect();
        println!("Top languages: {}", langs.join(", "));
        println!();
    }

    if !s.diagnostic_groups.is_empty() {
        println!("Diagnostics (songs affected; most severe first)");
        for g in &s.diagnostic_groups {
            let times = if g.occurrences != g.songs {
                format!("  ({} occurrences)", n(g.occurrences))
            } else {
                String::new()
            };
            println!(
                "  {:<8} {:<26} {:>7} songs{times}",
                g.severity.to_uppercase(),
                g.kind,
                n(g.songs)
            );
            for (lib, path, line, msg) in &g.examples {
                let loc = line.map_or(String::new(), |l| format!(":{l}"));
                let lib = if s.roots.len() > 1 {
                    format!("[{lib}] ")
                } else {
                    String::new()
                };
                println!("             {lib}{path}{loc}");
                println!("               {msg}");
            }
        }
        println!();
    }

    if s.unreadable_total > 0 {
        println!("Unreadable files ({})", n(s.unreadable_total));
        for f in &s.unreadable {
            println!("  {}: {}", f.path, f.message);
        }
        if s.unreadable_total > s.unreadable.len() as u64 {
            println!("  ... see GET /api/v1/problems for all");
        }
        println!();
    }
    if s.roots.len() > 1 {
        for (id, path) in &s.roots {
            println!("[{id}] = {path}");
        }
        println!();
    }
    println!("The full per-song list is at GET /api/v1/problems while `ultragecko serve` runs.");
}

#[cfg(test)]
mod tests {
    #[test]
    fn thousands() {
        assert_eq!(super::n(0), "0");
        assert_eq!(super::n(999), "999");
        assert_eq!(super::n(1000), "1,000");
        assert_eq!(super::n(1234567), "1,234,567");
    }
}
