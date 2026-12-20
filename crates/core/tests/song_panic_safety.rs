//! Feeds truncated, mutated and random inputs through the parser. It must
//! never panic, and the round-trip property must hold for whatever it returns.

mod common;

use std::panic::{AssertUnwindSafe, catch_unwind};

use ultragecko_core::song;

/// Small deterministic xorshift PRNG (no dependency needed).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

/// Parses, exercises the consumer API and checks the round trip.
fn exercise(input: &[u8]) {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let p = song::parse(input);
        let s = &p.song;
        let _ = p.is_playable();
        let _ = s.validate();
        if let Some(t) = s.timing() {
            for v in &s.voices {
                for line in t.timed_lines(v) {
                    for n in line.notes() {
                        let _ = (
                            n.range.duration_ms(),
                            n.note.midi_note(),
                            n.note.pitch_class(),
                        );
                    }
                }
            }
        }
        let _ = (
            s.notes_range_ms(),
            s.medley_range_ms(),
            s.preview_start_ms(),
            s.start_ms(),
            s.video_gap_ms(),
        );
        let text = s.to_txt();
        let again = song::parse_str(&text);
        assert_eq!(
            &again.song, s,
            "round trip changed the song; serialized:\n{text}"
        );
    }));
    if let Err(e) = result {
        panic!(
            "input {:?} failed: {:?}",
            String::from_utf8_lossy(input),
            e.downcast_ref::<String>()
        );
    }
}

/// Iteration multiplier; set `SONG_FUZZ_SCALE=50` for a longer local run.
fn scale() -> usize {
    std::env::var("SONG_FUZZ_SCALE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
}

const SPICE: &[&[u8]] = &[
    b"\r",
    b"\n",
    b"\r\n",
    b" ",
    b"\t",
    b"-",
    b":",
    b"*",
    b"#",
    b"P",
    b"P3",
    b"E",
    b"F",
    b"R",
    b"G",
    b"B",
    b"0",
    b"9",
    b"-7",
    b"99999999999",
    b",",
    b".",
    b"\xFF",
    b"\xC3",
    b"\xEF\xBB\xBF",
    b"#RELATIVE:yes\n",
    b"#VERSION:2.0.0\n",
    b"#ENCODING:CP1250\n",
    b"- 5 3\n",
    b"P 2\n",
    b"~",
    b"\0",
];

#[test]
fn truncated_fixtures() {
    for (_, bytes) in common::all_fixtures() {
        for end in 0..=bytes.len() {
            exercise(&bytes[..end]);
        }
    }
}

#[test]
fn mutated_fixtures() {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15 ^ scale() as u64);
    for (_, bytes) in common::all_fixtures() {
        for _ in 0..300 * scale() {
            let mut b = bytes.clone();
            for _ in 0..1 + rng.below(6) {
                let pos = rng.below(b.len() + 1);
                match rng.below(4) {
                    0 if pos < b.len() => b[pos] = rng.next() as u8,
                    1 if pos < b.len() => {
                        b.remove(pos);
                    }
                    2 => {
                        let s = SPICE[rng.below(SPICE.len())];
                        b.splice(pos..pos, s.iter().copied());
                    }
                    _ => {
                        // duplicate a random slice (moves lines around)
                        let a = rng.below(b.len() + 1);
                        let len = rng.below(40).min(b.len() - a);
                        let chunk = b[a..a + len].to_vec();
                        b.splice(pos..pos, chunk);
                    }
                }
            }
            exercise(&b);
        }
    }
}

#[test]
fn random_bytes_and_token_soup() {
    let mut rng = Rng(0xDEAD_BEEF_CAFE_F00D);
    for _ in 0..2000 * scale() {
        let len = rng.below(300);
        let bytes: Vec<u8> = (0..len).map(|_| rng.next() as u8).collect();
        exercise(&bytes);
    }
    for _ in 0..3000 * scale() {
        let mut b = Vec::new();
        for _ in 0..rng.below(60) {
            b.extend_from_slice(SPICE[rng.below(SPICE.len())]);
        }
        exercise(&b);
    }
}
