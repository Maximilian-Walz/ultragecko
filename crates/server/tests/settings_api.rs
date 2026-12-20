//! `/api/v1/settings`: opaque JSON object persisted in the data directory.

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use ultragecko_server::settings;

async fn call(app: &Router, method: &str, body: Option<&str>) -> (StatusCode, Value) {
    let req = Request::builder()
        .method(method)
        .uri("/api/v1/settings")
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn settings_round_trip_and_validation() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let app = Router::new().nest("/api/v1/settings", settings::router(&data_dir));

    // Nothing saved yet: empty object, and no files created by reading.
    let (status, body) = call(&app, "GET", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({}));
    assert!(!data_dir.exists());

    let doc = json!({"version": 1, "av_offset_ms": 42, "players": 2});
    let (status, body) = call(&app, "PUT", Some(&doc.to_string())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, doc);
    let (_, body) = call(&app, "GET", None).await;
    assert_eq!(body, doc);
    let on_disk: Value =
        serde_json::from_slice(&std::fs::read(data_dir.join("settings.json")).unwrap()).unwrap();
    assert_eq!(on_disk, doc);

    // Only JSON objects of bounded size are accepted; the stored value is kept.
    for bad in ["[1,2]", "42", "not json"] {
        let (status, body) = call(&app, "PUT", Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(body["error"]["code"], "bad_request");
    }
    let huge = json!({ "x": "a".repeat(settings::MAX_SETTINGS_BYTES) }).to_string();
    let (status, _) = call(&app, "PUT", Some(&huge)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, body) = call(&app, "GET", None).await;
    assert_eq!(body, doc);

    // A corrupt file reads as empty instead of failing the UI.
    std::fs::write(data_dir.join("settings.json"), b"{oops").unwrap();
    let (status, body) = call(&app, "GET", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({}));
}
