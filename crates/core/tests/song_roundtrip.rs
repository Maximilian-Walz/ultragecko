mod common;

use ultragecko_core::song;

/// parse(serialize(parse(x))) == parse(x) for every fixture, and serializing
/// again is byte-stable.
#[test]
fn fixtures_round_trip() {
    for (name, bytes) in common::all_fixtures() {
        let first = song::parse(&bytes);
        let text = first.song.to_txt();
        let second = song::parse_str(&text);
        assert_eq!(
            second.song, first.song,
            "round trip changed {name}:\n{text}"
        );
        assert_eq!(
            second.song.to_txt(),
            text,
            "serialization of {name} not stable"
        );
        assert!(text.ends_with("E\n"));
        // the serializer's own output never produces syntax diagnostics
        for d in &second.diagnostics {
            assert!(
                !matches!(
                    d.kind,
                    song::DiagnosticKind::UnparsableLine | song::DiagnosticKind::MissingEndMarker
                ),
                "{name}: {d}"
            );
        }
    }
}

#[test]
fn serialized_clean_file_is_spec_shaped() {
    let bytes = common::fixture("clean_modern.txt");
    let text = song::parse(&bytes).song.to_txt();
    assert!(text.starts_with("#VERSION:1.2.0\n#TITLE:Paper Lanterns\n"));
    assert!(text.contains("\n: 4 4 2 per \n"));
    assert!(text.contains("\nG 26 2 0  up\n"));
    assert!(text.contains("#LANGUAGE:English, German\n"));
    assert!(text.contains("#ULTRAGECKO-TEST:keep me\n#X-ANOTHER:keep me too\n"));
    assert!(!text.contains("ignored"));
    assert!(text.is_char_boundary(0) && !text.starts_with('\u{FEFF}'));
}
