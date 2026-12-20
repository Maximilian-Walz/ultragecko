//! Static web assets: the built `web/mic` pages (phone mic page and the mic
//! debug page) and the built `web/app` game UI.
//!
//! Release builds embed `web/mic/dist` and `web/app/dist` into the binary.
//! Debug builds read the same folders from disk at request time (rust-embed's
//! default), so `pnpm build` (or `vite build --watch`) is picked up without
//! recompiling. `--web-dir` / `--ui-dir` force serving from an arbitrary
//! folder in any build.
//!
//! The web builds are optional for compiling the server (`cargo build` and
//! `cargo test` work in a fresh clone): a missing folder embeds nothing, and
//! the pages then answer with a "not built" hint. `build.rs` makes release
//! builds re-embed when the folders change.
//!
//! The two bundles never share a URL: the game UI's files live under `/app/`
//! (Vite `assetsDir`), the mic pages' under `/assets/`.

use std::path::{Component, Path, PathBuf};

use axum::{
    body::Body,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../../web/mic/dist"]
#[allow_missing = true]
struct MicEmbedded;

#[derive(RustEmbed)]
#[folder = "../../web/app/dist"]
#[allow_missing = true]
struct AppEmbedded;

#[derive(Clone, Copy, Debug)]
pub enum Bundle {
    /// `web/mic`: `mic.html`, `host.html`.
    Mic,
    /// `web/app`: the game UI (`index.html`).
    App,
}

impl Bundle {
    fn build_hint(self) -> &'static str {
        match self {
            Bundle::Mic => "pnpm build, or pnpm --dir web/mic build and --web-dir web/mic/dist",
            Bundle::App => "pnpm build, or pnpm --dir web/app build and --ui-dir web/app/dist",
        }
    }

    fn embedded(self, path: &str) -> Option<Vec<u8>> {
        match self {
            Bundle::Mic => MicEmbedded::get(path).map(|f| f.data.into_owned()),
            Bundle::App => AppEmbedded::get(path).map(|f| f.data.into_owned()),
        }
    }
}

#[derive(Clone)]
pub struct Assets {
    bundle: Bundle,
    dir: Option<PathBuf>,
}

impl Assets {
    pub fn new(bundle: Bundle, dir: Option<PathBuf>) -> Self {
        Self { bundle, dir }
    }

    /// True if the page bundle is present (embedded or on disk).
    pub fn has(&self, path: &str) -> bool {
        match &self.dir {
            Some(dir) => dir.join(path).is_file(),
            None => self.bundle.embedded(path).is_some(),
        }
    }

    pub fn build_hint(&self) -> &'static str {
        self.bundle.build_hint()
    }

    pub async fn serve(&self, path: &str) -> Response {
        let Some(path) = normalize(path) else {
            return (StatusCode::NOT_FOUND, "not found").into_response();
        };
        let path = path.as_str();
        let data = match &self.dir {
            Some(dir) => match safe_join(dir, path) {
                Some(p) => tokio::fs::read(p).await.ok(),
                None => None,
            },
            None => self.bundle.embedded(path),
        };
        let Some(data) = data else {
            let msg = if path.ends_with(".html") {
                format!(
                    "The web pages are not built into this server ({path} is missing). \
                     Build them first: {}.",
                    self.bundle.build_hint()
                )
            } else {
                format!("{path} not found")
            };
            return (StatusCode::NOT_FOUND, msg).into_response();
        };
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        // Vite puts content-hashed files under its assets dir.
        let hashed = match self.bundle {
            Bundle::Mic => path.starts_with("assets/"),
            Bundle::App => path.starts_with("app/"),
        };
        let cache = if hashed {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        Response::builder()
            .header(header::CONTENT_TYPE, mime.as_ref())
            .header(header::CACHE_CONTROL, cache)
            .body(Body::from(data))
            .expect("valid response")
    }
}

/// A request path as a relative `a/b.ext`: leading slashes removed; `None`
/// for empty, `.` or `..` segments, backslashes, colons (drive letters,
/// Windows streams) and NUL.
pub fn normalize(path: &str) -> Option<String> {
    let p = path.trim_start_matches('/');
    let ok = !p.is_empty()
        && p.split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
        && !p.contains(['\\', ':', '\0']);
    ok.then(|| p.to_string())
}

/// Joins a request path onto `dir`, refusing anything that could escape it
/// or name a Windows device (`CON`, `NUL`, `COM1`, …).
fn safe_join(dir: &Path, path: &str) -> Option<PathBuf> {
    let rel = Path::new(path);
    rel.components()
        .all(|c| match c {
            Component::Normal(s) => !is_device_name(&s.to_string_lossy()),
            _ => false,
        })
        .then(|| dir.join(rel))
}

fn is_device_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.len() == 4
        && stem.as_bytes()[3].is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        assert_eq!(normalize("/a/b.js").as_deref(), Some("a/b.js"));
        assert_eq!(normalize("//host.html").as_deref(), Some("host.html"));
        for bad in ["", "/", "a//b", "./a", "a/../b", "..", "a\\b", "C:x", "a\0"] {
            assert_eq!(normalize(bad), None, "{bad:?}");
        }
        let d = Path::new("/srv");
        assert!(safe_join(d, "app/x.js").is_some());
        for bad in ["con", "CON.txt", "nul", "com1.js", "lpt9", "a/aux.html"] {
            assert!(safe_join(d, bad).is_none(), "{bad}");
        }
        assert!(safe_join(d, "console.js").is_some());
        assert!(safe_join(d, "com10").is_some());
    }
}
