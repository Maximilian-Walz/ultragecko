//! `/api/v1/highscores`: per-song scores matched by song id or artist + title.

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use ultragecko_server::highscores;

async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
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

fn entry(player: &str, score: u32) -> Value {
    json!({"player": player, "score": score, "notes": score / 2, "golden": 100, "line_bonus": 900,
           "difficulty": "medium"})
}

#[tokio::test]
async fn highscores_rank_and_survive_chart_edits() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let app = Router::new().nest("/api/v1/highscores", highscores::router(&data_dir));
    let base = "/api/v1/highscores";

    // Reading creates nothing.
    let (status, body) = call(&app, "GET", &format!("{base}?song_id=aaa"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({"items": []}));
    assert!(!data_dir.exists());

    let round = json!({"song_id": "aaa", "artist": "ABBA", "title": "Waterloo",
                       "entries": [entry("Juno", 7000), entry("Eva", 8200)]});
    let (status, body) = call(&app, "POST", base, Some(round)).await;
    assert_eq!(status, StatusCode::CREATED);
    let ranks: Vec<u64> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["rank"].as_u64().unwrap())
        .collect();
    assert_eq!(ranks, [2, 1]);

    // The chart was edited: new id, same song. Old scores still count, and
    // the folded artist/title match ignores case and accents.
    let round = json!({"song_id": "bbb", "artist": "abba", "title": "WATERLOO",
                       "entries": [entry("Juno", 9000)]});
    let (_, body) = call(&app, "POST", base, Some(round)).await;
    assert_eq!(body["items"][0]["rank"], 1);

    let (_, body) = call(
        &app,
        "GET",
        &format!("{base}?song_id=bbb&artist=ABBA&title=Waterloo"),
        None,
    )
    .await;
    let items = body["items"].as_array().unwrap();
    let got: Vec<(&str, u64, bool)> = items
        .iter()
        .map(|i| {
            (
                i["player"].as_str().unwrap(),
                i["score"].as_u64().unwrap(),
                i["same_chart"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("Juno", 9000, true),
            ("Eva", 8200, false),
            ("Juno", 7000, false)
        ]
    );
    assert_eq!(items[0]["difficulty"], "medium");

    // By id only: just that chart's scores; other songs are separate.
    let (_, body) = call(&app, "GET", &format!("{base}?song_id=aaa&limit=1"), None).await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["items"][0]["score"], 8200);
    let (_, body) = call(
        &app,
        "GET",
        &format!("{base}?song_id=zzz&artist=ABBA&title=SOS"),
        None,
    )
    .await;
    assert_eq!(body, json!({"items": []}));

    // Validation.
    let (status, _) = call(&app, "GET", base, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    for bad in [
        json!({"song_id": "x", "artist": "a", "title": "t", "entries": []}),
        json!({"song_id": "x", "artist": "a", "title": "t", "entries": [entry("p", 10_001)]}),
        json!({"song_id": "x", "artist": "a", "title": "t",
               "entries": [{"player": "p", "score": 1, "difficulty": "insane"}]}),
        json!({"song_id": "x"}),
    ] {
        let (status, body) = call(&app, "POST", base, Some(bad.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(body["error"]["code"], "bad_request");
    }

    // Persisted across restarts.
    drop(app);
    let app = Router::new().nest("/api/v1/highscores", highscores::router(&data_dir));
    let (_, body) = call(
        &app,
        "GET",
        &format!("{base}?artist=ABBA&title=Waterloo"),
        None,
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 3);
}
