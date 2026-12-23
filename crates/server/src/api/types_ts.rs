//! The TypeScript form of the API types ([`super::types`]) for the web pages:
//! `web/pitch/src/api-types.ts`, generated with ts-rs. ts-rs is a dev-dependency and the
//! derives are `cfg(test)` only, so none of it is in the server binary.
//!
//! The test fails while the committed file is stale; to rewrite it:
//!
//! ```text
//! UG_WRITE_API_TYPES=1 cargo test -p ultragecko-server api_types
//! ```

use std::path::Path;

use ts_rs::{Config, TS};

use super::types::*;

const OUT: &str = "../../web/pitch/src/api-types.ts";

const HEADER: &str = "\
// Generated from crates/server/src/api/types.rs by ts-rs (crates/server/src/api/types_ts.rs).
// Do not edit: change the Rust types, then run
//   UG_WRITE_API_TYPES=1 cargo test -p ultragecko-server api_types
// (`cargo test` fails while this file is stale).
";

/// Type docs and declaration (`type Name = …;`) of each type, in file order.
macro_rules! decls {
    ($cfg:expr; $($t:ty),* $(,)?) => {
        vec![$((<$t as TS>::docs(), <$t as TS>::decl($cfg))),*]
    };
}

fn generate() -> String {
    // u64 and i64 are numbers in JSON.parse (none of the values comes near 2^53).
    let cfg = Config::default().with_large_int("number");
    let all = decls![&cfg;
        ErrorBody, ErrorInfo, SortKey, SortOrder, SongListQuery, Page<()>, SongSummary, SongTag,
        TagKind, ProblemCounts, SongDetail, FileRef, DiagnosticJson, MediaInfo, HeadersJson,
        Chart, TimeRangeJson, VoiceJson, LineJson, NoteJson, ProblemQuery, ProblemsResponse,
        ProblemEntry, MissingMedia, UnreadableFile, LibraryStats, OriginsResponse, ValueCount,
        LibraryInfo, ScanStatus, ThumbnailPass, LoudnessPass, ScanReport, ScanStarted,
    ];
    let mut out = String::from(HEADER);
    for (docs, decl) in all {
        out.push('\n');
        if let Some(d) = docs {
            out.push_str(&d);
        }
        out.push_str(&pretty(&decl));
    }
    out
}

/// One field per line: ts-rs writes an object type on one line (its field docs inline).
fn pretty(decl: &str) -> String {
    let decl = decl.trim();
    let (Some(open), Some(close)) = (decl.find("= {"), decl.rfind('}')) else {
        return format!("export {decl}\n");
    };
    let mut out = format!("export {}{{\n", &decl[..open + 2]);
    for item in split_fields(&decl[open + 3..close]) {
        let (doc, field) = match item.rfind("*/") {
            Some(i) if item.starts_with("/**") => (&item[..i + 2], item[i + 2..].trim()),
            _ => ("", item),
        };
        for line in doc.lines().map(str::trim).filter(|l| !l.is_empty()) {
            let pad = if line.starts_with('*') { "   " } else { "  " };
            out.push_str(&format!("{pad}{line}\n"));
        }
        out.push_str(&format!("  {field};\n"));
    }
    out.push_str("};\n");
    out
}

/// The fields of an object type's body: split at top-level commas (not inside brackets,
/// string literals or comments).
fn split_fields(body: &str) -> Vec<&str> {
    let b = body.as_bytes();
    let (mut depth, mut start, mut i) = (0i32, 0, 0);
    let mut fields = Vec::new();
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += body[i..].find("*/").expect("unterminated comment") + 1;
            }
            b'"' => i += body[i + 1..].find('"').expect("unterminated string") + 1,
            b'{' | b'[' | b'(' | b'<' => depth += 1,
            b'}' | b']' | b')' | b'>' => depth -= 1,
            b',' if depth == 0 => {
                fields.push(body[start..i].trim());
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    fields.push(body[start..].trim());
    fields.retain(|f| !f.is_empty());
    fields
}

#[test]
fn api_types() {
    // Every type of types.rs is exported (a new one must be added above).
    let src = include_str!("types.rs");
    let declared: Vec<&str> = src
        .lines()
        .filter_map(|l| {
            l.strip_prefix("pub struct ")
                .or_else(|| l.strip_prefix("pub enum "))
        })
        .map(|l| {
            l.split(|c: char| !c.is_alphanumeric() && c != '_')
                .next()
                .unwrap()
        })
        .collect();
    let ts = generate();
    let exported: Vec<&str> = ts
        .lines()
        .filter_map(|l| l.strip_prefix("export type "))
        .map(|l| {
            l.split(|c: char| !c.is_alphanumeric() && c != '_')
                .next()
                .unwrap()
        })
        .collect();
    assert_eq!(
        exported, declared,
        "types.rs and the exported TypeScript types differ"
    );

    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(OUT);
    if std::env::var_os("UG_WRITE_API_TYPES").is_some() {
        std::fs::write(&path, &ts).unwrap();
        return;
    }
    // A Windows checkout may have CRLF line ends.
    let committed = std::fs::read_to_string(&path)
        .unwrap_or_default()
        .replace("\r\n", "\n");
    assert!(
        committed == ts,
        "{} is stale: run `UG_WRITE_API_TYPES=1 cargo test -p ultragecko-server api_types`",
        path.display()
    );
}
