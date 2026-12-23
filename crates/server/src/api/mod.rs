//! `/api/v1`: the song library HTTP API (JSON). See `docs/library-api.md`.
//!
//! Every handler runs its SQLite work on the blocking pool. Files are served
//! only through ids and kinds resolved by the index, never from a
//! client-supplied path.

pub mod files;
pub mod thumbs;
pub mod types;
#[cfg(test)]
mod types_ts;

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, Query, rejection::QueryRejection},
    http::{HeaderMap, StatusCode, request::Parts},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};

use crate::{
    library::{Library, QueryError, query},
    library_host::LibraryHost,
};
use types::{ErrorBody, ErrorInfo, OriginsResponse, ProblemQuery, ScanStarted, SongListQuery};

/// The `/api/v1` router for one fixed library; nest it under `/api/v1`.
pub fn router(library: Arc<Library>) -> Router {
    router_for(LibraryHost::fixed(Some(library)))
}

/// The `/api/v1` router reading whichever library `host` has active (it can
/// be switched at runtime); without one, the library endpoints answer 503
/// `no_library`.
pub fn router_for(host: Arc<LibraryHost>) -> Router {
    Router::new()
        .route("/songs", get(list_songs))
        .route("/songs/{id}", get(song_detail))
        .route("/songs/{id}/{file}", get(song_file))
        .route("/stats", get(stats))
        .route("/origins", get(origins))
        .route("/keywords", get(keywords))
        .route("/scan", get(scan_status).post(start_scan))
        .route("/problems", get(problems))
        .fallback(|| async {
            error(
                StatusCode::NOT_FOUND,
                "not_found",
                "no such API endpoint".into(),
            )
        })
        .with_state(host)
}

/// The active library, or a 503 `no_library` response.
struct Lib(Arc<Library>);

impl FromRequestParts<Arc<LibraryHost>> for Lib {
    type Rejection = Response;

    async fn from_request_parts(
        _parts: &mut Parts,
        host: &Arc<LibraryHost>,
    ) -> Result<Self, Self::Rejection> {
        host.current().map(Lib).ok_or_else(no_library)
    }
}

/// 503: no library configured, or its folder is unavailable.
pub fn no_library() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "no_library",
        "no song library available; choose a song folder (GET /api/v1/library)".into(),
    )
}

fn error(status: StatusCode, code: &str, message: String) -> Response {
    (
        status,
        Json(ErrorBody {
            error: ErrorInfo {
                code: code.into(),
                message,
            },
        }),
    )
        .into_response()
}

pub(crate) fn query_error(e: QueryError) -> Response {
    match e {
        QueryError::NotFound(m) => error(StatusCode::NOT_FOUND, "not_found", m),
        QueryError::BadRequest(m) => error(StatusCode::BAD_REQUEST, "bad_request", m),
        QueryError::Stale(m) => error(StatusCode::CONFLICT, "stale", m),
        QueryError::Internal(e) => {
            tracing::error!("library query failed: {e:#}");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "internal error".into(),
            )
        }
    }
}

/// Runs a query on the blocking pool with a pooled connection.
pub(crate) async fn run<T: Send + 'static>(
    lib: Arc<Library>,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, QueryError> + Send + 'static,
) -> Result<T, Response> {
    let joined = tokio::task::spawn_blocking(move || lib.with_conn(f)).await;
    match joined {
        Ok(r) => r.map_err(query_error),
        Err(e) => Err(query_error(QueryError::Internal(e.into()))),
    }
}

fn json<T: Serialize>(r: Result<T, Response>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(resp) => resp,
    }
}

fn bad_query(e: QueryRejection) -> Response {
    error(StatusCode::BAD_REQUEST, "bad_request", e.body_text())
}

async fn list_songs(Lib(lib): Lib, q: Result<Query<SongListQuery>, QueryRejection>) -> Response {
    let Query(q) = match q {
        Ok(q) => q,
        Err(e) => return bad_query(e),
    };
    json(run(lib, move |c| query::list_songs(c, &q)).await)
}

async fn song_detail(Lib(lib): Lib, Path(id): Path<String>) -> Response {
    json(run(lib, move |c| query::song_detail(c, &id)).await)
}

/// Query of `GET /songs/{id}/{file}`.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct FileQuery {
    /// Covers only: the width (px) the image is drawn at; a cached thumbnail
    /// is served instead of the original (see `thumbs`).
    pub w: Option<u32>,
}

async fn song_file(
    Lib(lib): Lib,
    Path((id, file)): Path<(String, String)>,
    q: Result<Query<FileQuery>, QueryRejection>,
    headers: HeaderMap,
) -> Response {
    let width = q.ok().and_then(|Query(q)| q.w);
    if file == "cover" {
        return serve_cover(lib, id, width, &headers).await;
    }
    match run(lib, move |c| query::media_file(c, &id, &file)).await {
        Ok(f) => files::serve_file(&f.path, &f.content_type, &headers).await,
        Err(resp) => resp,
    }
}

/// A song's cover, or its thumbnail for `width` (both listeners use this).
pub(crate) async fn serve_cover(
    lib: Arc<Library>,
    id: String,
    width: Option<u32>,
    headers: &HeaderMap,
) -> Response {
    let cache = lib.covers_dir();
    let f = match run(lib, move |c| query::media_file(c, &id, "cover")).await {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    let served = match width {
        Some(w) => {
            tokio::task::spawn_blocking(move || thumbs::cover(&f.path, &f.content_type, w, &cache))
                .await
                .map_err(|e| query_error(QueryError::Internal(e.into())))
        }
        None => Ok(thumbs::Served {
            path: f.path,
            content_type: f.content_type,
        }),
    };
    match served {
        Ok(s) => {
            let mut res = files::serve_file(&s.path, &s.content_type, headers).await;
            // Clients put the song's `cover_version` into thumbnail URLs (`&v=`),
            // so a replaced cover gets a new URL; browsers may keep a thumbnail for
            // a day without revalidating.
            if width.is_some()
                && (res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED)
            {
                res.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("private, max-age=86400"),
                );
            }
            res
        }
        Err(resp) => resp,
    }
}

async fn stats(Lib(lib): Lib) -> Response {
    let status = lib.scan_status();
    json(
        run(lib, move |c| {
            let mut s = query::stats(c)?;
            s.scan = status;
            Ok(s)
        })
        .await,
    )
}

async fn origins(Lib(lib): Lib) -> Response {
    json(
        run(lib, |c| {
            Ok(OriginsResponse {
                items: query::origins(c)?,
            })
        })
        .await,
    )
}

async fn keywords(Lib(lib): Lib) -> Response {
    json(
        run(lib, |c| {
            Ok(OriginsResponse {
                items: query::keywords(c)?,
            })
        })
        .await,
    )
}

async fn scan_status(Lib(lib): Lib) -> Response {
    Json(lib.scan_status()).into_response()
}

async fn start_scan(Lib(lib): Lib) -> Response {
    let started = lib.start_scan();
    (
        StatusCode::ACCEPTED,
        Json(ScanStarted {
            started,
            status: lib.scan_status(),
        }),
    )
        .into_response()
}

async fn problems(Lib(lib): Lib, q: Result<Query<ProblemQuery>, QueryRejection>) -> Response {
    let Query(q) = match q {
        Ok(q) => q,
        Err(e) => return bad_query(e),
    };
    json(run(lib, move |c| query::problems(c, &q)).await)
}
