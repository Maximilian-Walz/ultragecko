//! Scale check: 5000 synthetic songs. Ignored by default; run with
//! `cargo test --release -p ultragecko-server --test library_scale -- --ignored --nocapture`.

use std::{
    fmt::Write as _,
    fs,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{Router, body::Body, http::Request};
use http_body_util::BodyExt;
use tower::ServiceExt;
use ultragecko_server::{api, library::Library};

const SONGS: usize = 5000;
const WORDS: [&str; 12] = [
    "love", "night", "Straße", "corazón", "fire", "dream", "Mädchen", "heart", "sky", "road",
    "Été", "gold",
];
const LANGS: [&str; 4] = ["English", "German", "Spanish", "French"];

/// A plausible song: ~20 headers and 400 note lines (~8 KB).
fn song_text(i: usize) -> String {
    let w = |k: usize| WORDS[(i * 7 + k * 3) % WORDS.len()];
    let mut s = format!(
        "#VERSION:1.0.0\n#TITLE:{} {} {i}\n#ARTIST:Artist {} {}\n#LANGUAGE:{}\n#GENRE:Pop\n#EDITION:SingStar {}\n\
         #YEAR:{}\n#CREATOR:someone\n#AUDIO:song.mp3\n#COVER:cover.jpg\n#BACKGROUND:bg.jpg\n#VIDEO:video.mp4\n\
         #BPM:300\n#GAP:{}\n",
        w(0),
        w(1),
        i % 700,
        w(2),
        LANGS[i % LANGS.len()],
        i % 30,
        1960 + i % 60,
        1000 + i,
    );
    if i.is_multiple_of(10) {
        s.push_str("#P1:Lead\n#P2:Backing\nP1\n");
    }
    let mut beat = 0;
    for n in 0..400 {
        let _ = writeln!(s, ": {beat} 3 {} {}", (n % 12) as i32 - 3, w(n));
        beat += 4;
        if n % 8 == 7 {
            let _ = writeln!(s, "- {beat}");
            beat += 2;
        }
    }
    if i.is_multiple_of(10) {
        s.push_str("P2\n: 0 4 0 ooh\n");
    }
    if !i.is_multiple_of(50) {
        s.push_str("E\n"); // 2% miss the end marker
    }
    s
}

async fn timed_get(app: &Router, uri: &str, runs: u32) -> Duration {
    let start = Instant::now();
    for _ in 0..runs {
        let resp = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(resp.status().is_success(), "{uri}: {}", resp.status());
        resp.into_body().collect().await.unwrap();
    }
    start.elapsed() / runs
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "scale check; run explicitly in release mode"]
async fn scale_5000_songs() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("lib");
    let t = Instant::now();
    for i in 0..SONGS {
        let dir = root
            .join(format!("Artist {}", i % 700))
            .join(format!("Song {i}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(format!("Song {i}.txt")), song_text(i)).unwrap();
        fs::write(dir.join("SONG.MP3"), b"").unwrap();
        fs::write(dir.join("cover.jpg"), b"").unwrap();
        if i % 3 == 0 {
            fs::write(dir.join("video.mp4"), b"").unwrap();
        }
    }
    println!("generated {SONGS} songs in {:.2?}", t.elapsed());

    let lib = Library::open(
        &tmp.path().join("library.sqlite"),
        std::slice::from_ref(&root),
    )
    .unwrap();
    let t = Instant::now();
    let full = lib.scan_blocking().unwrap().unwrap();
    let full_time = t.elapsed();
    assert_eq!(full.parsed as usize, SONGS);
    let t = Instant::now();
    let again = lib.scan_blocking().unwrap().unwrap();
    let rescan_time = t.elapsed();
    assert_eq!(again.parsed, 0);
    assert_eq!(again.unchanged as usize, SONGS);

    // Touch 1% of the songs.
    for i in (0..SONGS).step_by(100) {
        let p = root
            .join(format!("Artist {}", i % 700))
            .join(format!("Song {i}"))
            .join(format!("Song {i}.txt"));
        fs::write(&p, song_text(i) + "\n#COMMENT:edited\n").unwrap();
    }
    let t = Instant::now();
    let partial = lib.scan_blocking().unwrap().unwrap();
    let partial_time = t.elapsed();
    assert_eq!(partial.parsed as usize, SONGS / 100);

    println!(
        "full scan:        {full_time:.2?} (walk {} ms, parse {} ms, {} threads)",
        full.walk_ms,
        full.parse_ms,
        rayon::current_num_threads()
    );
    println!(
        "no-change rescan: {rescan_time:.2?} (walk {} ms)",
        again.walk_ms
    );
    println!("1% changed:       {partial_time:.2?}");
    let index_size = fs::metadata(lib.db_path()).unwrap().len()
        + fs::metadata(lib.db_path().with_extension("sqlite-wal")).map_or(0, |m| m.len());
    println!(
        "index size:       {:.1} MiB (incl. WAL)",
        index_size as f64 / 1048576.0
    );

    let app = Router::new().nest("/api/v1", api::router(Arc::clone(&lib)));
    let runs = 50;
    for uri in [
        "/api/v1/songs",
        "/api/v1/songs?q=love",
        "/api/v1/songs?q=strasse",
        "/api/v1/songs?q=stra%C3%9Fe%20artist%2012",
        "/api/v1/songs?q=corazon&language=spanish",
        "/api/v1/songs?q=a",
        "/api/v1/songs?sort=title&order=desc&offset=4000",
        "/api/v1/songs?sort=year&year_from=1990&duet=true",
        "/api/v1/songs?has_video=true&sort=added&limit=500",
        "/api/v1/problems",
        "/api/v1/stats",
    ] {
        let d = timed_get(&app, uri, runs).await;
        println!("GET {uri:<55} {:>8.2} ms", d.as_secs_f64() * 1000.0);
    }
    let resp = app
        .clone()
        .oneshot(
            Request::get("/api/v1/songs?q=gold&limit=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let page: serde_json::Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let id = page["items"][0]["id"].as_str().unwrap();
    let d = timed_get(&app, &format!("/api/v1/songs/{id}"), runs).await;
    println!(
        "GET /api/v1/songs/{{id}} (re-parse + chart JSON, 400 notes) {:>8.2} ms",
        d.as_secs_f64() * 1000.0
    );
}
