//! Serving a file with single-range requests and conditional GET.
//!
//! Supports `Range: bytes=a-b | a- | -n` (one range; multi-range requests get
//! the full file), `If-Range`, `If-None-Match` and `If-Modified-Since`.
//! The strong ETag is derived from size and mtime.

use std::{
    io::SeekFrom,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

/// Parsed `Range` header against a file of `len` bytes.
#[derive(Debug, PartialEq, Eq)]
pub enum RangeSpec {
    /// No usable range: send everything.
    Full,
    /// Inclusive byte range.
    Partial(u64, u64),
    /// Syntactically valid but outside the file: 416.
    Unsatisfiable,
}

/// Parses a `Range` header value. Anything malformed or multi-range yields
/// [`RangeSpec::Full`], as RFC 9110 allows.
pub fn parse_range(value: &str, len: u64) -> RangeSpec {
    let Some(spec) = value.trim().strip_prefix("bytes=") else {
        return RangeSpec::Full;
    };
    if spec.contains(',') {
        return RangeSpec::Full;
    }
    let Some((start, end)) = spec.trim().split_once('-') else {
        return RangeSpec::Full;
    };
    let (start, end) = (start.trim(), end.trim());
    let num = |s: &str| -> Option<u64> {
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse().ok())
            .flatten()
    };
    match (start.is_empty(), end.is_empty()) {
        (true, true) => RangeSpec::Full,
        (true, false) => match num(end) {
            None => RangeSpec::Full,
            Some(0) => RangeSpec::Unsatisfiable,
            Some(_) if len == 0 => RangeSpec::Unsatisfiable,
            Some(n) => RangeSpec::Partial(len.saturating_sub(n), len - 1),
        },
        (false, _) => {
            let Some(s) = num(start) else {
                return RangeSpec::Full;
            };
            let e = if end.is_empty() {
                u64::MAX
            } else {
                match num(end) {
                    Some(e) => e,
                    None => return RangeSpec::Full,
                }
            };
            if e < s {
                RangeSpec::Full
            } else if s >= len {
                RangeSpec::Unsatisfiable
            } else {
                RangeSpec::Partial(s, e.min(len - 1))
            }
        }
    }
}

fn etag_matches(list: &str, etag: &str) -> bool {
    list.split(',')
        .map(str::trim)
        .any(|t| t == "*" || t.trim_start_matches("W/") == etag)
}

fn plain(status: StatusCode, msg: &'static str) -> Response {
    (status, msg).into_response()
}

/// Serves `path` with `content_type`, honouring the request's range and
/// conditional headers.
pub async fn serve_file(path: &Path, content_type: &str, req: &HeaderMap) -> Response {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return plain(StatusCode::NOT_FOUND, "file not found"),
    };
    let meta = match file.metadata().await {
        Ok(m) if m.is_file() => m,
        _ => return plain(StatusCode::NOT_FOUND, "file not found"),
    };
    let len = meta.len();
    let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
    let mtime_ns = mtime.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let etag = format!("\"{len:x}-{mtime_ns:x}\"");
    let last_modified = httpdate::fmt_http_date(mtime);

    let mut headers = HeaderMap::new();
    let set = |h: &mut HeaderMap, k, v: &str| {
        if let Ok(v) = HeaderValue::from_str(v) {
            h.insert(k, v);
        }
    };
    set(&mut headers, header::ETAG, &etag);
    set(&mut headers, header::LAST_MODIFIED, &last_modified);
    set(&mut headers, header::CACHE_CONTROL, "no-cache");
    set(&mut headers, header::ACCEPT_RANGES, "bytes");

    let header_str = |name| req.get(name).and_then(|v: &HeaderValue| v.to_str().ok());
    let not_modified = match header_str(header::IF_NONE_MATCH) {
        Some(inm) => etag_matches(inm, &etag),
        None => header_str(header::IF_MODIFIED_SINCE)
            .and_then(|v| httpdate::parse_http_date(v).ok())
            .is_some_and(|since| truncate_secs(mtime) <= since),
    };
    if not_modified {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }

    let range_allowed = match header_str(header::IF_RANGE) {
        None => true,
        Some(v) if v.starts_with('"') => v == etag,
        Some(v) => httpdate::parse_http_date(v).is_ok_and(|d| truncate_secs(mtime) <= d),
    };
    let range = match header_str(header::RANGE) {
        Some(r) if range_allowed => parse_range(r, len),
        _ => RangeSpec::Full,
    };

    let (status, start, count) = match range {
        RangeSpec::Full => (StatusCode::OK, 0, len),
        RangeSpec::Partial(s, e) => {
            set(
                &mut headers,
                header::CONTENT_RANGE,
                &format!("bytes {s}-{e}/{len}"),
            );
            (StatusCode::PARTIAL_CONTENT, s, e - s + 1)
        }
        RangeSpec::Unsatisfiable => {
            set(
                &mut headers,
                header::CONTENT_RANGE,
                &format!("bytes */{len}"),
            );
            return (StatusCode::RANGE_NOT_SATISFIABLE, headers).into_response();
        }
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return plain(StatusCode::INTERNAL_SERVER_ERROR, "seek failed");
    }
    set(&mut headers, header::CONTENT_TYPE, content_type);
    set(&mut headers, header::CONTENT_LENGTH, &count.to_string());
    set(&mut headers, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let body = Body::from_stream(ReaderStream::with_capacity(file.take(count), 64 * 1024));
    (status, headers, body).into_response()
}

/// HTTP dates have second resolution.
fn truncate_secs(t: SystemTime) -> SystemTime {
    let secs = t.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    UNIX_EPOCH + std::time::Duration::from_secs(secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        use RangeSpec::*;
        assert_eq!(parse_range("bytes=0-9", 100), Partial(0, 9));
        assert_eq!(parse_range("bytes=90-", 100), Partial(90, 99));
        assert_eq!(parse_range("bytes=90-500", 100), Partial(90, 99));
        assert_eq!(parse_range("bytes=-10", 100), Partial(90, 99));
        assert_eq!(parse_range("bytes=-500", 100), Partial(0, 99));
        assert_eq!(parse_range("bytes=100-", 100), Unsatisfiable);
        assert_eq!(parse_range("bytes=-0", 100), Unsatisfiable);
        assert_eq!(parse_range("bytes=0-1,5-6", 100), Full);
        assert_eq!(parse_range("bytes=5-1", 100), Full);
        assert_eq!(parse_range("items=0-1", 100), Full);
        assert_eq!(parse_range("bytes=x-1", 100), Full);
        assert_eq!(parse_range("bytes=0-", 0), Unsatisfiable);
    }
}
