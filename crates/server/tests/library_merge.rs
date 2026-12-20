//! `library plan` / `library apply` end to end on synthetic libraries.
//! Needs `ffprobe` (and `ffmpeg` for the conversion fixtures) on PATH, like
//! the real command.

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use ultragecko_core::song;
use ultragecko_server::{
    api::types::SongListQuery,
    consolidate::{
        self, ApplyOptions, PlanOptions, PlanRequest, Policy, Rules, SourceSpec,
        model::{Action, Plan, Relation, SkipReason},
        probe::hash_file,
    },
    library::{Library, QueryError, query},
};

fn have(tool: &str) -> bool {
    Command::new(tool)
        .arg("-version")
        .output()
        .is_ok_and(|o| o.status.success())
}

/// A mono 8 kHz 16-bit WAV of `secs` seconds; `seed` changes the samples.
fn wav(secs: f64, seed: u8) -> Vec<u8> {
    let n = (secs * 8000.0) as u32;
    let mut b = Vec::new();
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + n * 2).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&8000u32.to_le_bytes());
    b.extend_from_slice(&16000u32.to_le_bytes());
    b.extend_from_slice(&2u16.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&(n * 2).to_le_bytes());
    for i in 0..n {
        let v = ((i as f64 * (0.05 + f64::from(seed) * 0.01)).sin() * 8000.0) as i16;
        b.extend_from_slice(&v.to_le_bytes());
    }
    b
}

/// A valid 1x1 PNG; `extra` trailing bytes make different files.
fn png(extra: &[u8]) -> Vec<u8> {
    let mut b = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    b.extend_from_slice(extra);
    b
}

/// A chart of `notes` notes; `shift` changes the chart text.
fn chart(
    artist: &str,
    title: &str,
    audio: &str,
    extra_headers: &str,
    notes: usize,
    shift: i64,
) -> String {
    let mut t = format!(
        "#TITLE:{title}\r\n#ARTIST:{artist}\r\n{extra_headers}#MP3:{audio}\r\n#BPM:300\r\n#GAP:100\r\n"
    );
    for i in 0..notes {
        let b = i as i64 * 4 + shift;
        t.push_str(&format!(": {b} 3 {} la \r\n", i % 5));
        if i % 4 == 3 {
            t.push_str(&format!("- {}\r\n", b + 3));
        }
    }
    t.push_str("E\r\n");
    t
}

fn write(path: &Path, bytes: impl AsRef<[u8]>) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    juno: PathBuf,
    rosa: PathBuf,
    felix: PathBuf,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    let juno = root.join("songs");
    // Rosa's songs are a hidden folder inside Juno's library (a layout seen in the wild).
    let rosa = juno.join(".songs_rosa");
    let felix = root.join("Ultrastar");

    // 1. Identical in Juno and Rosa (and junk around it).
    let song_a = chart(
        "Band",
        "Song",
        "Band - Song.wav",
        "#LANGUAGE:Englisch\r\n",
        12,
        0,
    );
    for dir in [juno.join("Band - Song"), rosa.join("Band - Song")] {
        write(&dir.join("Band - Song.txt"), &song_a);
        write(&dir.join("Band - Song.wav"), wav(3.0, 1));
        write(&dir.join("Thumbs.db"), b"junk");
    }
    write(&juno.join("Band - Song/.DS_Store"), b"junk");
    write(&juno.join("Band - Song/._Band - Song.txt"), b"appledouble");
    write(&juno.join("Band - Song/Band - Song.sco"), b"scores");
    write(&juno.join("Band - Song/Band - Song.txt_bak"), &song_a);

    // 2. Same recording, different charts: Juno's has an overlap warning
    // and a cover; Felix's is clean, has no cover, uses the same audio bytes.
    let mut song_b_juno = chart(
        "Other",
        "Track",
        "track.wav",
        "#COVER:cover.png\r\n#GENRE:POP\r\n",
        12,
        0,
    );
    song_b_juno = song_b_juno.replacen(": 0 3 0", ": 0 6 0", 1); // overlaps the next note
    write(&juno.join("Other - Track/track.txt"), &song_b_juno);
    write(&juno.join("Other - Track/track.wav"), wav(4.0, 2));
    write(&juno.join("Other - Track/cover.png"), png(b""));
    let song_b_felix = chart(
        "OTHER",
        "Track [VIDEO]",
        "Other - Track.wav",
        "#GENRE:Pop\r\n",
        12,
        2,
    );
    write(
        &felix.join("Other - Track/Other - Track.txt"),
        &song_b_felix,
    );
    write(&felix.join("Other - Track/Other - Track.wav"), wav(4.0, 2));
    write(
        &felix.join("Other - Track/._Other - Track.wav"),
        b"appledouble",
    );

    // 3. Same name, different recordings (3 s vs 6 s): both kept.
    write(
        &juno.join("Same - Name/Same - Name.txt"),
        chart("Same", "Name", "a.wav", "", 10, 0),
    );
    write(&juno.join("Same - Name/a.wav"), wav(3.0, 3));
    write(
        &felix.join("Same - Name/Same - Name.txt"),
        chart("Same", "Name", "a.wav", "", 10, 1),
    );
    write(&felix.join("Same - Name/a.wav"), wav(6.0, 4));

    // 4. Mojibake, missing video, case-only audio reference, invalid #VERSION.
    write(
        &felix.join("Moji/moji.txt"),
        chart(
            "BeyoncÃ©",
            "FÃ¼r Elise",
            "MOJI.WAV",
            "#VERSION:1,00 (by Cuba)\r\n#VIDEO:gone.mp4\r\n",
            10,
            0,
        )
        .replace(": 4 3 1 la ", ": 4 3 1 GrÃ¼ÃŸe "),
    );
    write(&felix.join("Moji/moji.wav"), wav(3.0, 5));
    // A folder without chart and a readme.
    write(&felix.join("Loose/loose.wav"), wav(1.0, 6));
    write(&felix.join("readme.txt"), "Thanks for downloading!");

    // 5. Media the game cannot play (only with ffmpeg): MPEG Layer II in
    // `.mp3` and an MPEG-4 part 2 AVI video.
    if have("ffmpeg") {
        let d = felix.join("Legacy - Media");
        fs::create_dir_all(&d).unwrap();
        let ok1 = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=3",
                "-c:a",
                "mp2",
                "-f",
                "mp2",
            ])
            .arg(d.join("Legacy - Media.mp3"))
            .status()
            .unwrap()
            .success();
        let ok2 = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=160x120:rate=10:duration=3",
                "-c:v",
                "mpeg4",
            ])
            .arg(d.join("Legacy - Media.avi"))
            .status()
            .unwrap()
            .success();
        assert!(ok1 && ok2);
        write(
            &d.join("Legacy - Media.txt"),
            chart(
                "Legacy",
                "Media",
                "Legacy - Media.mp3",
                "#VIDEO:Legacy - Media.avi\r\n",
                8,
                0,
            ),
        );
    }
    Fixture {
        _tmp: tmp,
        root,
        juno,
        rosa,
        felix,
    }
}

fn sources(f: &Fixture) -> Vec<SourceSpec> {
    vec![
        SourceSpec {
            root: f.juno.clone(),
            origin: "Juno".into(),
        },
        SourceSpec {
            root: f.rosa.clone(),
            origin: "Rosa".into(),
        },
        SourceSpec {
            root: f.felix.clone(),
            origin: "Felix".into(),
        },
    ]
}

fn hash_tree(root: &Path) -> BTreeMap<PathBuf, (String, i64)> {
    walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .map(|e| {
            let m = e.metadata().unwrap();
            let mtime = m
                .modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos() as i64;
            (
                e.path().to_path_buf(),
                (hash_file(e.path()).unwrap(), mtime),
            )
        })
        .collect()
}

fn run_plan(f: &Fixture, policy: Policy, rules: Rules, name: &str) -> Plan {
    let req = PlanRequest {
        sources: sources(f),
        dest: f.root.join(format!("{name}-dest")),
        plan_dir: f.root.join(format!("{name}-plan")),
        options: PlanOptions {
            policy,
            combine: true,
            rules,
        },
        benchmark: false,
    };
    consolidate::plan_and_write(&req, &|_| {}).unwrap()
}

fn song_by_title<'a>(p: &'a Plan, title: &str) -> Vec<&'a consolidate::model::PlannedSong> {
    p.songs.iter().filter(|s| s.title == title).collect()
}

#[test]
fn plan_groups_fixes_and_names() {
    if !have("ffprobe") {
        eprintln!("ffprobe missing; skipped");
        return;
    }
    let f = fixture();
    let before = hash_tree(&f.root);
    let p = run_plan(&f, Policy::Quality, Rules::default(), "q");
    assert_eq!(
        hash_tree(&f.root).len(),
        before.len() + count_plan_files(&f.root.join("q-plan"))
    );
    assert!(
        !f.root.join("q-dest").exists(),
        "plan must not write to DEST"
    );

    // Identical copies: one song, origins Juno + Rosa.
    let a = song_by_title(&p, "Song");
    assert_eq!(a.len(), 1);
    assert_eq!(a[0].origins, vec!["Juno", "Rosa"]);
    let ga = p.groups.iter().find(|g| g.name == "Band - Song").unwrap();
    assert_eq!(ga.class, Relation::Identical);

    // Different charts of the same recording: Felix's clean chart wins on
    // warnings, Juno's cover is borrowed, both origins recorded.
    let b = song_by_title(&p, "Track [VIDEO]");
    assert_eq!(
        b.len(),
        1,
        "{:?}",
        p.songs.iter().map(|s| &s.title).collect::<Vec<_>>()
    );
    assert_eq!(b[0].origins, vec!["Juno", "Felix"]);
    let gb = p
        .groups
        .iter()
        .find(|g| g.winner == b[0].candidate)
        .unwrap();
    assert_eq!(gb.class, Relation::DifferentChart);
    assert!(
        gb.losers[0].reason.contains("warnings"),
        "{}",
        gb.losers[0].reason
    );
    assert!(
        gb.borrowed.iter().any(|x| x.starts_with("cover")),
        "{:?}",
        gb.borrowed
    );

    // Same name, different recordings: both kept, the second one renamed.
    let same = song_by_title(&p, "Name");
    assert_eq!(same.len(), 2);
    let dirs: Vec<&str> = same.iter().map(|s| s.dir.as_str()).collect();
    assert!(
        dirs.contains(&"Same - Name") && dirs.contains(&"Same - Name [Felix]"),
        "{dirs:?}"
    );
    assert!(
        p.versions
            .iter()
            .any(|v| v.why.contains("audio lengths differ"))
    );

    // Mojibake repaired in names, headers and lyrics; version moved; video dropped.
    let m = song_by_title(&p, "Für Elise");
    assert_eq!(m.len(), 1);
    assert_eq!(m[0].dir, "Beyoncé - Für Elise");
    let rules: Vec<&str> = m[0].fixes.iter().map(|x| x.rule.as_str()).collect();
    for r in [
        "mojibake",
        "invalid_version",
        "drop_missing_media",
        "naming",
        "origin_header",
        "eol",
    ] {
        assert!(rules.contains(&r), "{r} missing in {rules:?}");
    }
    let chart_bytes = fs::read(chart_of(&p, &f.root.join("q-plan"), &m[0].txt)).unwrap();
    let text = String::from_utf8(chart_bytes).unwrap();
    assert!(
        text.contains("#TITLE:Für Elise\n#ARTIST:Beyoncé\n"),
        "{text}"
    );
    assert!(text.contains(" Grüße "));
    assert!(text.contains("#MP3:Beyoncé - Für Elise.wav"));
    assert!(!text.contains("VIDEO") && !text.contains('\r'));
    assert!(text.contains("#COMMENT:#VERSION: 1,00 (by Cuba)"));
    // Language and genre case.
    let a_text =
        String::from_utf8(fs::read(chart_of(&p, &f.root.join("q-plan"), &a[0].txt)).unwrap())
            .unwrap();
    assert!(a_text.contains("#LANGUAGE:English\n"));
    let b_text =
        String::from_utf8(fs::read(chart_of(&p, &f.root.join("q-plan"), &b[0].txt)).unwrap())
            .unwrap();
    assert!(
        b_text.contains("#GENRE:Pop\n") && b_text.contains("#COVER:OTHER - Track [VIDEO] [CO].png"),
        "{b_text}"
    );

    // Junk, highscores, backups and readmes are listed, not copied.
    let reasons: Vec<SkipReason> = p.skipped.iter().map(|s| s.reason).collect();
    for r in [
        SkipReason::MacosMetadata,
        SkipReason::WindowsMetadata,
        SkipReason::Highscore,
        SkipReason::EditorBackup,
        SkipReason::NotASong,
        SkipReason::NoChart,
        SkipReason::DuplicateLoser,
    ] {
        assert!(reasons.contains(&r), "{r:?} missing");
    }
    assert!(
        p.files
            .iter()
            .all(|x| !x.dest.contains("._") && !x.dest.ends_with(".sco"))
    );

    // Conversions.
    if have("ffmpeg") {
        let conv: Vec<&str> = p
            .files
            .iter()
            .filter(|x| matches!(x.action, Action::Convert { .. }))
            .map(|x| x.dest.as_str())
            .collect();
        assert!(
            conv.contains(&"Legacy - Media/Legacy - Media.mp3"),
            "{conv:?}"
        );
        assert!(
            conv.contains(&"Legacy - Media/Legacy - Media.mp4"),
            "{conv:?}"
        );
    }
    assert!(f.root.join("q-plan/report.md").is_file());
}

fn count_plan_files(dir: &Path) -> usize {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .count()
}

fn chart_of(p: &Plan, plan_dir: &Path, txt: &str) -> PathBuf {
    let pf = p.files.iter().find(|f| f.dest == txt).unwrap();
    match &pf.action {
        Action::Chart { chart } => plan_dir.join(chart),
        _ => panic!("not a chart"),
    }
}

#[test]
fn policies_differ() {
    if !have("ffprobe") {
        return;
    }
    let f = fixture();
    let q = run_plan(&f, Policy::Quality, Rules::default(), "q");
    let s = run_plan(&f, Policy::SourceOrder, Rules::default(), "s");
    let k = run_plan(&f, Policy::KeepAll, Rules::default(), "k");
    let origin_of = |p: &Plan, artist_key: &str| -> String {
        let s = p
            .songs
            .iter()
            .find(|s| s.artist.eq_ignore_ascii_case(artist_key) && s.title.starts_with("Track"))
            .unwrap();
        p.candidates[s.candidate].origin.clone()
    };
    assert_eq!(origin_of(&q, "other"), "Felix");
    assert_eq!(origin_of(&s, "other"), "Juno");
    // keep-all: only the identical copy is merged.
    assert_eq!(k.songs.len(), q.songs.len() + 1);
    assert!(k.groups.iter().all(|g| g.class == Relation::Identical));
}

#[test]
fn apply_copies_verifies_resumes_and_leaves_sources_alone() {
    if !have("ffprobe") {
        return;
    }
    let f = fixture();
    let before = hash_tree(&f.juno);
    let before_felix = hash_tree(&f.felix);
    let p = run_plan(&f, Policy::Quality, Rules::default(), "a");
    let plan_dir = f.root.join("a-plan");
    let opts = ApplyOptions {
        plan_dir: plan_dir.clone(),
        duplicates: true,
        duplicates_dir: None,
        keep_originals: true,
        originals_dir: None,
        jobs: 2,
        verify_hash: true,
    };
    let r = consolidate::apply(&opts, &|_| {}).unwrap();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert!(r.verify_failures.is_empty(), "{:?}", r.verify_failures);
    assert_eq!(r.copied + r.converted, p.files.len());
    assert!(r.unexpected_files.is_empty(), "{:?}", r.unexpected_files);
    assert_eq!(r.songs_playable, p.songs.len(), "{:?}", r.songs_unplayable);
    let dest = &p.dest;
    assert!(dest.join("Band - Song/Band - Song.txt").is_file());
    assert!(!dest.join("Band - Song/Thumbs.db").exists());
    if have("ffmpeg") {
        assert_eq!(r.converted, 2);
        let v = consolidate::probe::ffprobe(&dest.join("Legacy - Media/Legacy - Media.mp4"));
        assert_eq!(v.video_codec.as_deref(), Some("h264"));
        let a = consolidate::probe::ffprobe(&dest.join("Legacy - Media/Legacy - Media.mp3"));
        assert_eq!(a.audio_codec.as_deref(), Some("mp3"));
        assert!(
            plan_dir
                .join("_originals/Legacy - Media/Legacy - Media.avi")
                .is_file()
        );
    }
    assert!(r.duplicates_copied > 0);
    assert!(plan_dir.join("apply/apply-log.md").is_file());

    // Idempotent.
    let r2 = consolidate::apply(&opts, &|_| {}).unwrap();
    assert_eq!((r2.copied, r2.converted), (0, 0));
    assert_eq!(r2.already_done, p.files.len());

    // Resume after an interruption: a missing file and a leftover partial file.
    fs::remove_file(dest.join("Band - Song/Band - Song.wav")).unwrap();
    fs::write(dest.join("Band - Song/.Band - Song.partial.wav"), b"half").unwrap();
    let r3 = consolidate::apply(&opts, &|_| {}).unwrap();
    assert_eq!(r3.copied, 1);
    assert!(r3.verify_failures.is_empty());
    // The leftover partial file was overwritten by the resumed copy and renamed.
    assert!(r3.unexpected_files.is_empty(), "{:?}", r3.unexpected_files);
    assert!(!dest.join("Band - Song/.Band - Song.partial.wav").exists());

    // A destination with other content is refused.
    let other = f.root.join("other-dest");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("x"), b"x").unwrap();
    let mut plan_json: serde_json::Value =
        serde_json::from_slice(&fs::read(plan_dir.join("plan.json")).unwrap()).unwrap();
    plan_json["dest"] = serde_json::json!(other);
    let plan2 = f.root.join("a-plan2");
    fs::create_dir_all(&plan2).unwrap();
    fs::write(
        plan2.join("plan.json"),
        serde_json::to_vec(&plan_json).unwrap(),
    )
    .unwrap();
    let err = consolidate::apply(
        &ApplyOptions {
            plan_dir: plan2,
            ..opts
        },
        &|_| {},
    )
    .unwrap_err();
    assert!(err.to_string().contains("not empty"), "{err}");

    // Sources untouched (content and mtime).
    assert_eq!(hash_tree(&f.juno), before);
    assert_eq!(hash_tree(&f.felix), before_felix);

    // The written charts parse, carry origins, and the index exposes them.
    for s in &p.songs {
        let parsed = song::parse(&fs::read(dest.join(&s.txt)).unwrap());
        assert!(parsed.is_playable(), "{}: {:?}", s.txt, parsed.diagnostics);
        assert!(
            parsed
                .song
                .headers
                .extra_value("ULTRAGECKO-ORIGIN")
                .is_some()
        );
    }
    let lib = Library::open(&f.root.join("index.sqlite"), std::slice::from_ref(dest)).unwrap();
    lib.scan_blocking().unwrap();
    let (rosa, all) = lib
        .with_conn(|c| {
            let rosa = query::list_songs(
                c,
                &SongListQuery {
                    origin: Some("rosa".into()),
                    ..Default::default()
                },
            )?;
            let all = query::list_songs(c, &SongListQuery::default())?;
            let stats = query::stats(c)?;
            assert!(stats.origins.iter().any(|v| v.value == "Felix"));
            Ok::<_, QueryError>((rosa, all))
        })
        .unwrap();
    assert_eq!(rosa.total, 1);
    assert_eq!(rosa.items[0].origins, vec!["Juno", "Rosa"]);
    assert_eq!(all.total as usize, p.songs.len());
}
