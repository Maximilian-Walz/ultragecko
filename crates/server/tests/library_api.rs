//! Library index + `/api/v1` integration tests on a temporary library built
//! from `testdata/songs` plus tiny generated media files.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use ultragecko_server::{api, library::Library};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata/songs");

/// Bytes of the generated video file: 0, 1, ..., 255, 0, 1, ... (1000 bytes).
fn video_bytes() -> Vec<u8> {
    (0..1000u32).map(|i| (i % 256) as u8).collect()
}

struct TestLib {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    lib: Arc<Library>,
    app: Router,
}

/// Layout (folder per fixture, media next to it):
/// - `clean_modern`: audio stored as lowercase `paper lanterns.ogg` (case-insensitive
///   match), video + cover present, background/vocals/instrumental missing.
/// - `legacy_cp1252`: audio named in NFD form (macOS style).
/// - `duet` plus `Dupes/duet_copy.txt`: the same song with CRLF line endings (same id).
/// - `escape`: references `../secret.mp3`, which exists but must never be served.
/// - `readme.txt` (not a song) and `._clean_modern.txt` (hidden AppleDouble file).
fn build() -> TestLib {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("Songs");
    fs::create_dir_all(&root).unwrap();
    for entry in fs::read_dir(FIXTURES).unwrap() {
        let path = entry.unwrap().path();
        let stem = path.file_stem().unwrap().to_str().unwrap().to_string();
        let dir = root.join(&stem);
        fs::create_dir_all(&dir).unwrap();
        fs::copy(&path, dir.join(format!("{stem}.txt"))).unwrap();
        let parsed = ultragecko_core::song::parse(&fs::read(&path).unwrap());
        let h = &parsed.song.headers;
        match stem.as_str() {
            "clean_modern" => {
                fs::write(dir.join("paper lanterns.ogg"), b"OggS-audio").unwrap();
                fs::write(dir.join("Paper Lanterns.mp4"), video_bytes()).unwrap();
                fs::write(dir.join("PAPER LANTERNS [CO].JPG"), b"\xFF\xD8jpeg").unwrap();
                fs::write(root.join("._clean_modern.txt"), b"\x00\x05\x16\x07binary").unwrap();
            }
            "legacy_cp1252" => {
                let nfd = "Gru\u{308}\u{df}e.mp3";
                fs::write(dir.join(nfd), b"ID3").unwrap();
            }
            _ => {
                if let Some(a) = h.audio_file() {
                    fs::write(dir.join(a), b"audio").unwrap();
                }
            }
        }
    }
    let dupes = root.join("Dupes");
    fs::create_dir_all(&dupes).unwrap();
    let duet = fs::read_to_string(root.join("duet/duet.txt")).unwrap();
    fs::write(dupes.join("duet_copy.txt"), duet.replace('\n', "\r\n")).unwrap();
    let esc = root.join("escape");
    fs::create_dir_all(&esc).unwrap();
    fs::write(
        esc.join("escape.txt"),
        "#TITLE:Escape Artist\n#ARTIST:Sneaky\n#MP3:../secret.mp3\n#COVER:/etc/passwd\n#BPM:100\n: 0 4 0 a\nE\n",
    )
    .unwrap();
    fs::write(root.join("secret.mp3"), b"secret").unwrap();
    fs::write(
        root.join("readme.txt"),
        "Thanks for downloading these songs!\n",
    )
    .unwrap();

    let lib = Library::open(
        &tmp.path().join("data/library.sqlite"),
        std::slice::from_ref(&root),
    )
    .unwrap();
    let report = lib.scan_blocking().unwrap().unwrap();
    assert_eq!(report.not_songs, 1, "readme.txt is not a song: {report:?}");
    let app = Router::new().nest("/api/v1", api::router(Arc::clone(&lib)));
    TestLib {
        _tmp: tmp,
        root,
        lib,
        app,
    }
}

struct Resp {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|e| panic!("not JSON ({e}): {}", String::from_utf8_lossy(&self.body)))
    }
    fn header(&self, name: header::HeaderName) -> &str {
        self.headers.get(name).map_or("", |v| v.to_str().unwrap())
    }
}

async fn request(app: &Router, method: &str, uri: &str, headers: &[(&str, &str)]) -> Resp {
    let mut req = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let resp = app
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let body = resp
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    Resp {
        status,
        headers,
        body,
    }
}

async fn get(app: &Router, uri: &str) -> Resp {
    request(app, "GET", uri, &[]).await
}

async fn get_json(app: &Router, uri: &str) -> Value {
    let r = get(app, uri).await;
    assert_eq!(
        r.status,
        StatusCode::OK,
        "{uri}: {}",
        String::from_utf8_lossy(&r.body)
    );
    r.json()
}

fn titles(page: &Value) -> Vec<String> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["title"].as_str().unwrap().to_string())
        .collect()
}

async fn id_of(app: &Router, title_query: &str) -> String {
    let page = get_json(app, &format!("/api/v1/songs?q={title_query}")).await;
    assert_eq!(page["total"], 1, "{title_query}: {page}");
    page["items"][0]["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn listing_search_filters_and_sorting() {
    let t = build();
    let all = get_json(&t.app, "/api/v1/songs?limit=500").await;
    // 12 fixtures + escape; the CRLF duet copy is a duplicate and hidden.
    assert_eq!(all["total"], 13, "{all}");
    let artists: Vec<&str> = all["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["artist"].as_str().unwrap())
        .collect();
    let mut sorted = artists.clone();
    sorted.sort_by_key(|a| a.to_lowercase());
    assert_eq!(artists, sorted, "default sort is by artist");
    assert!(
        !all.to_string().contains(t.root.to_str().unwrap()),
        "no absolute paths in listings"
    );

    // Accent- and case-insensitive prefix search across fields.
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=KOLN").await),
        ["Grüße aus Köln"]
    );
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=GRU%C3%9F%20k%C3%B6").await),
        ["Grüße aus Köln"]
    );
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=grusse").await),
        ["Grüße aus Köln"],
        "ß folds to ss"
    );
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=lantern").await),
        ["Paper Lanterns"]
    );
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=placeholder%20paper").await),
        ["Paper Lanterns"]
    );
    // Other fields: edition, genre, duet singer names.
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=synthwave").await),
        ["Paper Lanterns"]
    );
    assert_eq!(
        titles(&get_json(&t.app, "/api/v1/songs?q=singer%20two").await),
        ["Two Voices Test"]
    );
    // FTS syntax in user input is harmless.
    let r = get(&t.app, "/api/v1/songs?q=%22unbalanced%20OR%20NEAR(").await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(
        get_json(&t.app, "/api/v1/songs?q=zzzznotthere").await["total"],
        0
    );

    // Filters.
    let german = get_json(&t.app, "/api/v1/songs?language=GERMAN").await;
    assert!(
        titles(&german).contains(&"Grüße aus Köln".to_string()),
        "{german}"
    );
    let duets = get_json(&t.app, "/api/v1/songs?duet=true").await;
    assert_eq!(duets["total"], 2, "{duets}");
    let video = get_json(&t.app, "/api/v1/songs?has_video=true").await;
    assert_eq!(titles(&video), ["Paper Lanterns"]);
    let year = get_json(&t.app, "/api/v1/songs?year_from=2020&year_to=2030").await;
    assert_eq!(titles(&year), ["Paper Lanterns"]);
    let edition = get_json(&t.app, "/api/v1/songs?edition=test%20edition").await;
    assert_eq!(edition["total"], 1);
    let playable = get_json(&t.app, "/api/v1/songs?playable=true&limit=500").await;
    for s in playable["items"].as_array().unwrap() {
        assert_eq!(s["playable"], true);
    }
    assert!(titles(&playable).contains(&"Paper Lanterns".to_string()));
    assert!(
        !titles(&playable).contains(&"Escape Artist".to_string()),
        "escaping audio is not playable"
    );

    // Sorting and pagination.
    let by_title = get_json(
        &t.app,
        "/api/v1/songs?sort=title&order=desc&limit=3&offset=1",
    )
    .await;
    assert_eq!(by_title["limit"], 3);
    assert_eq!(by_title["offset"], 1);
    let all_titles =
        titles(&get_json(&t.app, "/api/v1/songs?sort=title&order=desc&limit=500").await);
    assert_eq!(titles(&by_title), all_titles[1..4]);
    let by_year = get_json(&t.app, "/api/v1/songs?sort=year&limit=1").await;
    assert_eq!(
        titles(&by_year),
        ["Paper Lanterns"],
        "songs with a year come first"
    );
    let added = get_json(&t.app, "/api/v1/songs?sort=added").await;
    assert_eq!(added["total"], 13);

    // Bad parameters are JSON errors.
    let r = get(&t.app, "/api/v1/songs?sort=bogus").await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["error"]["code"], "bad_request");
    let r = get(&t.app, "/api/v1/nope").await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"]["code"], "not_found");
}

#[tokio::test]
async fn song_detail_json() {
    let t = build();
    let id = id_of(&t.app, "lanterns").await;
    let d = get_json(&t.app, &format!("/api/v1/songs/{id}")).await;
    assert_eq!(d["id"], id.as_str());
    assert_eq!(d["title"], "Paper Lanterns");
    assert_eq!(d["path"], "clean_modern/clean_modern.txt");
    assert_eq!(d["format_version"], "1.2.0");
    assert_eq!(d["encoding"], "utf8");
    assert_eq!(d["playable"], true);
    assert_eq!(
        d["headers"]["genre"],
        serde_json::json!(["Pop", "Synthwave"])
    );
    assert_eq!(d["languages"], serde_json::json!(["English", "German"]));
    // Media: case-insensitive match, missing ones reported.
    assert_eq!(d["media"]["audio"]["declared"], "Paper Lanterns.ogg");
    assert_eq!(d["media"]["audio"]["available"], true);
    assert_eq!(
        d["media"]["audio"]["url"],
        format!("/api/v1/songs/{id}/audio")
    );
    assert_eq!(d["media"]["cover"]["available"], true);
    assert_eq!(d["media"]["background"]["available"], false);
    assert_eq!(d["media"]["background"]["missing_reason"], "not_found");
    assert_eq!(d["problems"]["missing_media"], 3);
    // Chart: beats and ms. Legacy units: BPM is quarter beats, VIDEOGAP/START/PREVIEWSTART seconds.
    let c = &d["chart"];
    assert_eq!(c["time_units"], "legacy");
    assert_eq!(c["video_gap_ms"], 500.0);
    assert_eq!(c["start_ms"], 1500.0);
    assert_eq!(c["preview_start_ms"], 12250.0);
    let gap = c["gap_ms"].as_f64().unwrap();
    let mpb = c["ms_per_beat"].as_f64().unwrap();
    assert!((mpb - 60_000.0 / (c["bpm"].as_f64().unwrap() * 4.0)).abs() < 1e-9);
    let voices = c["voices"].as_array().unwrap();
    assert_eq!(voices.len(), 1);
    let note = &voices[0]["lines"][0]["notes"][0];
    let beat = note["start_beat"].as_f64().unwrap();
    assert!((note["start_ms"].as_f64().unwrap() - (gap + beat * mpb)).abs() < 1e-9);
    assert_eq!(
        note["midi"].as_i64().unwrap(),
        note["pitch"].as_i64().unwrap() + 60
    );
    assert!(note["kind"].is_string());
    assert!(
        !d.to_string().contains(t.root.to_str().unwrap()),
        "no absolute paths"
    );

    // Duet + duplicate: the CRLF copy has the same id and is listed under duplicates.
    let duet_id = id_of(&t.app, "two%20voices").await;
    let duet = get_json(&t.app, &format!("/api/v1/songs/{duet_id}")).await;
    assert_eq!(duet["duet"], true);
    assert_eq!(duet["chart"]["voices"][1]["name"], "Singer Two");
    assert_eq!(duet["duplicates"][0]["path"], "Dupes/duet_copy.txt");

    // v2 units: VIDEOGAP in ms.
    let v2 = get_json(
        &t.app,
        &format!("/api/v1/songs/{}", id_of(&t.app, "draft").await),
    )
    .await;
    assert_eq!(v2["chart"]["time_units"], "v2");
    assert_eq!(v2["chart"]["video_gap_ms"], -250.0);

    // Diagnostics of a broken song.
    let broken = get_json(
        &t.app,
        &format!("/api/v1/songs/{}", id_of(&t.app, "garbage").await),
    )
    .await;
    let kinds: Vec<&str> = broken["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["kind"].as_str().unwrap())
        .collect();
    assert!(kinds.contains(&"unknown_note_type"), "{kinds:?}");
    assert_eq!(broken["parse_ok"], false);

    // cp1252 song: decoded metadata, NFD-named audio file found.
    let legacy = get_json(
        &t.app,
        &format!("/api/v1/songs/{}", id_of(&t.app, "koln").await),
    )
    .await;
    assert_eq!(legacy["encoding"], "windows1252");
    assert_eq!(legacy["artist"], "Die Übungsgruppe");
    assert_eq!(legacy["media"]["audio"]["available"], true);

    let r = get(&t.app, "/api/v1/songs/000000000000000000000000").await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"]["code"], "not_found");
}

#[tokio::test]
async fn media_ranges_and_caching() {
    let t = build();
    let id = id_of(&t.app, "lanterns").await;
    let url = format!("/api/v1/songs/{id}/video");
    let full = get(&t.app, &url).await;
    assert_eq!(full.status, StatusCode::OK);
    assert_eq!(full.body, video_bytes());
    assert_eq!(full.header(header::CONTENT_TYPE), "video/mp4");
    assert_eq!(full.header(header::ACCEPT_RANGES), "bytes");
    assert_eq!(full.header(header::CONTENT_LENGTH), "1000");
    let etag = full.header(header::ETAG).to_string();
    let last_modified = full.header(header::LAST_MODIFIED).to_string();
    assert!(etag.starts_with('"'));
    assert!(!last_modified.is_empty());

    let part = request(&t.app, "GET", &url, &[("range", "bytes=10-19")]).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.header(header::CONTENT_RANGE), "bytes 10-19/1000");
    assert_eq!(part.body, video_bytes()[10..20]);
    let open = request(&t.app, "GET", &url, &[("range", "bytes=990-")]).await;
    assert_eq!(open.body, video_bytes()[990..]);
    let suffix = request(&t.app, "GET", &url, &[("range", "bytes=-5")]).await;
    assert_eq!(suffix.header(header::CONTENT_RANGE), "bytes 995-999/1000");
    assert_eq!(suffix.body, video_bytes()[995..]);
    let bad = request(&t.app, "GET", &url, &[("range", "bytes=5000-")]).await;
    assert_eq!(bad.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(bad.header(header::CONTENT_RANGE), "bytes */1000");
    let multi = request(&t.app, "GET", &url, &[("range", "bytes=0-1,5-6")]).await;
    assert_eq!(
        multi.status,
        StatusCode::OK,
        "multi-range falls back to the full file"
    );

    let cached = request(&t.app, "GET", &url, &[("if-none-match", &etag)]).await;
    assert_eq!(cached.status, StatusCode::NOT_MODIFIED);
    assert!(cached.body.is_empty());
    let cached = request(
        &t.app,
        "GET",
        &url,
        &[("if-modified-since", &last_modified)],
    )
    .await;
    assert_eq!(cached.status, StatusCode::NOT_MODIFIED);
    let changed = request(&t.app, "GET", &url, &[("if-none-match", "\"other\"")]).await;
    assert_eq!(changed.status, StatusCode::OK);
    let if_range = request(
        &t.app,
        "GET",
        &url,
        &[("range", "bytes=0-0"), ("if-range", "\"stale\"")],
    )
    .await;
    assert_eq!(
        if_range.status,
        StatusCode::OK,
        "If-Range mismatch sends the full file"
    );
    let if_range = request(
        &t.app,
        "GET",
        &url,
        &[("range", "bytes=0-0"), ("if-range", &etag)],
    )
    .await;
    assert_eq!(if_range.status, StatusCode::PARTIAL_CONTENT);

    let head = request(&t.app, "HEAD", &url, &[]).await;
    assert_eq!(head.status, StatusCode::OK);
    assert_eq!(head.header(header::CONTENT_LENGTH), "1000");
    assert!(head.body.is_empty());

    let audio = get(&t.app, &format!("/api/v1/songs/{id}/audio")).await;
    assert_eq!(audio.status, StatusCode::OK);
    assert_eq!(audio.header(header::CONTENT_TYPE), "audio/ogg");
    assert_eq!(audio.body, b"OggS-audio");
    let cover = get(&t.app, &format!("/api/v1/songs/{id}/cover")).await;
    assert_eq!(cover.header(header::CONTENT_TYPE), "image/jpeg");
    assert_eq!(cover.header(header::CACHE_CONTROL), "no-cache");
    // Thumbnail URLs (`?w=`) may be kept by the browser for a day.
    let thumb = get(&t.app, &format!("/api/v1/songs/{id}/cover?w=240")).await;
    assert_eq!(thumb.status, StatusCode::OK);
    assert_eq!(
        thumb.header(header::CACHE_CONTROL),
        "private, max-age=86400"
    );
    assert!(!thumb.header(header::ETAG).is_empty());
    let txt = get(&t.app, &format!("/api/v1/songs/{id}/txt")).await;
    assert_eq!(txt.status, StatusCode::OK);
    assert_eq!(
        txt.header(header::CONTENT_TYPE),
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        txt.body,
        fs::read(Path::new(FIXTURES).join("clean_modern.txt")).unwrap()
    );
    let legacy = id_of(&t.app, "koln").await;
    let txt = get(&t.app, &format!("/api/v1/songs/{legacy}/txt")).await;
    assert_eq!(
        txt.header(header::CONTENT_TYPE),
        "text/plain; charset=windows-1252"
    );

    let missing = get(&t.app, &format!("/api/v1/songs/{id}/background")).await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert_eq!(missing.json()["error"]["code"], "not_found");
}

#[tokio::test]
async fn path_traversal_is_impossible() {
    let t = build();
    let esc = id_of(&t.app, "escape").await;
    let d = get_json(&t.app, &format!("/api/v1/songs/{esc}")).await;
    assert_eq!(d["media"]["audio"]["available"], false);
    assert_eq!(d["media"]["audio"]["missing_reason"], "outside_folder");
    assert_eq!(d["media"]["cover"]["missing_reason"], "outside_folder");
    for uri in [
        format!("/api/v1/songs/{esc}/audio"),
        format!("/api/v1/songs/{esc}/cover"),
        format!("/api/v1/songs/{esc}/..%2F..%2Fsecret.mp3"),
        format!("/api/v1/songs/{esc}/%2e%2e"),
        "/api/v1/songs/..%2F..%2Fsecret.mp3/audio".to_string(),
        "/api/v1/songs/../../secret.mp3".to_string(),
        "/api/v1/songs/%2Fetc%2Fpasswd/txt".to_string(),
        "/api/v1/songs/secret.mp3/txt".to_string(),
    ] {
        let r = get(&t.app, &uri).await;
        assert!(
            r.status == StatusCode::NOT_FOUND || r.status == StatusCode::BAD_REQUEST,
            "{uri}: {}",
            r.status
        );
        assert_ne!(r.body, b"secret", "{uri}");
    }
}

#[tokio::test]
async fn problems_stats_and_scan_status() {
    let t = build();
    let p = get_json(&t.app, "/api/v1/problems?limit=500").await;
    let paths: Vec<&str> = p["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["path"].as_str().unwrap())
        .collect();
    assert!(
        paths.contains(&"broken_garbage/broken_garbage.txt"),
        "{paths:?}"
    );
    assert!(
        paths.contains(&"Dupes/duet_copy.txt"),
        "duplicates are problems"
    );
    assert_eq!(p["items"][0]["playable"], false, "unplayable first");
    let dup = p["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["path"] == "Dupes/duet_copy.txt")
        .unwrap();
    assert_eq!(dup["duplicate"], true);

    let errors = get_json(&t.app, "/api/v1/problems?filter=errors&limit=500").await;
    for e in errors["items"].as_array().unwrap() {
        assert!(e["problems"]["errors"].as_u64().unwrap() > 0);
        assert!(
            e["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|d| d["severity"] == "error")
        );
    }
    let kind = get_json(&t.app, "/api/v1/problems?kind=missing_end_marker").await;
    assert_eq!(kind["total"], 1);
    assert_eq!(
        kind["items"][0]["path"],
        "broken_missing_end/broken_missing_end.txt"
    );
    let missing_bg = get_json(&t.app, "/api/v1/problems?missing=background").await;
    assert_eq!(missing_bg["total"], 1);
    assert_eq!(
        missing_bg["items"][0]["missing_media"][0]["kind"],
        "background"
    );
    let same = get_json(&t.app, "/api/v1/problems?filter=same_song").await;
    let same: Vec<(&str, bool)> = same["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["path"].as_str().unwrap(),
                e["duplicate"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(same.len(), 2, "both copies: {same:?}");
    assert!(!same[0].1 && same[1].1, "the listed one first: {same:?}");
    let all = p["total"].as_u64().unwrap();
    let plays = get_json(&t.app, "/api/v1/problems?playable=true").await;
    let not = get_json(&t.app, "/api/v1/problems?playable=false").await;
    assert_eq!(
        plays["total"].as_u64().unwrap() + not["total"].as_u64().unwrap(),
        all
    );
    assert_eq!(not["items"][0]["playable"], false);
    let r = get(&t.app, "/api/v1/problems?filter=nope").await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    let s = get_json(&t.app, "/api/v1/stats").await;
    assert_eq!(s["songs"], 13);
    assert_eq!(s["files"], 14);
    assert_eq!(s["duplicate_files"], 1);
    assert_eq!(s["duets"], 2);
    assert_eq!(s["with_video"], 1);
    assert_eq!(s["encodings"]["windows1252"], 1);
    assert_eq!(s["libraries"][0]["name"], "Songs");
    assert_eq!(s["scan"]["last"]["txt_files"], 15, "{s}");
    assert!(
        !s.to_string().contains(t.root.to_str().unwrap()),
        "no absolute paths in stats"
    );

    let st = get_json(&t.app, "/api/v1/scan").await;
    assert_eq!(st["running"], false);
    assert_eq!(st["phase"], "idle");
    let r = request(&t.app, "POST", "/api/v1/scan", &[]).await;
    assert_eq!(r.status, StatusCode::ACCEPTED);
    assert_eq!(r.json()["started"], true);
    for _ in 0..200 {
        if !t.lib.scan_status().running {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let st = get_json(&t.app, "/api/v1/scan").await;
    assert_eq!(st["running"], false);
    assert_eq!(st["last"]["unchanged"], 14, "{st}");
    assert_eq!(st["last"]["parsed"], 0);
}

#[tokio::test]
async fn incremental_rescan() {
    let t = build();
    let old_id = id_of(&t.app, "lanterns").await;
    let draft_id = id_of(&t.app, "draft").await;

    // Modify one song (new title, different size), delete another, add a missing
    // background image to an unchanged song, add a new song.
    let clean = t.root.join("clean_modern/clean_modern.txt");
    let text = fs::read_to_string(&clean)
        .unwrap()
        .replace("#TITLE:Paper Lanterns", "#TITLE:Paper Lanterns (Remix)");
    fs::write(&clean, text).unwrap();
    // Detail of a file changed on disk but not rescanned yet is reported as stale.
    let r = get(&t.app, &format!("/api/v1/songs/{old_id}")).await;
    assert_eq!(r.status, StatusCode::CONFLICT);
    assert_eq!(r.json()["error"]["code"], "stale");

    fs::remove_dir_all(t.root.join("v2_draft")).unwrap();
    let duet_dir = t.root.join("duet");
    fs::write(duet_dir.join("BACKGROUND.png"), b"png").unwrap();
    let duet_txt = fs::read_to_string(duet_dir.join("duet.txt")).unwrap();
    assert!(!duet_txt.contains("#BACKGROUND"));
    let new_dir = t.root.join("New Artist - New Song");
    fs::create_dir_all(&new_dir).unwrap();
    fs::write(
        new_dir.join("song.txt"),
        "#TITLE:Brand New\n#ARTIST:New Artist\n#MP3:song.mp3\n#BACKGROUND:bg.png\n#BPM:120\n: 0 4 0 la\nE\n",
    )
    .unwrap();
    fs::write(new_dir.join("song.mp3"), b"mp3").unwrap();

    let r = t.lib.scan_blocking().unwrap().unwrap();
    assert_eq!(r.parsed, 2, "modified + new: {r:?}");
    assert_eq!(r.removed, 1, "{r:?}");
    assert_eq!(r.unchanged, 12, "{r:?}");

    let new_id = id_of(&t.app, "remix").await;
    assert_ne!(new_id, old_id, "the id follows content");
    assert_eq!(
        get(&t.app, &format!("/api/v1/songs/{old_id}")).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get(&t.app, &format!("/api/v1/songs/{draft_id}"))
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(get_json(&t.app, "/api/v1/songs?q=draft").await["total"], 0);
    let added = get_json(&t.app, "/api/v1/songs?sort=added&order=desc&limit=1").await;
    assert_eq!(
        titles(&added),
        ["Brand New"],
        "added_at is kept for modified files, new ones sort last"
    );

    // Media appearing later is picked up although the .txt did not change.
    let brand = get_json(
        &t.app,
        &format!("/api/v1/songs/{}", id_of(&t.app, "brand").await),
    )
    .await;
    assert_eq!(brand["media"]["background"]["available"], false);
    fs::write(new_dir.join("BG.PNG"), b"png").unwrap();
    let r = t.lib.scan_blocking().unwrap().unwrap();
    assert_eq!(r.parsed, 0);
    let brand = get_json(
        &t.app,
        &format!("/api/v1/songs/{}", id_of(&t.app, "brand").await),
    )
    .await;
    assert_eq!(brand["media"]["background"]["available"], true);
    assert_eq!(brand["problems"]["missing_media"], 0);
    assert_eq!(brand["audio_codec"], "unknown");
    assert_eq!(
        brand["playable"], true,
        "unknown formats are left to the player"
    );

    // An .mp3 that is really MPEG Layer II is flagged as needing conversion and is
    // not playable; once replaced by real MP3 frames it becomes playable again,
    // although the .txt did not change.
    let mpeg = |header: [u8; 4], len: usize| -> Vec<u8> {
        let mut out = Vec::new();
        for _ in 0..3 {
            out.extend_from_slice(&header);
            out.resize(out.len() + len - 4, 0);
        }
        out
    };
    fs::write(
        new_dir.join("song.mp3"),
        mpeg([0xFF, 0xFD, 0xB0, 0x00], 731),
    )
    .unwrap();
    t.lib.scan_blocking().unwrap().unwrap();
    let brand_id = id_of(&t.app, "brand").await;
    let brand = get_json(&t.app, &format!("/api/v1/songs/{brand_id}")).await;
    assert_eq!(
        (
            &brand["audio_codec"],
            &brand["needs_conversion"],
            &brand["playable"]
        ),
        (&json!("mp2"), &json!(true), &json!(false))
    );
    assert_eq!(brand["media"]["audio"]["codec"], "mp2");
    let conv = get_json(&t.app, "/api/v1/problems?filter=needs_conversion").await;
    assert_eq!(conv["total"], 1);
    assert_eq!(
        get_json(&t.app, "/api/v1/stats").await["needs_conversion"],
        1
    );
    fs::write(
        new_dir.join("song.mp3"),
        mpeg([0xFF, 0xFB, 0x90, 0x00], 417),
    )
    .unwrap();
    t.lib.scan_blocking().unwrap().unwrap();
    let brand = get_json(&t.app, &format!("/api/v1/songs/{brand_id}")).await;
    assert_eq!(
        (
            &brand["audio_codec"],
            &brand["needs_conversion"],
            &brand["playable"]
        ),
        (&json!("mp3"), &json!(false), &json!(true))
    );

    // Removing the primary of a duplicated song promotes the copy.
    let duet_id = id_of(&t.app, "two%20voices").await;
    fs::remove_dir_all(&duet_dir).unwrap();
    t.lib.scan_blocking().unwrap().unwrap();
    let duet = get_json(&t.app, &format!("/api/v1/songs/{duet_id}")).await;
    assert_eq!(duet["path"], "Dupes/duet_copy.txt");
    assert_eq!(duet["duplicates"], serde_json::json!([]));
}

#[tokio::test]
async fn reopen_uses_stored_roots_and_unavailable_root_keeps_songs() {
    let t = build();
    let db = t.lib.db_path().to_path_buf();
    let reopened = Library::open(&db, &[]).unwrap();
    assert_eq!(reopened.roots(), std::slice::from_ref(&t.root));
    let r = reopened.scan_blocking().unwrap().unwrap();
    assert_eq!(r.parsed, 0);
    assert_eq!(r.unchanged, 14);

    // An unmounted / missing library root must not wipe the index.
    let moved = t.root.with_file_name("Songs-moved");
    fs::rename(&t.root, &moved).unwrap();
    let r = reopened.scan_blocking().unwrap().unwrap();
    assert_eq!(r.unavailable_libraries, ["Songs"]);
    assert_eq!(r.removed, 0);
    let app = Router::new().nest("/api/v1", api::router(reopened));
    let s = get_json(&app, "/api/v1/stats").await;
    assert_eq!(s["songs"], 13);
    assert_eq!(s["libraries"][0]["available"], false);
}

/// Tags: Duet on every duet, version tags from title markers and
/// `#RENDITION`, language and length only to tell same-song charts apart,
/// `#EDITION` never; display titles without the markers; the duet filter.
/// `cover_version` follows the cover file, also when only the cover changed.
#[tokio::test]
async fn song_tags_and_cover_versions() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("Songs");
    let write = |dir: &str, title: &str, artist: &str, extra: &str, body: &str| {
        let d = root.join(dir);
        fs::create_dir_all(&d).unwrap();
        fs::write(
            d.join("song.txt"),
            format!("#TITLE:{title}\n#ARTIST:{artist}\n#MP3:song.mp3\n#COVER:cover.jpg\n#BPM:300\n#GAP:0\n{extra}{body}E\n"),
        )
        .unwrap();
        fs::write(d.join("song.mp3"), b"mp3").unwrap();
    };
    let song =
        |dir: &str, extra: &str, body: &str| write(dir, "Same Name", "The Twins", extra, body);
    // 300 BPM: one beat is 50 ms. Solo: notes end at 3:12 (beat 3840).
    song("solo", "", ": 0 4 0 la\n: 3836 4 0 la\n");
    write(
        "duet",
        "Same Name [DUET]",
        "Twins",
        "#P1:A\n#P2:B\n",
        "P1\n: 0 4 0 la\nP2\n: 8 4 0 lo\n",
    );
    write("live", "Same Name (Live)", "The Twins", "", ": 0 4 0 li\n");
    write(
        "other",
        "Only One",
        "The Twins",
        "#EDITION:Noisy Disc Vol. 3\n",
        ": 0 4 0 x\n",
    );
    write(
        "glow1",
        "Glow (feat. Kip Vale)",
        "Mona",
        "#TAGS:Christmas, Winter\n",
        ": 0 4 0 g\n",
    );
    write(
        "glow2",
        "Glow [ft. Ash]",
        "Mona",
        "#TAGS:christmas\n",
        ": 0 4 0 h\n",
    );
    write(
        "film",
        "Ice Song",
        "Mona",
        "#ULTRAGECKO-FROM:Ice Palace\n",
        ": 0 4 0 i\n",
    );
    write(
        "cast",
        "Palace Theme",
        "The Ice Palace",
        "#ULTRAGECKO-FROM:Ice Palace\n",
        ": 0 4 0 j\n",
    );
    write(
        "lone duet",
        "Alone Together",
        "Kip Vale",
        "#P1:A\n#P2:B\n",
        "P1\n: 0 4 0 a\nP2\n: 8 4 0 b\n",
    );
    write(
        "es",
        "Cancion de Prueba",
        "Kip Vale",
        "#LANGUAGE:Spanish\n",
        ": 0 4 0 uno\n",
    );
    write(
        "en",
        "Canción de prueba",
        "Kip Vale",
        "#LANGUAGE:English\n",
        ": 0 4 0 one\n",
    );
    write(
        "rend",
        "Harbour Lights",
        "Kip Vale",
        "#RENDITION:live (Harbour 2024)\n",
        ": 0 4 0 h\n",
    );
    write("copy1", "Twin Copy", "Kip Vale", "", ": 0 4 0 c\n");
    write(
        "copy2",
        "Twin Copy",
        "Kip Vale",
        "",
        ": 0 4 0 d\n: 1196 4 0 d\n",
    );
    fs::write(root.join("solo/cover.jpg"), b"\xFF\xD8jpeg").unwrap();
    let lib = Library::open(
        &tmp.path().join("data/library.sqlite"),
        std::slice::from_ref(&root),
    )
    .unwrap();
    lib.scan_blocking().unwrap().unwrap();
    let app = Router::new().nest("/api/v1", api::router(Arc::clone(&lib)));

    let page = get_json(&app, "/api/v1/songs?sort=title").await;
    let shown = |page: &Value| -> Vec<(String, String)> {
        let mut v: Vec<(String, String)> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                let tags: Vec<String> = s["tags"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|t| {
                        format!(
                            "{}:{}",
                            t["kind"].as_str().unwrap(),
                            t["text"].as_str().unwrap()
                        )
                    })
                    .collect();
                (
                    s["display_title"].as_str().unwrap().to_string(),
                    tags.join(" "),
                )
            })
            .collect();
        v.sort();
        v
    };
    let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
    assert_eq!(
        shown(&page),
        [
            pair("Alone Together", "duet:Duet"),
            pair("Cancion de Prueba", "language:Spanish"),
            pair("Canción de prueba", "language:English"),
            pair("Glow", ""),
            pair("Glow", ""),
            pair("Harbour Lights", "version:Live (Harbour 2024)"),
            pair("Ice Song", "from:Known from Ice Palace"),
            pair("Only One", ""),
            pair("Palace Theme", ""),
            pair("Same Name", ""),
            pair("Same Name", "duet:Duet"),
            pair("Same Name", "version:Live"),
            pair("Twin Copy", "length:0:00"),
            pair("Twin Copy", "length:1:00"),
        ]
    );
    // The original title is kept and searchable; tags are searchable too.
    let duet_id = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["duet"] == true && s["display_title"] == "Same Name")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let total = |q: &str| {
        let app = app.clone();
        let q = q.to_string();
        async move { get_json(&app, &format!("/api/v1/songs?{q}")).await["total"].clone() }
    };
    assert_eq!(total("q=same").await, 3);
    assert_eq!(total("q=duet").await, 2);
    assert_eq!(total("q=live").await, 2);
    assert_eq!(total("q=noisy").await, 1, "#EDITION stays searchable");
    // Featured artists: on the artist line, still searchable, ignored when grouping.
    let glow = get_json(&app, "/api/v1/songs?q=glow&sort=title").await;
    let mut lines: Vec<String> = glow["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            format!(
                "{} – {}",
                s["display_artist"].as_str().unwrap(),
                s["display_title"].as_str().unwrap()
            )
        })
        .collect();
    lines.sort();
    assert_eq!(
        lines,
        ["Mona feat. Ash – Glow", "Mona feat. Kip Vale – Glow"]
    );
    assert_eq!(total("q=kip%20vale%20glow").await, 1);
    // Known from: searchable; not on the chart whose artist is that name.
    assert_eq!(total("q=palace").await, 2);
    // #TAGS: keywords on the song, a filter, a list with counts.
    assert_eq!(total("keyword=CHRISTMAS").await, 2);
    assert_eq!(total("keyword=winter").await, 1);
    assert_eq!(total("keyword=christmas&q=kip").await, 1);
    assert_eq!(total("q=winter").await, 1);
    assert_eq!(
        get_json(&app, "/api/v1/keywords").await["items"],
        json!([{"value": "Christmas", "count": 2}, {"value": "Winter", "count": 1}])
    );
    assert_eq!(
        glow["items"][0]["keywords"].as_array().unwrap().len()
            + glow["items"][1]["keywords"].as_array().unwrap().len(),
        3
    );
    let detail = get_json(&app, &format!("/api/v1/songs/{duet_id}")).await;
    assert_eq!(detail["title"], "Same Name [DUET]");
    assert_eq!(detail["display_title"], "Same Name");
    assert_eq!(detail["tags"], json!([{"kind": "duet", "text": "Duet"}]));
    // The duet filter.
    assert_eq!(total("duet=true").await, 2);
    assert_eq!(total("duet=false").await, 12);
    assert_eq!(total("duet=true&q=same").await, 1);
    assert_eq!(total("duet=false&q=same&sort=title").await, 2);
    let plan: Vec<String> = lib
        .with_conn(|c| {
            let mut stmt = c.prepare(
                "EXPLAIN QUERY PLAN SELECT s.rowid FROM songs s WHERE s.is_primary = 1 AND s.is_duet = 1
                 ORDER BY s.artist_key ASC, s.title_key ASC, s.rowid LIMIT 50",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(3))?;
            Ok::<_, anyhow::Error>(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap();
    assert!(
        plan.iter()
            .any(|p| p.starts_with("SEARCH") && p.contains("INDEX songs_duet")),
        "{plan:?}"
    );
    let plan: Vec<String> = lib
        .with_conn(|c| {
            let mut stmt = c.prepare(
                "EXPLAIN QUERY PLAN SELECT o.rowid FROM songs s
                 JOIN songs o ON o.is_primary = 1 AND o.group_key = s.group_key WHERE s.rowid = 1",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(3))?;
            Ok::<_, anyhow::Error>(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap();
    assert!(plan.iter().any(|p| p.contains("songs_group")), "{plan:?}");

    // Cover versions: none without a cover file; a replaced cover gets a new one
    // although its .txt is unchanged.
    let solo = |page: &Value| {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["duet"] == false && s["title"] == "Same Name" && s["tags"] == json!([]))
            .unwrap()
            .clone()
    };
    let v1 = solo(&page)["cover_version"].as_str().unwrap().to_string();
    assert_eq!(v1.len(), 8);
    let duet = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["duet"] == true && s["display_title"] == "Same Name")
        .unwrap()
        .clone();
    assert_eq!(duet["has_cover"], false);
    assert_eq!(duet["cover_version"], Value::Null);
    let r = lib.scan_blocking().unwrap().unwrap();
    assert_eq!(r.parsed, 0);
    let page = get_json(&app, "/api/v1/songs?sort=title").await;
    assert_eq!(
        solo(&page)["cover_version"],
        v1.as_str(),
        "unchanged cover, same version"
    );
    fs::write(root.join("solo/cover.jpg"), b"\xFF\xD8jpeg, a new one").unwrap();
    let r = lib.scan_blocking().unwrap().unwrap();
    assert_eq!(r.parsed, 0);
    let page = get_json(&app, "/api/v1/songs?sort=title").await;
    let v2 = solo(&page)["cover_version"].as_str().unwrap().to_string();
    assert_ne!(v2, v1, "a replaced cover gets a new version");
    // The version is only for the URL: the server ignores it.
    let solo_id = solo(&page)["id"].as_str().unwrap().to_string();
    let thumb = get(&app, &format!("/api/v1/songs/{solo_id}/cover?w=240&v={v2}")).await;
    assert_eq!(thumb.status, StatusCode::OK);
    assert_eq!(
        thumb.header(header::CACHE_CONTROL),
        "private, max-age=86400"
    );
    // A cover appearing later gets one as well.
    fs::write(root.join("duet/cover.jpg"), b"\xFF\xD8jpeg").unwrap();
    lib.scan_blocking().unwrap().unwrap();
    let page = get_json(&app, "/api/v1/songs?sort=title").await;
    let duet = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["duet"] == true && s["display_title"] == "Same Name")
        .unwrap()
        .clone();
    assert_eq!(duet["has_cover"], true);
    assert!(duet["cover_version"].is_string(), "{duet}");
}

/// A duet, another version and another language are songs of their own.
#[tokio::test]
async fn same_song_tells_versions_apart() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("Songs");
    let solo = ": 0 4 0 a\n: 8 4 0 b\nE\n";
    let duet = "P1\n: 0 4 0 a\nP2\n: 8 4 0 b\nE\n";
    for (name, title, more, notes) in [
        ("pompeii", "Pompeii", "", solo),
        ("pompeii duet", "Pompeii", "", duet),
        ("pompeii live", "Pompeii (Live)", "", solo),
        (
            "pompeii rendition",
            "Pompeii",
            "#RENDITION:Acoustic\n",
            solo,
        ),
        ("help en", "Help", "#LANGUAGE:English\n", solo),
        ("help de", "Help", "#LANGUAGE:German\n", solo),
        ("twice a", "Twice", "#LANGUAGE:English\n", solo),
        ("twice b", "Twice", "#YEAR:1999\n", solo),
        ("live a", "Stage (Live)", "", solo),
        ("live b", "Stage", "#RENDITION:Live\n", solo),
    ] {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.mp3"), b"ID3").unwrap();
        let head = format!("#TITLE:{title}\n#ARTIST:Band\n{more}#MP3:a.mp3\n#BPM:100\n");
        fs::write(dir.join("song.txt"), head + notes).unwrap();
    }
    let lib = Library::open(&tmp.path().join("library.sqlite"), &[root]).unwrap();
    lib.scan_blocking().unwrap().unwrap();
    let app = Router::new().nest("/api/v1", api::router(lib));
    let same = get_json(&app, "/api/v1/problems?filter=same_song").await;
    let mut paths: Vec<&str> = same["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["path"].as_str().unwrap())
        .collect();
    paths.sort_unstable();
    assert_eq!(
        paths,
        ["live a", "live b", "twice a", "twice b"].map(|d| format!("{d}/song.txt"))
    );
}

/// Old notations the game understands are no fault.
#[tokio::test]
async fn warnings_leave_out_old_notations() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("Songs");
    for (name, notes) in [
        ("old", ": 0 4 0 a\n- 5 6\n: 8 4 0 b\nE\n"),
        ("zero", ": 0 4 0 a\n- 5 6\n: 8 0 0 b\nE\n"),
    ] {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        let head = format!("#TITLE:{name}\n#ARTIST:Band\n#MP3:a.mp3\n#BPM:100\n");
        fs::write(dir.join("song.txt"), head + notes).unwrap();
    }
    let lib = Library::open(&tmp.path().join("library.sqlite"), &[root]).unwrap();
    lib.scan_blocking().unwrap().unwrap();
    let app = Router::new().nest("/api/v1", api::router(lib));
    let old = get_json(&app, "/api/v1/problems?kind=deprecated").await;
    assert_eq!(old["total"], 2);
    let faults = get_json(&app, "/api/v1/problems?filter=warnings").await;
    assert_eq!(faults["total"], 1);
    assert_eq!(faults["items"][0]["path"], "zero/song.txt");
}
