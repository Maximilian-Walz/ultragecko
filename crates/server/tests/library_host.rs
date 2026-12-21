//! The active library: saved per device, `--library` override, a missing
//! folder, and switching libraries at runtime (index per library, queue
//! cleanup). See `library_host.rs` and `docs/library-api.md`.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use ultragecko_server::{
    api,
    library_host::{self, Config, LibraryHost},
    queue::{self, Queue},
};

/// A song folder with a playable song. Same `title` and `extra` = same
/// content = the same song id in every library.
fn song(root: &Path, folder: &str, title: &str) {
    let dir = root.join(folder);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("song.txt"),
        format!("#TITLE:{title}\n#ARTIST:Tester\n#MP3:song.ogg\n#BPM:100\n: 0 4 0 la\nE\n"),
    )
    .unwrap();
    fs::write(dir.join("song.ogg"), b"OggS-audio").unwrap();
}

struct Server {
    host: Arc<LibraryHost>,
    queue: Arc<Queue>,
    app: Router,
}

fn start(cfg: &Config) -> Server {
    let host = LibraryHost::open(cfg).unwrap();
    let queue = Queue::open(&cfg.data_dir, queue::Limits::default());
    host.set_queue(Arc::clone(&queue));
    if let Some(lib) = host.current() {
        lib.start_scan();
    }
    let app = Router::new()
        .nest(
            "/api/v1/queue",
            queue::routes::host_router(Arc::clone(&queue), Arc::clone(&host)),
        )
        .nest("/api/v1/library", library_host::router(Arc::clone(&host)))
        .nest("/api/v1", api::router_for(Arc::clone(&host)));
    Server { host, queue, app }
}

async fn send(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(uri);
    if body.is_some() {
        req = req.header(header::CONTENT_TYPE, "application/json");
    }
    let req = req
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

/// Waits until the library info says `ready`, not scanning, with `songs` songs.
async fn wait_ready(app: &Router, songs: u64) -> Value {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let (_, info) = send(app, "GET", "/api/v1/library", None).await;
        if info["status"] == "ready"
            && info["scan"]["running"] == false
            && !info["scan"]["last"].is_null()
            && info["songs"] == json!(songs)
        {
            return info;
        }
        assert!(Instant::now() < end, "library not ready: {info}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn titles(app: &Router) -> Vec<String> {
    let (s, page) = send(app, "GET", "/api/v1/songs?sort=title", None).await;
    assert_eq!(s, StatusCode::OK, "{page}");
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["title"].as_str().unwrap().to_string())
        .collect()
}

async fn id_of(app: &Router, title: &str) -> String {
    let (_, page) = send(app, "GET", &format!("/api/v1/songs?q={title}"), None).await;
    page["items"][0]["id"].as_str().unwrap().to_string()
}

/// The path as the server reports and saves it (on Windows without the
/// `\\?\` prefix `canonicalize` adds).
fn canonical(p: &Path) -> String {
    library_host::canonical(p).display().to_string()
}

fn index_files(data: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(data.join("index"))
        .map(|d| {
            d.flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "sqlite"))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

#[tokio::test]
async fn first_start_has_no_library_until_one_is_chosen_and_saved() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let lib_a = tmp.path().join("Songs A");
    song(&lib_a, "one", "Alpha One");
    song(&lib_a, "two", "Alpha Two");
    let cfg = Config {
        data_dir: data.clone(),
        ..Default::default()
    };

    let s = start(&cfg);
    let (status, info) = send(&s.app, "GET", "/api/v1/library", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["status"], "not_configured");
    assert_eq!(info["path"], Value::Null);
    assert_eq!(info["can_change"], true);
    let (status, err) = send(&s.app, "GET", "/api/v1/songs", None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(err["error"]["code"], "no_library");
    // Nothing written by looking.
    assert!(!data.join(library_host::SAVED_FILE).exists());

    // Bad choices are refused and change nothing.
    let file = tmp.path().join("a file.txt");
    fs::write(&file, "x").unwrap();
    for (path, status, code) in [
        (
            json!("relative/path"),
            StatusCode::BAD_REQUEST,
            "bad_request",
        ),
        (json!(""), StatusCode::BAD_REQUEST, "bad_request"),
        (
            json!(tmp.path().join("nope").display().to_string()),
            StatusCode::UNPROCESSABLE_ENTITY,
            "not_found",
        ),
        (
            json!(file.display().to_string()),
            StatusCode::UNPROCESSABLE_ENTITY,
            "not_a_folder",
        ),
    ] {
        let (s2, err) = send(
            &s.app,
            "PUT",
            "/api/v1/library",
            Some(json!({ "path": path })),
        )
        .await;
        assert_eq!(
            (s2, err["error"]["code"].as_str().unwrap()),
            (status, code),
            "{path}"
        );
    }
    assert!(!data.join(library_host::SAVED_FILE).exists());

    // Choosing a folder saves it and opens it at once.
    let (status, info) = send(
        &s.app,
        "PUT",
        "/api/v1/library",
        Some(json!({ "path": lib_a.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["source"], "saved");
    let info = wait_ready(&s.app, 2).await;
    assert_eq!(info["path"], canonical(&lib_a));
    assert_eq!(titles(&s.app).await, ["Alpha One", "Alpha Two"]);
    assert_eq!(
        library_host::load_saved(&data),
        Some(library_host::canonical(&lib_a))
    );
    assert_eq!(index_files(&data).len(), 1);
    drop(s);

    // Next start: the saved folder is used without any flag.
    let s = start(&cfg);
    let info = wait_ready(&s.app, 2).await;
    assert_eq!(info["source"], "saved");
    assert_eq!(info["path"], canonical(&lib_a));
}

#[tokio::test]
async fn command_line_library_overrides_the_saved_one_for_one_run() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let lib_a = tmp.path().join("A");
    let lib_b = tmp.path().join("B");
    song(&lib_a, "a", "Alpha");
    song(&lib_b, "b1", "Bravo One");
    song(&lib_b, "b2", "Bravo Two");
    library_host::save(&data, &library_host::canonical(&lib_a)).unwrap();

    let s = start(&Config {
        data_dir: data.clone(),
        cli_roots: vec![lib_b.clone()],
        index: None,
        local_dir: None,
    });
    let info = wait_ready(&s.app, 2).await;
    assert_eq!(info["source"], "command_line");
    assert_eq!(info["path"], canonical(&lib_b));
    assert_eq!(titles(&s.app).await, ["Bravo One", "Bravo Two"]);
    // The saved choice is untouched.
    assert_eq!(
        library_host::load_saved(&data),
        Some(library_host::canonical(&lib_a))
    );
    drop(s);

    let s = start(&Config {
        data_dir: data.clone(),
        ..Default::default()
    });
    let info = wait_ready(&s.app, 1).await;
    assert_eq!(info["source"], "saved");
    assert_eq!(titles(&s.app).await, ["Alpha"]);
    // One index per library.
    assert_eq!(index_files(&data).len(), 2);
}

#[tokio::test]
async fn missing_saved_folder_is_reported_and_retried() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let drive = tmp.path().join("USB stick/Karaoke");
    library_host::save(&data, &drive).unwrap();

    let s = start(&Config {
        data_dir: data.clone(),
        ..Default::default()
    });
    let (_, info) = send(&s.app, "GET", "/api/v1/library", None).await;
    assert_eq!(info["status"], "unavailable", "{info}");
    assert_eq!(info["source"], "saved");
    assert_eq!(info["path"], drive.display().to_string());
    assert_eq!(info["problem"]["code"], "not_found");
    assert!(
        info["problem"]["message"]
            .as_str()
            .unwrap()
            .contains("Karaoke")
    );
    let (status, _) = send(&s.app, "GET", "/api/v1/songs", None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    // Still missing: retry reports the same.
    let (status, info) = send(&s.app, "POST", "/api/v1/library/retry", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["status"], "unavailable");

    // The drive is mounted: retry opens it.
    song(&drive, "x", "Xray");
    let (_, info) = send(&s.app, "POST", "/api/v1/library/retry", None).await;
    assert_eq!(info["status"], "ready", "{info}");
    wait_ready(&s.app, 1).await;
    assert_eq!(titles(&s.app).await, ["Xray"]);
    // The saved choice did not change.
    assert_eq!(library_host::load_saved(&data), Some(drive.clone()));
}

#[tokio::test]
async fn switching_libraries_swaps_index_and_cleans_the_queue() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let lib_a = tmp.path().join("A");
    let lib_b = tmp.path().join("B");
    song(&lib_a, "only-a", "Only In A");
    song(&lib_a, "shared", "Shared Song");
    song(&lib_b, "only-b", "Only In B");
    song(&lib_b, "shared copy", "Shared Song");
    // Saved as the server saves a chosen folder: canonical. (On Windows the
    // temporary folder may be named in its 8.3 form, `RUNNER~1`, which
    // would hash to a different index than the long form chosen below.)
    library_host::save(&data, &library_host::canonical(&lib_a)).unwrap();

    let s = start(&Config {
        data_dir: data.clone(),
        ..Default::default()
    });
    wait_ready(&s.app, 2).await;
    let only_a = id_of(&s.app, "only").await;
    let shared = id_of(&s.app, "shared").await;
    for id in [&only_a, &shared] {
        let (st, body) = send(
            &s.app,
            "POST",
            "/api/v1/queue",
            Some(json!({ "song_id": id })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{body}");
    }
    // The song from A plays now (a direct start).
    let (st, body) = send(
        &s.app,
        "POST",
        "/api/v1/queue/playing",
        Some(json!({ "song_id": only_a })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{body}");

    let (st, info) = send(
        &s.app,
        "PUT",
        "/api/v1/library",
        Some(json!({ "path": lib_b.display().to_string() })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{info}");
    wait_ready(&s.app, 2).await;
    assert_eq!(titles(&s.app).await, ["Only In B", "Shared Song"]);
    assert_eq!(
        library_host::load_saved(&data),
        Some(library_host::canonical(&lib_b))
    );
    assert_eq!(index_files(&data).len(), 2, "one index per library");

    // The queue keeps only songs the new library has (after its scan).
    let end = Instant::now() + Duration::from_secs(10);
    while s.queue.song_ids() != vec![shared.clone()] {
        assert!(
            Instant::now() < end,
            "queue not cleaned: {:?}",
            s.queue.song_ids()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let (_, view) = send(&s.app, "GET", "/api/v1/queue", None).await;
    assert_eq!(view["now_playing"], Value::Null);
    assert_eq!(view["entries"].as_array().unwrap().len(), 1);
    // Songs of the old library are gone from every route.
    let (st, _) = send(&s.app, "GET", &format!("/api/v1/songs/{only_a}"), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = send(
        &s.app,
        "POST",
        "/api/v1/queue",
        Some(json!({ "song_id": only_a })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = send(
        &s.app,
        "GET",
        &format!("/api/v1/songs/{shared}/audio"),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Back to A: its own index again (no third file), nothing of B in it.
    send(
        &s.app,
        "PUT",
        "/api/v1/library",
        Some(json!({ "path": lib_a.display().to_string() })),
    )
    .await;
    wait_ready(&s.app, 2).await;
    assert_eq!(titles(&s.app).await, ["Only In A", "Shared Song"]);
    assert_eq!(index_files(&data).len(), 2);
    assert!(s.host.current().is_some());
}

#[tokio::test]
async fn a_fixed_library_cannot_be_switched() {
    let tmp = tempfile::tempdir().unwrap();
    let host = LibraryHost::fixed(None);
    let app = Router::new().nest("/api/v1/library", library_host::router(host));
    let (_, info) = send(&app, "GET", "/api/v1/library", None).await;
    assert_eq!(info["can_change"], false);
    let (st, _) = send(
        &app,
        "PUT",
        "/api/v1/library",
        Some(json!({ "path": tmp.path().display().to_string() })),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}
