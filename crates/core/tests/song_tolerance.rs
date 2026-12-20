//! Tolerance for problems found in real song libraries: non-version
//! `#VERSION` values and duets whose `P1`/`P2` markers were lost.

mod common;

use common::tolerance_fixture;
use ultragecko_core::song::{self, DiagnosticKind, NoteKind, ParsedSong, Severity};

const HEAD: &str = "#TITLE:t\n#ARTIST:a\n#MP3:a.mp3\n#BPM:200\n#GAP:0\n";

fn of_kind(p: &ParsedSong, kind: DiagnosticKind) -> Vec<&song::Diagnostic> {
    p.diagnostics.iter().filter(|d| d.kind == kind).collect()
}

fn starts(p: &ParsedSong, voice: u8) -> Vec<i64> {
    p.song
        .voice(voice)
        .unwrap()
        .notes()
        .map(|n| n.start_beat)
        .collect()
}

/// A body of 2-beat notes at the given starts, one line, plus `E`.
fn body(starts: &[i64]) -> String {
    let mut s = String::from(HEAD);
    for b in starts {
        s.push_str(&format!(": {b} 2 0 la\n"));
    }
    s.push_str("E\n");
    s
}

fn range(from: i64, step: i64, count: usize) -> Vec<i64> {
    (0..count as i64).map(|i| from + i * step).collect()
}

fn concat(parts: &[Vec<i64>]) -> Vec<i64> {
    parts.concat()
}

/// Not split: one voice, and the restart is still an out-of-order error.
fn assert_not_split(text: &str) {
    let p = song::parse_str(text);
    assert_eq!(p.song.voices.len(), 1, "{text}");
    assert!(
        of_kind(&p, DiagnosticKind::ImplicitDuet).is_empty(),
        "{text}"
    );
    assert!(
        p.errors()
            .any(|d| d.kind == DiagnosticKind::NotesOutOfOrder),
        "{text}\n{:#?}",
        p.diagnostics
    );
    assert!(!p.is_playable());
}

#[test]
fn version_that_is_not_a_version_reads_as_legacy() {
    let bytes = tolerance_fixture("version_creator_note.txt");
    let p = song::parse(&bytes);
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    let v = of_kind(&p, DiagnosticKind::Version);
    assert_eq!(v.len(), 1, "{:#?}", p.diagnostics);
    assert_eq!(v[0].severity, Severity::Warning);
    assert!(v[0].message.contains("1,00 (by Somebody)"));
    let h = &p.song.headers;
    assert_eq!(h.version, None);
    assert_eq!(h.time_units(), song::TimeUnits::Legacy);
    // kept verbatim for round trip
    assert_eq!(h.extra_value("VERSION"), Some("1,00 (by Somebody)"));
    let out = p.song.to_txt();
    assert!(out.contains("#VERSION:1,00 (by Somebody)\n"), "{out}");
    assert_eq!(song::parse_str(&out).song, p.song);
}

#[test]
fn version_edge_cases() {
    let with = |v: &str| song::parse_str(&format!("#VERSION:{v}\n{HEAD}: 0 1 0 a\nE\n"));
    // well-formed but unsupported major: still an error
    for v in ["3.0.0", "0.9.0", "3.0"] {
        let p = with(v);
        assert!(
            p.errors().any(|d| d.kind == DiagnosticKind::Version),
            "{v}: {:#?}",
            p.diagnostics
        );
    }
    // abbreviated: understood with a warning
    let p = with("1.0");
    assert!(p.is_playable());
    assert_eq!(p.song.headers.version, Some(song::FormatVersion::V1_0_0));
    // not versions at all: unversioned with a warning
    for v in ["1,00 (by Cuba)", "banana", "v1.0.0", "1.0.0-beta", "1"] {
        let p = with(v);
        assert!(p.is_playable(), "{v}: {:#?}", p.diagnostics);
        assert_eq!(p.song.headers.version, None, "{v}");
        assert_eq!(p.song.headers.extra_value("VERSION"), Some(v));
    }
}

#[test]
fn implicit_duet_fixture() {
    let p = song::parse(&tolerance_fixture("implicit_duet_no_markers.txt"));
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    let d = of_kind(&p, DiagnosticKind::ImplicitDuet);
    assert_eq!(d.len(), 1);
    assert_eq!(d[0].severity, Severity::Warning);
    assert_eq!(d[0].line, Some(20), "line of the first P2 note");
    assert!(p.song.is_duet());
    assert_eq!(
        p.song.voices.iter().map(|v| v.number).collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(starts(&p, 1), [0, 4, 8, 13, 17, 28, 32, 36, 41, 54, 58]);
    assert_eq!(starts(&p, 2), [6, 10, 14, 19, 23, 34, 38, 42, 47]);
    let v1 = p.song.voice(1).unwrap();
    let v2 = p.song.voice(2).unwrap();
    // the restart was inside a line: the head ends voice 1 without a break
    assert_eq!(v1.lines.len(), 3);
    assert_eq!(v1.lines[2].text(), "Hey hey");
    assert_eq!(v1.lines[2].notes[0].kind, NoteKind::Freestyle);
    assert_eq!(v1.lines[2].break_beat, None);
    assert_eq!(v2.lines.len(), 2);
    assert_eq!(v2.lines[0].text(), "Moonlight on the sea");
    assert_eq!(v2.lines[0].break_beat, Some(31));
    assert_eq!(v2.lines[1].break_beat, None);
    // no other diagnostics than the split and the missing #P1/#P2 names
    for d in &p.diagnostics {
        assert!(
            matches!(d.kind, DiagnosticKind::ImplicitDuet | DiagnosticKind::Voice),
            "{d}"
        );
    }
    // the serializer writes explicit markers; the result parses back as is
    let out = p.song.to_txt();
    assert!(out.contains("\nP1\n") && out.contains("\nP2\n"), "{out}");
    let again = song::parse_str(&out);
    assert_eq!(again.song, p.song);
    assert!(of_kind(&again, DiagnosticKind::ImplicitDuet).is_empty());
}

#[test]
fn implicit_duet_split_at_a_line_break() {
    // The second part starts right after a '-': that break belongs to neither voice.
    let mut text = String::from(HEAD);
    for (i, b) in range(0, 10, 10).into_iter().enumerate() {
        text.push_str(&format!(": {b} 4 0 a\n"));
        if i == 4 {
            text.push_str("- 46\n");
        }
    }
    text.push_str("- 96\n");
    for (i, b) in range(2, 10, 9).into_iter().enumerate() {
        text.push_str(&format!(": {b} 4 2 b\n"));
        if i == 3 {
            text.push_str("- 36\n");
        }
    }
    text.push_str("E\n");
    let p = song::parse_str(&text);
    assert!(p.is_playable(), "{:#?}", p.diagnostics);
    assert_eq!(of_kind(&p, DiagnosticKind::ImplicitDuet).len(), 1);
    let v1 = p.song.voice(1).unwrap();
    let v2 = p.song.voice(2).unwrap();
    assert_eq!(v1.lines.len(), 2);
    assert_eq!(v1.lines[0].break_beat, Some(46));
    assert_eq!(v1.lines[1].break_beat, None);
    assert_eq!(v2.lines.len(), 2);
    assert_eq!(v2.lines[0].break_beat, Some(36));
    assert!(of_kind(&p, DiagnosticKind::MisplacedLineBreak).is_empty());
    assert_eq!(song::parse_str(&p.song.to_txt()).song, p.song);
}

#[test]
fn implicit_duet_with_ties_and_unequal_lengths() {
    // equal start beats are fine inside a part; P2 sings 80 % of P1's span
    let a = concat(&[range(0, 10, 6), vec![50, 50], range(60, 10, 5)]);
    let b = range(0, 10, 9);
    let p = song::parse_str(&body(&concat(&[a.clone(), b.clone()])));
    assert_eq!(starts(&p, 1), a);
    assert_eq!(starts(&p, 2), b);
}

#[test]
fn near_misses_are_not_split() {
    let a = range(0, 10, 12); // 0..112
    // two restarts (three parts)
    assert_not_split(&body(&concat(&[
        a.clone(),
        range(5, 10, 10),
        range(3, 10, 10),
    ])));
    // second part not internally ordered
    assert_not_split(&body(&concat(&[
        a.clone(),
        vec![5, 15, 25, 35, 30, 45, 55, 65, 75, 85],
    ])));
    // a small slip: one note two beats early, the rest continues
    assert_not_split(&body(&concat(&[
        range(0, 10, 10),
        vec![88],
        range(100, 10, 10),
    ])));
    // restart into the second half of the first part
    assert_not_split(&body(&concat(&[a.clone(), range(60, 6, 10)])));
    // restart just past the first quarter (a starts 0, spans 112 → limit 28)
    assert_not_split(&body(&concat(&[a.clone(), range(29, 9, 10)])));
    // a short fragment pasted at the start (shorter than a quarter)
    let long = range(0, 10, 40); // 0..392
    assert_not_split(&body(&concat(&[long.clone(), range(0, 10, 9)])));
    // parts that barely overlap: the second part starts long before the first
    assert_not_split(&body(&concat(&[range(100, 10, 10), range(0, 12, 10)])));
    // the second part runs far beyond the first
    assert_not_split(&body(&concat(&[range(0, 10, 10), range(20, 50, 10)])));
    // too few notes in one part
    assert_not_split(&body(&concat(&[a.clone(), range(0, 15, 7)])));
    assert_not_split(&body(&concat(&[range(0, 15, 7), range(0, 10, 12)])));
}

#[test]
fn near_miss_boundaries_do_split() {
    let a = range(0, 10, 12); // 0..112
    // restart exactly at the quarter limit (28 * 4 == 112)
    let p = song::parse_str(&body(&concat(&[a.clone(), range(28, 9, 10)])));
    assert!(p.song.is_duet(), "{:#?}", p.diagnostics);
    // exactly the minimum number of notes in each part
    let p = song::parse_str(&body(&concat(&[range(0, 15, 8), range(0, 15, 8)])));
    assert!(p.song.is_duet(), "{:#?}", p.diagnostics);
}

#[test]
fn files_with_voice_markers_or_relative_mode_are_not_split() {
    let a = range(0, 10, 12);
    let b = range(3, 10, 12);
    let mut notes = String::new();
    for x in a.iter().chain(&b) {
        notes.push_str(&format!(": {x} 2 0 la\n"));
    }
    assert_not_split(&format!("{HEAD}P1\n{notes}E\n"));
    // a malformed marker still means the file has markers
    let p = song::parse_str(&format!("{HEAD}P0\n{notes}E\n"));
    assert!(!p.song.is_duet());
    assert!(!p.is_playable());
    let p = song::parse_str(&format!("{HEAD}#RELATIVE:YES\n{notes}E\n"));
    assert!(!p.song.is_duet());
    assert!(!p.is_playable());
    // a real duet with markers parses as before, without an implicit-duet warning
    let p = song::parse_str(&format!(
        "{HEAD}#P1:x\n#P2:y\nP1\n{}P2\n{}E\n",
        a.iter()
            .map(|x| format!(": {x} 2 0 la\n"))
            .collect::<String>(),
        b.iter()
            .map(|x| format!(": {x} 2 0 la\n"))
            .collect::<String>()
    ));
    assert!(p.diagnostics.is_empty(), "{:#?}", p.diagnostics);
}

#[test]
fn parse_decoded_returns_the_text() {
    let bytes = common::fixture("legacy_cp1252.txt");
    let (parsed, text) = song::parse_decoded(&bytes);
    assert_eq!(parsed, song::parse(&bytes));
    assert_eq!(text, song::decode(&bytes).text);
    assert!(text.contains("Grüße aus Köln"));
    let bom = common::fixture("crlf_decimal_comma.txt");
    let (_, text) = song::parse_decoded(&bom);
    assert!(!text.starts_with('\u{FEFF}'));
}

#[test]
fn diagnostic_kind_names() {
    assert_eq!(DiagnosticKind::ImplicitDuet.as_str(), "implicit_duet");
    assert_eq!(
        "notes_out_of_order".parse::<DiagnosticKind>(),
        Ok(DiagnosticKind::NotesOutOfOrder)
    );
    assert!("nope".parse::<DiagnosticKind>().is_err());
}

#[test]
fn unsplit_restart_keeps_its_p1_marker_on_write() {
    // Not split because the file has (invalid) markers; serializing must not
    // turn it into an implicit duet.
    let mut notes = String::new();
    for x in range(0, 10, 12).iter().chain(&range(3, 10, 12)) {
        notes.push_str(&format!(": {x} 2 0 la\n"));
    }
    let p = song::parse_str(&format!("{HEAD}P0\n{notes}E\n"));
    assert!(!p.song.is_duet());
    let out = p.song.to_txt();
    assert!(out.contains("\nP1\n"), "{out}");
    assert_eq!(song::parse_str(&out).song, p.song);
    // ordinary solo songs still get no marker
    let solo = song::parse_str(&body(&range(0, 10, 12))).song.to_txt();
    assert!(!solo.contains("\nP1\n"));
}

#[test]
fn partial_overlaps_are_trimmed() {
    let text = format!(
        "{HEAD}: 0 4 0 a\n: 3 2 2 b\n- 5\n: 5 9 0 c\n: 7 2 4 d\n: 7 2 5 e\n: 12 2 0 f\nE\n"
    );
    let p = song::parse_str(&text);
    let durations: Vec<i64> = p.song.voices[0].notes().map(|n| n.duration).collect();
    // a: ends at b's start; c: ends at d's start; d/e start together: untouched
    assert_eq!(durations, [3, 2, 2, 2, 2, 2]);
    let ov = of_kind(&p, DiagnosticKind::OverlappingNotes);
    assert_eq!(ov.len(), 3, "{:#?}", p.diagnostics);
    assert_eq!(ov[0].line, Some(7));
    assert!(
        ov[0].message.contains("shortened by 1 beat"),
        "{}",
        ov[0].message
    );
    assert_eq!(ov[1].line, Some(10));
    // same start: reported by validation, nothing changed
    assert_eq!(ov[2].line, Some(11));
    assert!(!ov[2].message.contains("shortened"));
    // the line break at beat 5 is no longer inside a note
    assert!(of_kind(&p, DiagnosticKind::MisplacedLineBreak).is_empty());
    assert!(p.is_playable());
    let again = song::parse_str(&p.song.to_txt());
    assert_eq!(again.song, p.song);
    assert_eq!(of_kind(&again, DiagnosticKind::OverlappingNotes).len(), 1);
}
