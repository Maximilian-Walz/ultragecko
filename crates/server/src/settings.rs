//! `/api/v1/settings`: the game UI's settings, persisted as one JSON object in
//! `<data-dir>/settings.json`.
//!
//! The server treats the object as opaque: the UI owns the schema, fills in
//! defaults and migrates old versions. Keeping it on the server (instead of the
//! browser's localStorage) means settings survive the UI being served from a
//! different port, and future server-side features (mic assignment, remote
//! UIs) can read the same file.
//!
//! - `GET` returns the stored object, or `{}` when nothing was saved yet.
//! - `PUT` replaces it. The body must be a JSON object of at most 64 KiB. The
//!   file is written atomically (temporary file + rename).

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::Value;
use tokio::sync::Mutex;

use crate::api::types::{ErrorBody, ErrorInfo};

/// Largest accepted settings document.
pub const MAX_SETTINGS_BYTES: usize = 64 * 1024;

struct Store {
    path: PathBuf,
    /// Serializes writers so concurrent PUTs cannot interleave temp files.
    lock: Mutex<()>,
}

/// Router for `/api/v1/settings`; nest it at that path.
pub fn router(data_dir: &Path) -> Router {
    let store = Arc::new(Store {
        path: data_dir.join("settings.json"),
        lock: Mutex::new(()),
    });
    Router::new()
        .route("/", get(get_settings).put(put_settings))
        .with_state(store)
}

fn error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let body = ErrorBody {
        error: ErrorInfo {
            code: code.into(),
            message: message.into(),
        },
    };
    (status, Json(body)).into_response()
}

async fn get_settings(State(store): State<Arc<Store>>) -> Response {
    match tokio::fs::read(&store.path).await {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(v @ Value::Object(_)) => Json(v).into_response(),
            _ => {
                tracing::warn!(path = %store.path.display(), "settings file is not a JSON object; ignoring it");
                Json(Value::Object(Default::default())).into_response()
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Json(Value::Object(Default::default())).into_response()
        }
        Err(e) => {
            tracing::error!(path = %store.path.display(), "reading settings: {e}");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "cannot read settings",
            )
        }
    }
}

async fn put_settings(State(store): State<Arc<Store>>, body: Bytes) -> Response {
    if body.len() > MAX_SETTINGS_BYTES {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "settings document too large",
        );
    }
    let value: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => {
            return error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "body must be a JSON object",
            );
        }
    };
    let _guard = store.lock.lock().await;
    let pretty = serde_json::to_vec_pretty(&value).expect("serializable");
    if let Err(e) = crate::fsutil::write_atomic_async(&store.path, pretty).await {
        tracing::error!(path = %store.path.display(), "writing settings: {e}");
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "cannot write settings",
        );
    }
    Json(value).into_response()
}
