//! Guard of the loopback (game UI) listener against other web pages in the
//! user's own browser.
//!
//! The listener binds 127.0.0.1 only, but a browser on this machine can reach
//! it from any page:
//! - DNS rebinding: a page on `evil.example` re-resolves its name to
//!   127.0.0.1 and then talks to the API as "same origin". Its requests carry
//!   `Host: evil.example:<port>`, so only loopback names in `Host` are served.
//! - Cross-site requests and WebSockets (`/ws/host`, `/ws/mic`): browsers
//!   send `Origin` on those, so a request with an `Origin` other than the
//!   game UI's own is refused.
//!
//! Clients without `Origin` (curl, tests, the Electron main process) are
//! allowed: a browser always sends it where it matters (WebSocket upgrades,
//! cross-origin and non-GET requests). The game UI is served from this
//! listener, so its requests are same-origin; `--allow-origin` adds another
//! origin (the Vite dev server of `pnpm dev`, which proxies to here).

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};

/// Which `Host` and `Origin` values the loopback listener serves.
#[derive(Clone, Debug)]
pub struct Allowed {
    /// The listener's port.
    pub port: u16,
    /// Extra allowed origins, `scheme://host:port` (lower case, no slash).
    pub extra_origins: Vec<String>,
}

impl Allowed {
    pub fn new(port: u16, extra_origins: &[String]) -> Arc<Self> {
        Arc::new(Self {
            port,
            extra_origins: extra_origins
                .iter()
                .map(|o| o.trim_end_matches('/').to_ascii_lowercase())
                .collect(),
        })
    }

    /// `Host` names a loopback address with the listener's port, or the
    /// host of an extra origin (the dev server's proxy keeps its own `Host`).
    fn host_ok(&self, host: &str) -> bool {
        let host = host.to_ascii_lowercase();
        if self
            .extra_origins
            .iter()
            .any(|o| o.split_once("://").is_some_and(|(_, h)| h == host))
        {
            return true;
        }
        let (name, port) = match host.rsplit_once(':') {
            // `[::1]:8080`, `127.0.0.1:8080`; a bare `::1` has no brackets
            // and is not a valid Host anyway.
            Some((n, p)) if !n.is_empty() && !p.contains(']') => match p.parse::<u16>() {
                Ok(p) => (n, p),
                Err(_) => return false,
            },
            _ => (host.as_str(), 80),
        };
        port == self.port && matches!(name, "127.0.0.1" | "localhost" | "[::1]")
    }

    fn origin_ok(&self, origin: &str) -> bool {
        let origin = origin.trim_end_matches('/').to_ascii_lowercase();
        let Some(host) = origin.strip_prefix("http://") else {
            return self.extra_origins.contains(&origin);
        };
        self.host_ok(host) || self.extra_origins.contains(&origin)
    }

    /// `Err(reason)` if the request must not be served.
    pub fn check(&self, headers: &HeaderMap) -> Result<(), &'static str> {
        if let Some(host) = headers.get(header::HOST) {
            let ok = host.to_str().is_ok_and(|h| self.host_ok(h));
            if !ok {
                return Err("this server only answers requests to 127.0.0.1 or localhost");
            }
        }
        if let Some(origin) = headers.get(header::ORIGIN) {
            let ok = origin.to_str().is_ok_and(|o| self.origin_ok(o));
            if !ok {
                return Err("requests from other web pages are not allowed");
            }
        }
        Ok(())
    }
}

/// Middleware: refuses requests [`Allowed::check`] rejects with 403.
pub async fn guard(State(allowed): State<Arc<Allowed>>, req: Request, next: Next) -> Response {
    match allowed.check(req.headers()) {
        Ok(()) => next.run(req).await,
        Err(reason) => {
            tracing::warn!(
                host = ?req.headers().get(header::HOST),
                origin = ?req.headers().get(header::ORIGIN),
                path = %req.uri().path(),
                "refused a loopback request: {reason}"
            );
            (
                StatusCode::FORBIDDEN,
                axum::Json(serde_json::json!({
                    "error": {"code": "forbidden", "message": reason}
                })),
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;

    use super::*;

    fn headers(host: Option<&str>, origin: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        if let Some(v) = host {
            h.insert(header::HOST, HeaderValue::from_str(v).unwrap());
        }
        if let Some(v) = origin {
            h.insert(header::ORIGIN, HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn hosts_and_origins() {
        let a = Allowed::new(8080, &["http://localhost:5173".into()]);
        let ok = |h, o| a.check(&headers(h, o)).is_ok();
        assert!(ok(Some("127.0.0.1:8080"), None));
        assert!(ok(Some("localhost:8080"), None));
        assert!(ok(Some("LOCALHOST:8080"), None));
        assert!(ok(Some("[::1]:8080"), None));
        assert!(ok(None, None));
        assert!(ok(Some("127.0.0.1:8080"), Some("http://127.0.0.1:8080")));
        assert!(ok(Some("localhost:5173"), Some("http://localhost:5173")));
        // DNS rebinding and wrong ports.
        assert!(!ok(Some("evil.example:8080"), None));
        assert!(!ok(Some("127.0.0.1.evil.example:8080"), None));
        assert!(!ok(Some("127.0.0.1:8081"), None));
        assert!(!ok(Some("127.0.0.1"), None));
        assert!(!ok(Some("127.0.0.1:x"), None));
        // Foreign origins.
        assert!(!ok(Some("127.0.0.1:8080"), Some("https://evil.example")));
        assert!(!ok(Some("127.0.0.1:8080"), Some("http://127.0.0.1:9999")));
        assert!(!ok(Some("127.0.0.1:8080"), Some("null")));
        assert!(!ok(Some("127.0.0.1:8080"), Some("https://127.0.0.1:8080")));
        // Port 80 may be implied.
        let a80 = Allowed::new(80, &[]);
        assert!(
            a80.check(&headers(Some("localhost"), Some("http://localhost")))
                .is_ok()
        );
    }
}
