//! The party song queue: host API (`/api/v1/queue`) and guest API
//! (`/guest/v1`) on a small generated library.

use std::{fs, net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    Router,
    body::Body,
    extract::connect_info::MockConnectInfo,
    http::{Request, StatusCode, header},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use ultragecko_server::{
    library::Library,
    library_host::LibraryHost,
    queue::{self, Limits, Queue, routes},
};

/// All test guests share one address; only the rate-limit test uses tight limits.
const RELAXED: Limits = Limits {
    add_burst: 1000,
    add_refill: Duration::from_secs(1),
    edit_burst: 1000,
    edit_refill: Duration::from_millis(1),
};
const DEV_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaa";
const DEV_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbb";

struct Fixture {
    _tmp: tempfile::TempDir,
    data: std::path::PathBuf,
    lib: Arc<Library>,
    /// Song ids by title ("Song 0" …), plus "Broken" (unplayable).
    ids: std::collections::HashMap<String, String>,
}

/// Eight playable songs with covers ("Song 0" … "Song 7") and one without
/// audio ("Broken"). Origins: songs 0–3 Juno, 4–5 Juno and Felix, 6–7 Rosa;
/// "Broken" none.
fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("Songs");
    for i in 0..8 {
        let dir = root.join(format!("s{i}"));
        fs::create_dir_all(&dir).unwrap();
        let origin = match i {
            0..4 => "Juno",
            4..6 => "Juno, Felix",
            _ => "Rosa",
        };
        fs::write(
            dir.join("song.txt"),
            format!(
                "#TITLE:Song {i}\n#ARTIST:Artist {i}\n#ULTRAGECKO-ORIGIN:{origin}\n#MP3:song.ogg\n#COVER:cover.jpg\n#BPM:100\n: 0 4 0 la\nE\n"
            ),
        )
        .unwrap();
        fs::write(dir.join("song.ogg"), b"OggS-audio").unwrap();
        fs::write(dir.join("cover.jpg"), b"\xFF\xD8jpeg").unwrap();
    }
    let dir = root.join("broken");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("song.txt"),
        "#TITLE:Broken\n#ARTIST:Nobody\n#MP3:missing.ogg\n#BPM:100\n: 0 4 0 la\nE\n",
    )
    .unwrap();
    let data = tmp.path().join("data");
    let lib = Library::open(&data.join("library.sqlite"), &[root]).unwrap();
    lib.scan_blocking().unwrap();
    let ids = lib
        .with_conn(|c| {
            let page = ultragecko_server::library::query::list_songs(
                c,
                &ultragecko_server::api::types::SongListQuery {
                    limit: Some(100),
                    ..Default::default()
                },
            )?;
            Ok::<_, ultragecko_server::library::QueryError>(
                page.items.into_iter().map(|s| (s.title, s.id)).collect(),
            )
        })
        .unwrap();
    Fixture {
        _tmp: tmp,
        data,
        lib,
        ids,
    }
}

impl Fixture {
    fn id(&self, title: &str) -> &str {
        &self.ids[title]
    }

    fn apps(&self, limits: Limits) -> (Arc<Queue>, Router, Router) {
        let q = Queue::open(&self.data, limits);
        let host = Router::new().nest(
            "/api/v1/queue",
            routes::host_router(
                Arc::clone(&q),
                LibraryHost::fixed(Some(Arc::clone(&self.lib))),
            ),
        );
        let guest = Router::new()
            .nest(
                "/guest/v1",
                routes::guest_router(
                    Arc::clone(&q),
                    LibraryHost::fixed(Some(Arc::clone(&self.lib))),
                ),
            )
            .layer(MockConnectInfo(SocketAddr::from((
                [192, 168, 1, 50],
                50000,
            ))));
        (q, host, guest)
    }
}

struct Call<'a> {
    method: &'a str,
    uri: String,
    device: Option<&'a str>,
    body: Option<Value>,
    content_type: &'a str,
}

fn call<'a>(method: &'a str, uri: impl Into<String>) -> Call<'a> {
    Call {
        method,
        uri: uri.into(),
        device: None,
        body: None,
        content_type: "application/json",
    }
}

impl<'a> Call<'a> {
    fn device(mut self, d: &'a str) -> Self {
        self.device = Some(d);
        self
    }
    fn json(mut self, v: Value) -> Self {
        self.body = Some(v);
        self
    }
    async fn send(self, app: &Router) -> (StatusCode, Value) {
        let (status, _, bytes) = self.send_raw(app).await;
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
    async fn send_raw(self, app: &Router) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let mut req = Request::builder().method(self.method).uri(&self.uri);
        if let Some(d) = self.device {
            req = req.header(routes::DEVICE_HEADER, d);
        }
        if self.body.is_some() {
            req = req.header(header::CONTENT_TYPE, self.content_type);
        }
        let req = req
            .body(
                self.body
                    .map_or_else(Body::empty, |b| Body::from(b.to_string())),
            )
            .unwrap();
        let res = app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = res.into_body().collect().await.unwrap().to_bytes().to_vec();
        (status, headers, bytes)
    }
}

async fn guest_add(guest: &Router, dev: &str, name: &str, song: &str) -> (StatusCode, Value) {
    call("POST", "/guest/v1/queue")
        .device(dev)
        .json(json!({"song_id": song, "name": name}))
        .send(guest)
        .await
}

fn titles(view: &Value) -> Vec<String> {
    view["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["song"]["title"].as_str().unwrap().to_string())
        .collect()
}

fn entry_id(view: &Value, title: &str) -> u64 {
    view["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["song"]["title"] == title)
        .unwrap()["id"]
        .as_u64()
        .unwrap()
}

#[tokio::test]
async fn guests_queue_songs_with_ownership_and_caps() {
    let f = fixture();
    let (_q, host, guest) = f.apps(RELAXED);

    // Empty queue, default config.
    let (s, v) = call("GET", "/guest/v1/queue")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["entries"], json!([]));
    assert_eq!(v["config"]["max_per_guest"], queue::DEFAULT_MAX_PER_GUEST);
    assert_eq!(v["you"], json!({"queued": 0, "max": 3}));

    // Anna adds two, Ben one, Anna a third; order is arrival order.
    for (dev, name, song) in [
        (DEV_A, "Anna", "Song 0"),
        (DEV_A, "Anna", "Song 1"),
        (DEV_B, "Ben", "Song 2"),
        (DEV_A, "  Anna\u{202E}  ", "Song 3"),
    ] {
        let (s, e) = guest_add(&guest, dev, name, f.id(song)).await;
        assert_eq!(s, StatusCode::CREATED, "{song}: {e}");
        assert_eq!(e["added_by"], if dev == DEV_A { "Anna" } else { "Ben" });
        assert_eq!(e["mine"], true);
    }
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(titles(&v), ["Song 0", "Song 1", "Song 2", "Song 3"]);
    let mine: Vec<bool> = v["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["mine"].as_bool().unwrap())
        .collect();
    assert_eq!(mine, [true, true, false, true]);
    assert_eq!(v["you"]["queued"], 3);
    // The device ids never appear in what guests see.
    let text = v.to_string();
    assert!(!text.contains(DEV_A) && !text.contains(DEV_B), "{text}");

    // Per-guest cap (3), duplicates, unplayable and unknown songs.
    let (s, e) = guest_add(&guest, DEV_A, "Anna", f.id("Song 4")).await;
    assert_eq!(
        (s, e["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("limit_reached"))
    );
    let (s, e) = guest_add(&guest, DEV_B, "Ben", f.id("Song 0")).await;
    assert_eq!(
        (s, e["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("already_queued"))
    );
    let (s, e) = guest_add(&guest, DEV_B, "Ben", f.id("Broken")).await;
    assert_eq!(
        (s, e["error"]["code"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("not_playable"))
    );
    let (s, e) = guest_add(&guest, DEV_B, "Ben", "0123456789abcdef01234567").await;
    assert_eq!(
        (s, e["error"]["code"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found"))
    );

    // Ownership: Ben can neither remove nor move Anna's songs.
    let anna0 = entry_id(&v, "Song 0");
    let (s, e) = call("DELETE", format!("/guest/v1/queue/{anna0}"))
        .device(DEV_B)
        .send(&guest)
        .await;
    assert_eq!(
        (s, e["error"]["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("not_yours"))
    );
    let (s, _) = call("POST", format!("/guest/v1/queue/{anna0}/move"))
        .device(DEV_B)
        .json(json!({"direction": "down"}))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // Anna reorders only among her own entries: Song 3 "up" swaps with Song 1,
    // never jumping over Ben's Song 2 into his slot.
    let anna3 = entry_id(&v, "Song 3");
    let (s, v) = call("POST", format!("/guest/v1/queue/{anna3}/move"))
        .device(DEV_A)
        .json(json!({"direction": "up"}))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(titles(&v), ["Song 0", "Song 3", "Song 2", "Song 1"]);
    let (_, v) = call("POST", format!("/guest/v1/queue/{anna3}/move"))
        .device(DEV_A)
        .json(json!({"direction": "up"}))
        .send(&guest)
        .await;
    assert_eq!(titles(&v), ["Song 3", "Song 0", "Song 2", "Song 1"]);
    // Already her first: no-op.
    let (s, v) = call("POST", format!("/guest/v1/queue/{anna3}/move"))
        .device(DEV_A)
        .json(json!({"direction": "up"}))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(titles(&v), ["Song 3", "Song 0", "Song 2", "Song 1"]);
    // Ben has one entry: moving it does nothing.
    let ben2 = entry_id(&v, "Song 2");
    let (_, v) = call("POST", format!("/guest/v1/queue/{ben2}/move"))
        .device(DEV_B)
        .json(json!({"direction": "up"}))
        .send(&guest)
        .await;
    assert_eq!(titles(&v), ["Song 3", "Song 0", "Song 2", "Song 1"]);

    // Anna removes one and may add again.
    let (s, v) = call("DELETE", format!("/guest/v1/queue/{anna0}"))
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(titles(&v), ["Song 3", "Song 2", "Song 1"]);
    let (s, _) = guest_add(&guest, DEV_A, "Anna", f.id("Song 4")).await;
    assert_eq!(s, StatusCode::CREATED);

    // The host sees everything, adds without caps, moves and removes anything.
    let (s, e) = call("POST", "/api/v1/queue")
        .json(json!({"song_id": f.id("Song 5")}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(
        (e["added_by"].as_str(), e["by_host"].as_bool()),
        (Some("Host"), Some(true))
    );
    let (_, v) = call("GET", "/api/v1/queue").send(&host).await;
    assert_eq!(
        titles(&v),
        ["Song 3", "Song 2", "Song 1", "Song 4", "Song 5"]
    );
    assert!(v.get("you").is_none());
    let host5 = entry_id(&v, "Song 5");
    let (_, v) = call("POST", format!("/api/v1/queue/{host5}/move"))
        .json(json!({"to": 0}))
        .send(&host)
        .await;
    assert_eq!(
        titles(&v),
        ["Song 5", "Song 3", "Song 2", "Song 1", "Song 4"]
    );
    let (_, v) = call("POST", format!("/api/v1/queue/{ben2}/move"))
        .json(json!({"to": 99}))
        .send(&host)
        .await;
    assert_eq!(
        titles(&v),
        ["Song 5", "Song 3", "Song 1", "Song 4", "Song 2"]
    );
    let (s, v) = call("DELETE", format!("/api/v1/queue/{ben2}"))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(titles(&v), ["Song 5", "Song 3", "Song 1", "Song 4"]);
    // Guests cannot remove the host's entries either.
    let (s, _) = call("DELETE", format!("/guest/v1/queue/{host5}"))
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // A lower cap applies to new adds; turning the queue off blocks guests only.
    let cfg = json!({"enabled": true, "auto_advance": false, "max_per_guest": 1});
    let (s, c) = call("PUT", "/api/v1/queue/config")
        .json(cfg.clone())
        .send(&host)
        .await;
    assert_eq!((s, &c), (StatusCode::OK, &cfg));
    let (s, e) = guest_add(&guest, DEV_B, "Ben", f.id("Song 6")).await;
    assert_eq!(s, StatusCode::CREATED, "{e}");
    let (s, _) = guest_add(&guest, DEV_B, "Ben", f.id("Song 7")).await;
    assert_eq!(s, StatusCode::CONFLICT);
    call("PUT", "/api/v1/queue/config")
        .json(json!({"enabled": false, "auto_advance": true, "max_per_guest": 3}))
        .send(&host)
        .await;
    let (s, e) = guest_add(&guest, DEV_B, "Ben", f.id("Song 7")).await;
    assert_eq!(
        (s, e["error"]["code"].as_str()),
        (StatusCode::FORBIDDEN, Some("queue_disabled"))
    );
    let (s, _) = call("POST", "/api/v1/queue")
        .json(json!({"song_id": f.id("Song 7")}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let (s, _) = call("PUT", "/api/v1/queue/config")
        .json(json!({"enabled": true, "auto_advance": true, "max_per_guest": 0}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Clear.
    let (s, v) = call("DELETE", "/api/v1/queue").send(&host).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["entries"], json!([]));
}

#[tokio::test]
async fn now_playing_lifecycle_and_lanes() {
    let f = fixture();
    let (_q, host, guest) = f.apps(RELAXED);
    guest_add(&guest, DEV_A, "Anna", f.id("Song 0")).await;
    guest_add(&guest, DEV_B, "Ben", f.id("Song 1")).await;
    guest_add(&guest, DEV_A, "Anna", f.id("Song 2")).await;
    let (_, v) = call("GET", "/api/v1/queue").send(&host).await;
    let first = entry_id(&v, "Song 0");

    // Start the next queued song: it leaves the queue and is now playing.
    let (s, p) = call("POST", "/api/v1/queue/playing")
        .json(json!({"song_id": f.id("Song 0"), "entry_id": first}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::OK, "{p}");
    assert_eq!(
        (p["song"]["title"].as_str(), p["added_by"].as_str()),
        (Some("Song 0"), Some("Anna"))
    );
    assert_eq!(p["by_host"], false);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(titles(&v), ["Song 1", "Song 2"]);
    assert_eq!(v["now_playing"]["mine"], true);
    // Guests cannot queue the song that is playing.
    let (s, _) = guest_add(&guest, DEV_B, "Ben", f.id("Song 0")).await;
    assert_eq!(s, StatusCode::CONFLICT);

    // Lanes: the guest whose phone sings lane 2 sees it as theirs.
    let (s, _) = call("PUT", "/api/v1/queue/playing/lanes")
        .json(json!({"lanes": [
            {"name": "Player 1", "color": "#4fe3c1", "score": 1234, "mic_key": "local:x"},
            {"name": "Ben", "color": "javascript:alert(1)", "score": 99999, "mic_key": format!("phone:{DEV_B}")},
        ]}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_B)
        .send(&guest)
        .await;
    let lanes = &v["now_playing"]["lanes"];
    assert_eq!(lanes[0]["mine"], false);
    assert_eq!(lanes[1]["mine"], true);
    assert_eq!(lanes[1]["player"], 2);
    assert_eq!(lanes[1]["score"], 10000, "scores are clamped");
    assert_eq!(
        lanes[1]["color"],
        Value::Null,
        "invalid colours are dropped"
    );
    assert!(!v.to_string().contains(DEV_B));

    // Finishing clears it. Starting a queued song directly from song select
    // (no entry id) also takes it out of the queue.
    call("DELETE", "/api/v1/queue/playing").send(&host).await;
    let (_, v) = call("GET", "/api/v1/queue").send(&host).await;
    assert_eq!(v["now_playing"], Value::Null);
    let (_, p) = call("POST", "/api/v1/queue/playing")
        .json(json!({"song_id": f.id("Song 2")}))
        .send(&host)
        .await;
    assert_eq!(p["added_by"], "Anna");
    let (_, v) = call("GET", "/api/v1/queue").send(&host).await;
    assert_eq!(titles(&v), ["Song 1"]);
    // A song that is not queued plays without an entry.
    let (_, p) = call("POST", "/api/v1/queue/playing")
        .json(json!({"song_id": f.id("Song 5")}))
        .send(&host)
        .await;
    assert_eq!(
        (
            p["entry_id"].clone(),
            p["added_by"].clone(),
            p["by_host"].clone()
        ),
        (Value::Null, Value::Null, Value::Bool(false))
    );
    // A wrong entry id is refused.
    let ben1 = entry_id(&v, "Song 1");
    let (s, _) = call("POST", "/api/v1/queue/playing")
        .json(json!({"song_id": f.id("Song 5"), "entry_id": ben1}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Requeue (game UI restarted mid-song): the queued song goes back to the front.
    call("POST", "/api/v1/queue/playing")
        .json(json!({"song_id": f.id("Song 1"), "entry_id": ben1}))
        .send(&host)
        .await;
    call("POST", "/api/v1/queue")
        .json(json!({"song_id": f.id("Song 6")}))
        .send(&host)
        .await;
    let (_, v) = call("DELETE", "/api/v1/queue/playing?requeue=true")
        .send(&host)
        .await;
    assert_eq!(titles(&v), ["Song 1", "Song 6"]);
    // A host-added entry that plays is marked as such (phones show no name).
    let host6 = entry_id(&v, "Song 6");
    let (_, p) = call("POST", "/api/v1/queue/playing")
        .json(json!({"song_id": f.id("Song 6"), "entry_id": host6}))
        .send(&host)
        .await;
    assert_eq!(
        (p["added_by"].as_str(), p["by_host"].as_bool()),
        (Some("Host"), Some(true))
    );
    let (_, v) = call("DELETE", "/api/v1/queue/playing?requeue=true")
        .send(&host)
        .await;
    assert_eq!(titles(&v), ["Song 6", "Song 1"]);
    let (_, v) = call("POST", format!("/api/v1/queue/{host6}/move"))
        .json(json!({"to": 99}))
        .send(&host)
        .await;
    assert_eq!(titles(&v), ["Song 1", "Song 6"]);
    assert_eq!(entry_id(&v, "Song 1"), ben1);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_B)
        .send(&guest)
        .await;
    assert_eq!(v["entries"][0]["mine"], true);
}

#[tokio::test]
async fn seats_tell_phones_their_player() {
    let f = fixture();
    let (_q, host, guest) = f.apps(RELAXED);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(v["you"].get("player"), None);

    let (s, _) = call("PUT", "/api/v1/queue/seats")
        .json(json!({"seats": [
            {"player": 1, "mic_key": "local:usb"},
            {"player": 2, "mic_key": format!("phone:{DEV_A}")},
        ]}))
        .send(&host)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(v["you"]["player"], 2);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_B)
        .send(&guest)
        .await;
    assert_eq!(v["you"].get("player"), None);
    assert!(!v.to_string().contains(DEV_A));

    for bad in [
        json!({"seats": [{"player": 0, "mic_key": "phone:x"}]}),
        json!({"seats": [{"player": 9, "mic_key": "phone:x"}]}),
        json!({"seats": [{"player": 300, "mic_key": "phone:x"}]}),
        json!({"seats": [{"player": 1, "mic_key": "x".repeat(200)}]}),
        json!({"seats": vec![json!({"player": 1, "mic_key": "k"}); 9]}),
        json!({"seats": [{"player": 1}]}),
    ] {
        let (s, _) = call("PUT", "/api/v1/queue/seats")
            .json(bad.clone())
            .send(&host)
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
    }
    // Guests cannot report seats.
    let (s, _) = call("PUT", "/guest/v1/queue/seats")
        .device(DEV_A)
        .json(json!({"seats": []}))
        .send(&guest)
        .await;
    assert!(s.is_client_error(), "{s}");
}

#[tokio::test]
async fn guest_input_is_validated() {
    let f = fixture();
    let (_q, _host, guest) = f.apps(RELAXED);
    let song = f.id("Song 0").to_string();
    let add = |dev: Option<&'static str>, body: Value| {
        let mut c = call("POST", "/guest/v1/queue").json(body);
        if let Some(d) = dev {
            c = c.device(d);
        }
        c
    };
    // Device id missing or malformed.
    let (s, _) = add(None, json!({"song_id": song, "name": "Anna"}))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    for bad in [
        "short",
        "has space in it 12345",
        "ümlautümlautümlaut",
        &"x".repeat(65),
    ] {
        let req = Request::builder()
            .method("POST")
            .uri("/guest/v1/queue")
            .header(header::CONTENT_TYPE, "application/json")
            .header(routes::DEVICE_HEADER, bad.as_bytes())
            .body(Body::from(
                json!({"song_id": song, "name": "Anna"}).to_string(),
            ))
            .unwrap();
        let res = guest.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{bad}");
    }
    // Names: required, at most 24 characters after cleaning.
    for name in [
        json!(null),
        json!(""),
        json!("   "),
        json!("\u{200B}\u{202E}"),
        json!("x".repeat(25)),
        json!(42),
    ] {
        let (s, _) = add(Some(DEV_A), json!({"song_id": song, "name": name}))
            .send(&guest)
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{name}");
    }
    // Song ids.
    for id in ["", "../../etc/passwd", "ZZZZZZZZZZZZZZZZZZZZZZZZ", "0123"] {
        let (s, _) = add(Some(DEV_A), json!({"song_id": id, "name": "Anna"}))
            .send(&guest)
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{id}");
    }
    // Bodies: JSON content type only, bounded size, well-formed.
    let mut c = add(Some(DEV_A), json!({"song_id": song, "name": "Anna"}));
    c.content_type = "application/x-www-form-urlencoded";
    assert_eq!(c.send(&guest).await.0, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let (s, _) = add(
        Some(DEV_A),
        json!({"song_id": song, "name": "Anna", "pad": "x".repeat(5000)}),
    )
    .send(&guest)
    .await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
    let (s, _) = add(Some(DEV_A), json!(["not", "an", "object"]))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call("POST", "/guest/v1/queue/1/move")
        .device(DEV_A)
        .json(json!({"direction": "sideways"}))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call("DELETE", "/guest/v1/queue/not-a-number")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call("DELETE", "/guest/v1/queue/12345")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Search limits.
    let long = "a".repeat(101);
    let (s, _) = call("GET", format!("/guest/v1/songs?q={long}"))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call("GET", "/guest/v1/songs?limit=abc").send(&guest).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, p) = call("GET", "/guest/v1/songs?limit=10000")
        .send(&guest)
        .await;
    assert_eq!((s, p["limit"].as_u64()), (StatusCode::OK, Some(60)));
    // Nothing was added by any of this.
    let (_, v) = call("GET", "/guest/v1/queue").send(&guest).await;
    assert_eq!(v["entries"], json!([]));
    assert!(v.get("you").is_none(), "anonymous viewers get no `you`");
}

#[tokio::test]
async fn adds_are_rate_limited_per_address() {
    let f = fixture();
    let (_q, _host, guest) = f.apps(Limits {
        add_burst: 2,
        add_refill: Duration::from_secs(3600),
        ..RELAXED
    });
    // Different device ids from the same address share the budget.
    assert_eq!(
        guest_add(&guest, DEV_A, "Anna", f.id("Song 0")).await.0,
        StatusCode::CREATED
    );
    assert_eq!(
        guest_add(&guest, DEV_B, "Ben", f.id("Song 1")).await.0,
        StatusCode::CREATED
    );
    let (s, h, body) = call("POST", "/guest/v1/queue")
        .device("cccccccccccccccccccccccc")
        .json(json!({"song_id": f.id("Song 2"), "name": "Cleo"}))
        .send_raw(&guest)
        .await;
    assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"]["code"], "rate_limited");
    let retry: u64 = h[header::RETRY_AFTER].to_str().unwrap().parse().unwrap();
    assert!((1..=3600).contains(&retry), "{retry}");
}

#[tokio::test]
async fn queue_survives_a_restart() {
    let f = fixture();
    {
        let (_q, host, guest) = f.apps(RELAXED);
        guest_add(&guest, DEV_A, "Anna", f.id("Song 0")).await;
        guest_add(&guest, DEV_B, "Ben", f.id("Song 1")).await;
        guest_add(&guest, DEV_A, "Anna", f.id("Song 2")).await;
        call("PUT", "/api/v1/queue/config")
            .json(json!({"enabled": true, "auto_advance": false, "max_per_guest": 5}))
            .send(&host)
            .await;
        call("POST", "/api/v1/queue/playing")
            .json(json!({"song_id": f.id("Song 0")}))
            .send(&host)
            .await;
    }
    assert!(f.data.join("queue.json").is_file());
    let (_q, host, guest) = f.apps(RELAXED);
    let (_, v) = call("GET", "/guest/v1/queue")
        .device(DEV_A)
        .send(&guest)
        .await;
    assert_eq!(titles(&v), ["Song 1", "Song 2"]);
    assert_eq!(v["now_playing"]["song"]["title"], "Song 0");
    assert_eq!(v["config"]["max_per_guest"], 5);
    assert_eq!(v["config"]["auto_advance"], false);
    // Ownership survives too, and new ids do not collide with old ones.
    assert_eq!(v["entries"][1]["mine"], true);
    let (_, e) = guest_add(&guest, DEV_A, "Anna", f.id("Song 3")).await;
    let ids: Vec<u64> = v["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_u64().unwrap())
        .collect();
    assert!(!ids.contains(&e["id"].as_u64().unwrap()));
    assert!(e["id"].as_u64().unwrap() > v["now_playing"]["entry_id"].as_u64().unwrap());
    // The game UI restarted: the playing song goes back to the front.
    let (_, v) = call("DELETE", "/api/v1/queue/playing?requeue=true")
        .send(&host)
        .await;
    assert_eq!(titles(&v), ["Song 0", "Song 1", "Song 2", "Song 3"]);

    // A corrupt file is set aside, not fatal.
    fs::write(f.data.join("queue.json"), b"{not json").unwrap();
    let (_q, _host, guest) = f.apps(RELAXED);
    let (_, v) = call("GET", "/guest/v1/queue").send(&guest).await;
    assert_eq!(v["entries"], json!([]));
    assert!(f.data.join("queue.json.bad").is_file());
}

#[tokio::test]
async fn guest_library_view_is_reduced() {
    let f = fixture();
    let (_q, _host, guest) = f.apps(RELAXED);
    let (s, p) = call("GET", "/guest/v1/songs?q=song&limit=3")
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(p["total"], 8);
    assert_eq!(p["items"].as_array().unwrap().len(), 3);
    let item = p["items"][0].as_object().unwrap();
    for hidden in [
        "path",
        "library_id",
        "problems",
        "audio_codec",
        "preview_start_ms",
    ] {
        assert!(!item.contains_key(hidden), "{hidden} must not be exposed");
    }
    assert!(item.contains_key("has_cover") && item.contains_key("playable"));
    let (s, p) = call("GET", "/guest/v1/songs?q=broken").send(&guest).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(p["items"][0]["playable"], false);

    let id = f.id("Song 3");
    let (s, d) = call("GET", format!("/guest/v1/songs/{id}"))
        .send(&guest)
        .await;
    assert_eq!((s, d["title"].as_str()), (StatusCode::OK, Some("Song 3")));
    let (s, h, body) = call("GET", format!("/guest/v1/songs/{id}/cover"))
        .send_raw(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(body, b"\xFF\xD8jpeg");
    assert_eq!(h[header::CONTENT_TYPE], "image/jpeg");
    // Nothing else of a song is reachable.
    for file in [
        "audio",
        "txt",
        "video",
        "background",
        "vocals",
        "instrumental",
    ] {
        let (s, _) = call("GET", format!("/guest/v1/songs/{id}/{file}"))
            .send(&guest)
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{file}");
    }
}

#[tokio::test]
async fn origins_list_and_filter() {
    let f = fixture();
    let (_q, _host, guest) = f.apps(RELAXED);
    let expected = json!({"items": [
        {"value": "Felix", "count": 2},
        {"value": "Juno", "count": 6},
        {"value": "Rosa", "count": 2},
    ]});
    let (s, o) = call("GET", "/guest/v1/origins").send(&guest).await;
    assert_eq!((s, &o), (StatusCode::OK, &expected));
    // The host API answers the same.
    let api = Router::new().nest(
        "/api/v1",
        ultragecko_server::api::router(Arc::clone(&f.lib)),
    );
    let (s, o) = call("GET", "/api/v1/origins").send(&api).await;
    assert_eq!((s, &o), (StatusCode::OK, &expected));
    // #TAGS keywords: none in this fixture; the guest list and filter still answer.
    let (s, k) = call("GET", "/guest/v1/keywords").send(&guest).await;
    assert_eq!((s, &k), (StatusCode::OK, &json!({"items": []})));
    let (s, p) = call("GET", "/guest/v1/songs?keyword=christmas")
        .send(&guest)
        .await;
    assert_eq!((s, &p["total"]), (StatusCode::OK, &json!(0)));

    // Guest search by origin (folded), combined with the search text.
    let (s, p) = call("GET", "/guest/v1/songs?origin=felix&limit=60")
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(p["total"], 2);
    assert_eq!(p["items"][0]["origins"], json!(["Juno", "Felix"]));
    let (_, p) = call("GET", "/guest/v1/songs?origin=Juno&q=artist%205")
        .send(&guest)
        .await;
    assert_eq!(p["total"], 1);
    let (_, p) = call("GET", "/guest/v1/songs?origin=").send(&guest).await;
    assert_eq!(p["total"], 9, "an empty origin means all songs");
    let (_, p) = call("GET", "/guest/v1/songs?origin=Nobody")
        .send(&guest)
        .await;
    assert_eq!(p["total"], 0);
    let long = "x".repeat(101);
    let (s, _) = call("GET", format!("/guest/v1/songs?origin={long}"))
        .send(&guest)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

/// The next data frame of an event stream (an SSE event; keep-alives are 15 s apart).
async fn next_event(body: &mut Body) -> String {
    let frame = tokio::time::timeout(Duration::from_secs(5), body.frame())
        .await
        .expect("event in time")
        .unwrap()
        .unwrap();
    String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap()
}

#[tokio::test]
async fn live_events_per_guest_and_stream_limit() {
    let f = fixture();
    let (_q, host, guest) = f.apps(RELAXED);
    let open = |dev: &str| {
        Request::builder()
            .uri(format!("/guest/v1/queue/events?device={dev}"))
            .body(Body::empty())
            .unwrap()
    };
    let res = guest.clone().oneshot(open(DEV_A)).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut body = res.into_body();
    let first = next_event(&mut body).await;
    assert!(first.starts_with("event: queue\ndata: "), "{first}");
    guest_add(&guest, DEV_A, "Anna", f.id("Song 0")).await;
    let second = next_event(&mut body).await;
    let data: Value =
        serde_json::from_str(second.trim_start_matches("event: queue\ndata: ").trim()).unwrap();
    assert_eq!(titles(&data), ["Song 0"]);
    assert_eq!(data["entries"][0]["mine"], true);
    assert!(!second.contains(DEV_A));

    // Host stream sees the same change.
    let res = host
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/queue/events")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let mut hbody = res.into_body();
    let h = next_event(&mut hbody).await;
    assert!(h.contains("Song 0"));

    // At most MAX_STREAMS_PER_IP live streams per address (one is open above): a
    // newer one closes the oldest instead of being refused (stale phone connections
    // must not lock a guest out).
    let mut held = Vec::new();
    for _ in 1..queue::MAX_STREAMS_PER_IP {
        let res = guest.clone().oneshot(open(DEV_B)).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        held.push(res);
    }
    let res = guest.clone().oneshot(open(DEV_B)).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ended = tokio::time::timeout(Duration::from_secs(5), body.frame())
        .await
        .expect("the oldest stream ends promptly");
    assert!(ended.is_none(), "the oldest stream was closed");
    // The others stay open.
    let mut newest = res.into_body();
    assert!(next_event(&mut newest).await.starts_with("event: queue"));
    // Malformed device ids are refused.
    let res = guest.clone().oneshot(open("bad%20id")).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    drop(held);
}

#[test]
fn names_are_cleaned() {
    assert_eq!(
        queue::clean_name("  Anna   Lena \n").as_deref(),
        Some("Anna Lena")
    );
    assert_eq!(queue::clean_name("Ann\u{202E}a").as_deref(), Some("Anna"));
    assert_eq!(queue::clean_name("Zoë 🎤").as_deref(), Some("Zoë 🎤"));
    assert_eq!(
        queue::clean_name(&"é".repeat(24)).map(|s| s.chars().count()),
        Some(24)
    );
    assert!(queue::clean_name(&"é".repeat(25)).is_none());
    assert!(queue::clean_name("\u{0007}\u{200B}").is_none());
    assert!(queue::valid_device_id("0123456789abcdef01234567"));
    assert!(!queue::valid_device_id("0123456"));
    assert!(!queue::valid_device_id("abc/../../defgh"));
}
