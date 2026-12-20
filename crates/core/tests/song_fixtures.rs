mod common;

use common::fixture;
use ultragecko_core::song::{
    self, DiagnosticKind, FormatVersion, NoteKind, ParsedSong, Severity, TextEncoding, TimeUnits,
};

fn parse(name: &str) -> ParsedSong {
    song::parse(&fixture(name))
}

fn kinds(p: &ParsedSong) -> Vec<DiagnosticKind> {
    p.diagnostics.iter().map(|d| d.kind).collect()
}

fn has(p: &ParsedSong, kind: DiagnosticKind, sev: Severity) -> bool {
    p.diagnostics
        .iter()
        .any(|d| d.kind == kind && d.severity == sev)
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn clean_modern() {
    let p = parse("clean_modern.txt");
    assert!(p.diagnostics.is_empty(), "{:#?}", p.diagnostics);
    assert!(p.is_playable());
    assert_eq!(p.encoding, TextEncoding::Utf8);
    let s = &p.song;
    let h = &s.headers;
    assert_eq!(h.version, Some(FormatVersion::V1_2_0));
    assert_eq!(h.time_units(), TimeUnits::Legacy);
    assert_eq!(h.title.as_deref(), Some("Paper Lanterns"));
    assert_eq!(h.language, ["English", "German"]);
    assert_eq!(h.genre, ["Pop", "Synthwave"]);
    assert_eq!(h.creator, ["alice", "bob"]);
    assert_eq!(h.year, Some(2024));
    assert_eq!(h.audio_file(), Some("Paper Lanterns.ogg"));
    assert_eq!(h.mp3.as_deref(), Some("Paper Lanterns.mp3"));
    assert_eq!(
        h.extra,
        vec![
            ("ULTRAGECKO-TEST".to_owned(), "keep me".to_owned()),
            ("X-ANOTHER".to_owned(), "keep me too".to_owned())
        ]
    );

    assert_eq!(s.voices.len(), 1);
    let v = &s.voices[0];
    assert_eq!(v.number, 1);
    assert_eq!(v.lines.len(), 3);
    assert_eq!(v.lines[0].text(), "Paper lanterns");
    assert_eq!(v.lines[1].text(), "floating high up");
    assert_eq!(v.lines[1].notes[3].text, " up");
    assert_eq!(v.lines[0].notes[1].text, "per ");
    assert_eq!(v.lines[0].break_beat, Some(14));
    assert_eq!(v.lines[2].break_beat, None);
    let k: Vec<NoteKind> = v.notes().map(|n| n.kind).collect();
    use NoteKind::*;
    assert_eq!(
        k,
        [
            Normal, Normal, Normal, Normal, Golden, Normal, Rap, RapGolden, Freestyle, Normal
        ]
    );
    let last = v.notes().last().unwrap();
    assert_eq!(last.pitch, -3);
    assert_eq!(last.midi_note(), 57);
    assert_eq!(last.pitch_class(), 9); // A

    // Timing: BPM 300 quarter beats → 50 ms per beat, GAP 2000 ms.
    let t = s.timing().unwrap();
    assert_eq!(t.ms_per_beat(), 50.0);
    assert_eq!(t.beat_to_ms(14.0), 2700.0);
    let r = s.notes_range_ms().unwrap();
    assert_eq!((r.start_ms, r.end_ms), (2000.0, 4000.0));
    // 1.x units: START/PREVIEWSTART/VIDEOGAP in seconds, END in ms, medley in beats.
    assert_eq!(s.start_ms(), Some(1500.0));
    assert_eq!(s.end_ms(), Some(30000.0));
    assert_eq!(s.preview_start_ms(), Some(12250.0));
    assert_eq!(s.video_gap_ms(), Some(500.0));
    let m = s.medley_range_ms().unwrap();
    assert_eq!((m.start_ms, m.end_ms), (2800.0, 4000.0));

    let lines: Vec<_> = t.timed_lines(v).collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(
        (lines[0].range.start_ms, lines[0].range.end_ms),
        (2000.0, 2700.0)
    );
    assert_eq!(lines[0].break_ms, Some(2700.0));
    let notes: Vec<_> = lines[1].notes().collect();
    assert_eq!(notes[0].note.text, "float");
    assert_eq!(
        (notes[0].range.start_ms, notes[0].range.end_ms),
        (2800.0, 3000.0)
    );
}

#[test]
fn legacy_cp1252_with_umlauts() {
    let p = parse("legacy_cp1252.txt");
    assert_eq!(p.encoding, TextEncoding::Windows1252);
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    let s = &p.song;
    assert_eq!(s.headers.version, None);
    assert_eq!(s.headers.title.as_deref(), Some("Grüße aus Köln"));
    assert_eq!(s.headers.artist.as_deref(), Some("Die Übungsgruppe"));
    assert_eq!(s.headers.mp3.as_deref(), Some("Grüße.mp3"));
    assert_eq!(s.voices[0].lines[0].text(), "Schöne Grüße ");
    assert_eq!(s.voices[0].lines[1].text(), "Äpfel süß");
    // decimal comma; legacy START is seconds
    assert_eq!(s.headers.gap, Some(500.5));
    assert_eq!(s.start_ms(), Some(2500.0));
    // legacy alias and unknown header
    assert_eq!(s.voice_name(1), Some("Ignored For Solo"));
    assert_eq!(
        s.headers.extra_value("AUTHOR"),
        Some("legacy author header")
    );
    assert!(has(&p, DiagnosticKind::Deprecated, Severity::Info));
    // The serializer writes UTF-8 and no #ENCODING.
    let out = s.to_txt();
    assert!(out.contains("#TITLE:Grüße aus Köln\n"));
    assert!(!out.contains("ENCODING"));
}

#[test]
fn duet() {
    let p = parse("duet.txt");
    assert!(p.diagnostics.is_empty(), "{:#?}", p.diagnostics);
    let s = &p.song;
    assert!(s.is_duet());
    assert_eq!(
        s.voices.iter().map(|v| v.number).collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(s.voice_name(1), Some("Singer One"));
    assert_eq!(s.voice_name(2), Some("Singer Two"));
    assert_eq!(s.voice(1).unwrap().lines.len(), 2);
    let v2 = s.voice(2).unwrap();
    assert_eq!(v2.lines[0].text(), "Goodbye ");
    assert_eq!(v2.lines[1].notes[0].kind, NoteKind::Golden);
    // BPM 200 → 75 ms per beat
    let t = s.timing().unwrap();
    let first = t.timed_lines(v2).next().unwrap();
    assert_eq!(first.range.start_ms, 1000.0 + 20.0 * 75.0);
    let out = s.to_txt();
    assert!(out.contains("\nP1\n") && out.contains("\nP2\n"));
}

#[test]
fn legacy_p3_means_both_singers() {
    let p = parse("duet_legacy_p3.txt");
    let s = &p.song;
    assert_eq!(s.voices.len(), 2, "{:#?}", s.voices);
    assert_eq!(s.voice_name(1), Some("Old One"));
    assert_eq!(s.voice_name(2), Some("Old Two"));
    let starts =
        |n: u8| -> Vec<i64> { s.voice(n).unwrap().notes().map(|n| n.start_beat).collect() };
    assert_eq!(starts(1), [0, 20, 30]);
    assert_eq!(starts(2), [10, 20]);
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    assert!(has(&p, DiagnosticKind::Voice, Severity::Info));
}

#[test]
fn versioned_p3_is_a_third_voice() {
    let text = "#VERSION:1.0.0\n#TITLE:t\n#ARTIST:a\n#AUDIO:a\n#BPM:100\n#P1:a\n#P2:b\n#P3:c\nP1\n: 0 1 0 a\nP2\n: 0 1 0 b\nP3\n: 0 1 0 c\nE\n";
    let p = song::parse_str(text);
    assert_eq!(p.song.voices.len(), 3);
    assert!(p.diagnostics.is_empty(), "{:#?}", p.diagnostics);
}

#[test]
fn relative_mode_is_converted() {
    let p = parse("relative.txt");
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    let v = &p.song.voices[0];
    let starts: Vec<i64> = v.notes().map(|n| n.start_beat).collect();
    assert_eq!(starts, [0, 4, 12, 18, 24]);
    let breaks: Vec<_> = v.lines.iter().map(|l| l.break_beat).collect();
    assert_eq!(breaks, [Some(10), Some(21), None]);
    assert_eq!(v.lines[0].notes[1].text, " two");
    let out = p.song.to_txt();
    assert!(!out.contains("RELATIVE"));
    assert!(out.contains("- 21\n"));
}

#[test]
fn crlf_bom_and_decimal_comma() {
    let p = parse("crlf_decimal_comma.txt");
    assert_eq!(p.encoding, TextEncoding::Utf8Bom);
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    let s = &p.song;
    assert_eq!(s.headers.title.as_deref(), Some("Comma Test"));
    assert_eq!(s.headers.bpm, Some(120.5));
    assert_eq!(s.headers.gap, Some(1234.5));
    assert_eq!(s.video_gap_ms(), Some(-250.0));
    assert_eq!(s.preview_start_ms(), Some(10500.0));
    let notes: Vec<&str> = s.voices[0].notes().map(|n| n.text.as_str()).collect();
    assert_eq!(notes, ["Win ", "dows  ", "line"]);
    assert!(close(s.timing().unwrap().ms_per_beat(), 60_000.0 / 482.0));
    let out = s.to_txt();
    assert!(!out.contains('\r'));
    assert!(out.contains("#BPM:120.5\n"));
}

#[test]
fn v2_draft_units() {
    let p = parse("v2_draft.txt");
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    assert_eq!(kinds(&p), [DiagnosticKind::Version]);
    let s = &p.song;
    assert_eq!(s.headers.time_units(), TimeUnits::V2);
    // BPM not quadrupled in 2.x: 1200 → 50 ms per beat
    assert_eq!(s.timing().unwrap().ms_per_beat(), 50.0);
    assert_eq!(s.start_ms(), Some(1500.0));
    assert_eq!(s.end_ms(), Some(9000.0));
    assert_eq!(s.preview_start_ms(), Some(2500.0));
    assert_eq!(s.video_gap_ms(), Some(-250.0));
    let m = s.medley_range_ms().unwrap();
    assert_eq!((m.start_ms, m.end_ms), (3000.0, 8000.0));
    // '-' without beat is allowed in 2.x and placed at the previous note's end
    assert_eq!(s.voices[0].lines[0].break_beat, Some(4));
}

#[test]
fn preview_falls_back_to_medley_start() {
    let p = song::parse_str(
        "#TITLE:t\n#ARTIST:a\n#MP3:a\n#BPM:300\n#GAP:1000\n#MEDLEYSTARTBEAT:20\n#MEDLEYENDBEAT:40\n: 0 1 0 a\nE\n",
    );
    assert_eq!(p.song.preview_start_ms(), Some(2000.0));
}

#[test]
fn broken_missing_end() {
    let p = parse("broken_missing_end.txt");
    assert!(has(&p, DiagnosticKind::MissingEndMarker, Severity::Warning));
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    assert_eq!(p.song.note_count(), 3);
    assert_eq!(p.song.voices[0].lines[1].notes[0].text, "here");
}

#[test]
fn broken_out_of_order() {
    let p = parse("broken_out_of_order.txt");
    assert!(!p.is_playable());
    let ooo: Vec<_> = p
        .diagnostics
        .iter()
        .filter(|d| d.kind == DiagnosticKind::NotesOutOfOrder)
        .collect();
    assert_eq!(ooo.len(), 1);
    assert_eq!(ooo[0].line, Some(7));
    assert_eq!(ooo[0].severity, Severity::Error);
    let ov: Vec<_> = p
        .diagnostics
        .iter()
        .filter(|d| d.kind == DiagnosticKind::OverlappingNotes)
        .collect();
    assert_eq!(ov.len(), 1);
    assert_eq!(ov[0].line, Some(8));
    // repeated '-' is ignored with a warning
    assert!(
        p.diagnostics
            .iter()
            .any(|d| d.kind == DiagnosticKind::MisplacedLineBreak && d.line == Some(10))
    );
    assert_eq!(p.song.voices[0].lines.len(), 1);
}

#[test]
fn broken_garbage() {
    let p = parse("broken_garbage.txt");
    for d in &p.diagnostics {
        eprintln!("{d}");
    }
    assert!(!p.is_playable(), "invalid #GAP must be an error");
    let at = |line: usize, kind: DiagnosticKind| {
        p.diagnostics
            .iter()
            .any(|d| d.line == Some(line) && d.kind == kind)
    };
    assert!(at(5, DiagnosticKind::DuplicateHeader));
    assert!(at(7, DiagnosticKind::InvalidHeaderValue));
    assert!(at(8, DiagnosticKind::UnparsableLine));
    assert!(at(9, DiagnosticKind::MisplacedLineBreak));
    assert!(at(11, DiagnosticKind::UnparsableLine));
    assert!(at(12, DiagnosticKind::NegativeDuration));
    assert!(at(13, DiagnosticKind::UnknownNoteType));
    assert!(at(14, DiagnosticKind::UnparsableLine));
    assert!(at(15, DiagnosticKind::UnparsableLine)); // note without text
    assert!(at(16, DiagnosticKind::Unsupported));
    assert!(at(17, DiagnosticKind::Voice));
    assert!(at(18, DiagnosticKind::ZeroDuration));
    assert!(
        p.errors()
            .any(|d| d.kind == DiagnosticKind::InvalidHeaderValue && d.message.contains("GAP"))
    );

    let s = &p.song;
    assert_eq!(s.headers.bpm, Some(300.0));
    assert_eq!(s.headers.extra_value("BPM"), Some("200"));
    assert_eq!(s.headers.extra_value("GAP"), Some("abc"));
    let notes: Vec<_> = s.voices[0]
        .notes()
        .map(|n| (n.kind, n.start_beat, n.duration, n.text.as_str()))
        .collect();
    assert_eq!(
        notes,
        [
            (NoteKind::Normal, 0, 4, "ok"),
            (NoteKind::Normal, 4, 0, "negative"),
            (NoteKind::Freestyle, 8, 2, "unknown type"),
            (NoteKind::Normal, 10, 2, ""),
            (NoteKind::Normal, 12, 0, "zero"),
        ]
    );
}

#[test]
fn broken_no_notes() {
    let p = parse("broken_no_notes.txt");
    assert!(!p.is_playable());
    assert!(has(&p, DiagnosticKind::NoNotes, Severity::Error));
    assert!(has(
        &p,
        DiagnosticKind::MissingRequiredHeader,
        Severity::Error
    )); // BPM, audio
}

#[test]
fn broken_bad_version_and_bpm() {
    let p = parse("broken_bad_version.txt");
    assert!(!p.is_playable());
    // A #VERSION that is not a version number makes the file unversioned
    // (warning); the zero BPM is what makes it unplayable.
    assert!(has(&p, DiagnosticKind::Version, Severity::Warning));
    assert!(!p.errors().any(|d| d.kind == DiagnosticKind::Version));
    assert_eq!(p.song.headers.extra_value("VERSION"), Some("banana"));
    assert!(
        p.errors()
            .any(|d| d.kind == DiagnosticKind::InvalidHeaderValue && d.message.contains("BPM"))
    );
    assert_eq!(p.song.headers.version, None);
    assert!(p.song.timing().is_none());
    assert_eq!(p.song.note_count(), 1);
}

#[test]
fn unsupported_major_version_is_an_error() {
    let p =
        song::parse_str("#VERSION:3.0.0\n#TITLE:t\n#ARTIST:a\n#AUDIO:a\n#BPM:100\n: 0 1 0 a\nE\n");
    assert!(!p.is_playable());
}

#[test]
fn header_names_are_case_insensitive() {
    let p = song::parse_str(
        "#title:t\n#Artist:a\n#mp3:a\n#bpm:100\n#Medleystartbeat:4\n: 0 1 0 a\nE\n",
    );
    assert_eq!(p.song.headers.title.as_deref(), Some("t"));
    assert_eq!(p.song.headers.medley_start_beat, Some(4));
    assert!(p.is_playable());
}

#[test]
fn editor_mutation_then_serialize() {
    let mut s = parse("clean_modern.txt").song;
    s.voices[0].lines[0].notes[0].text = "Pi".into();
    s.voices[0].lines[0].break_beat = None; // editor forgot the break
    s.headers.genre.push("Edited".into());
    let out = s.to_txt();
    let back = song::parse_str(&out);
    assert!(back.is_playable(), "{:#?}", back.diagnostics);
    assert_eq!(back.song.voices[0].lines[0].text(), "Piper lanterns");
    assert_eq!(back.song.voices[0].lines[0].break_beat, Some(14)); // synthesized at line end
    assert_eq!(back.song.headers.genre, ["Pop", "Synthwave", "Edited"]);
    assert!(s.is_playable());

    s.voices[0].lines[1].notes[0].start_beat = 0;
    assert!(!s.is_playable());
    assert!(
        s.validate()
            .iter()
            .any(|d| d.kind == DiagnosticKind::NotesOutOfOrder)
    );
}
