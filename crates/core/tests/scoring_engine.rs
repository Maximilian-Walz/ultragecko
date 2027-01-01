mod common;

use std::sync::Arc;

use ultragecko_core::scoring::{
    ChartNote, Difficulty, LineRating, PushOutcome, ScoreChart, ScoreSummary, Scorer,
    ScoringConfig, SungFrame,
};
use ultragecko_core::song::{self, Song};

const STEP_MS: f64 = 10.0;

fn song_from(body: &str) -> Song {
    let text = format!("#TITLE:T\n#ARTIST:A\n#BPM:300\n#GAP:1000\n{body}E\n");
    let parsed = song::parse_str(&text);
    parsed.song
}

fn chart(song: &Song, voice: u8) -> Arc<ScoreChart> {
    Arc::new(ScoreChart::from_song(song, voice).expect("timing and voice"))
}

fn cfg(difficulty: Difficulty) -> ScoringConfig {
    ScoringConfig {
        difficulty,
        ..ScoringConfig::default()
    }
}

/// Frames every 10 ms from a bit before the first note to a bit after the
/// last, with the pitch chosen by `sing` for the note sounding at that time
/// (`None` between notes).
fn perform(
    chart: &ScoreChart,
    mut sing: impl FnMut(Option<&ChartNote>) -> Option<f32>,
) -> Vec<SungFrame> {
    let timing = chart.timing();
    let notes = chart.notes();
    let (Some(first), Some(last)) = (
        notes.iter().map(|n| n.start_beat).min(),
        notes.iter().map(|n| n.end_beat).max(),
    ) else {
        return Vec::new();
    };
    let start = timing.beat_to_ms(first as f64 - 8.0) + 3.0;
    let end = timing.beat_to_ms(last as f64 + 8.0);
    let mut out = Vec::new();
    let mut t = start;
    while t < end {
        let beat = timing.ms_to_beat(t).floor() as i64;
        let note = notes
            .iter()
            .find(|n| n.start_beat <= beat && beat < n.end_beat);
        out.push(SungFrame {
            t_ms: t,
            midi: sing(note),
            level: 0.1,
        });
        t += STEP_MS;
    }
    out
}

fn perfect(note: Option<&ChartNote>) -> Option<f32> {
    note.map(|n| n.midi as f32 + 0.1)
}

fn run(
    chart: &Arc<ScoreChart>,
    config: ScoringConfig,
    frames: &[SungFrame],
) -> (Scorer, ScoreSummary) {
    let mut s = Scorer::new(Arc::clone(chart), config);
    s.push_all(frames.iter().copied());
    let summary = s.finish();
    (s, summary)
}

/// Deterministic pseudo random numbers.
struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[test]
fn perfect_performance_scores_10000_on_every_fixture_voice() {
    let mut voices = 0;
    for (name, bytes) in common::all_fixtures() {
        let parsed = song::parse(&bytes);
        let Some(_) = parsed.song.timing() else {
            continue;
        };
        for voice in &parsed.song.voices {
            let c = chart(&parsed.song, voice.number);
            if c.total_units() == 0 {
                continue;
            }
            voices += 1;
            let frames = perform(&c, perfect);
            for line_bonus in [true, false] {
                let config = ScoringConfig {
                    line_bonus,
                    ..ScoringConfig::default()
                };
                let (s, sum) = run(&c, config, &frames);
                assert_eq!(
                    sum.score.total, 10_000,
                    "{name} P{} bonus={line_bonus}: {sum:?}",
                    voice.number
                );
                assert_eq!(
                    sum.score.notes + sum.score.golden + sum.score.line_bonus,
                    10_000
                );
                assert_eq!(sum.score.line_bonus, if line_bonus { 1000 } else { 0 });
                assert_eq!(sum.hit_beats, sum.total_beats);
                assert_eq!(s.line_results().len(), c.lines().len());
                assert!(
                    s.line_results()
                        .iter()
                        .all(|r| r.rating == 8 && r.is_perfect())
                );
                assert!(s.note_results().all(|n| n.is_perfect()));
            }
        }
    }
    assert!(voices >= 5, "only {voices} voices scored");
}

#[test]
fn perfect_performance_scores_10000_on_random_songs() {
    let mut rng = Lcg(42);
    for case in 0..150 {
        let mut body = String::new();
        let mut beat = rng.below(5) as i64;
        let lines = 1 + rng.below(12);
        for _ in 0..lines {
            for _ in 0..1 + rng.below(7) {
                let kind = [':', ':', ':', '*', 'R', 'G', 'F'][rng.below(7) as usize];
                let dur = 1 + rng.below(9) as i64;
                let pitch = rng.below(30) as i64 - 15;
                body.push_str(&format!("{kind} {beat} {dur} {pitch} la\n"));
                beat += dur + rng.below(3) as i64;
            }
            body.push_str(&format!("- {beat}\n"));
            beat += 1 + rng.below(4) as i64;
        }
        let song = song_from(&body);
        let c = chart(&song, 1);
        let (_, sum) = run(&c, ScoringConfig::default(), &perform(&c, perfect));
        let expected = if c.total_units() == 0 { 0 } else { 10_000 };
        assert_eq!(sum.score.total, expected, "case {case}:\n{body}\n{sum:?}");
    }
}

#[test]
fn silence_scores_zero() {
    let song = song::parse(&common::fixture("clean_modern.txt")).song;
    let c = chart(&song, 1);
    // nothing at all
    let (s, sum) = run(&c, ScoringConfig::default(), &[]);
    assert_eq!(sum.score.total, 0);
    assert_eq!(s.line_results().len(), c.lines().len());
    assert!(
        s.line_results()
            .iter()
            .all(|r| r.rating == 0 && r.label == LineRating::Awful)
    );
    // unvoiced frames throughout
    let (s, sum) = run(&c, ScoringConfig::default(), &perform(&c, |_| None));
    assert_eq!(sum.score, Default::default());
    assert!(s.segments().is_empty());
    assert_eq!(sum.decided_beats, sum.total_beats);
}

#[test]
fn octave_shifted_singing_scores_full() {
    let song = song::parse(&common::fixture("clean_modern.txt")).song;
    let c = chart(&song, 1);
    for shift in [-24.0, -12.0, 12.0, 24.0] {
        let frames = perform(&c, |n| n.map(|n| n.midi as f32 + shift));
        let (s, sum) = run(&c, cfg(Difficulty::Hard), &frames);
        assert_eq!(sum.score.total, 10_000, "shift {shift}");
        // displayed on the target, as hits
        assert!(s.segments().iter().all(|seg| seg.hit));
    }
}

#[test]
fn semitone_tolerance_by_difficulty() {
    let song = song_from(": 0 8 0 a\n: 8 8 5 b\n- 18\n: 20 8 7 c\n");
    let c = chart(&song, 1);
    let off = |delta: f32| perform(&c, move |n| n.map(|n| n.midi as f32 + delta));
    let total = |d, delta| run(&c, cfg(d), &off(delta)).1.score.total;
    // one semitone sharp or flat
    for delta in [1.0, -1.0, 13.0, -11.0] {
        assert_eq!(total(Difficulty::Easy, delta), 10_000, "{delta}");
        assert_eq!(total(Difficulty::Medium, delta), 10_000, "{delta}");
        assert_eq!(total(Difficulty::Hard, delta), 0, "{delta}");
    }
    // two semitones
    assert_eq!(total(Difficulty::Easy, 2.0), 10_000);
    assert_eq!(total(Difficulty::Medium, 2.0), 0);
    assert_eq!(total(Difficulty::Easy, -3.0), 0);
    // the sung pitch is rounded before comparing
    assert_eq!(total(Difficulty::Hard, 0.45), 10_000);
    assert_eq!(total(Difficulty::Hard, -0.45), 10_000);
    assert_eq!(total(Difficulty::Hard, 0.55), 0);
    assert_eq!(total(Difficulty::Medium, 1.45), 10_000);
    assert_eq!(total(Difficulty::Medium, 1.55), 0);
}

#[test]
fn cent_limits_compare_the_exact_pitch() {
    let song = song_from(": 0 8 0 a\n: 8 8 5 b\n- 18\n: 20 8 7 c\n");
    let c = chart(&song, 1);
    let total = |cents: f64, delta: f32| {
        let config = ScoringConfig {
            difficulty: Difficulty::Hard,
            tolerance_cents: Some(cents),
            ..ScoringConfig::default()
        };
        let frames = perform(&c, move |n| n.map(|n| n.midi as f32 + delta));
        run(&c, config, &frames).1.score.total
    };
    for (cents, inside, outside) in [
        (25.0, 0.25, 0.27),
        (75.0, 0.74, 0.76),
        (125.0, 1.25, 1.3),
        (250.0, 2.49, 2.51),
    ] {
        for sign in [1.0f32, -1.0] {
            for octave in [0.0, 12.0, -24.0] {
                let at = |d: f32| total(cents, sign * d + octave);
                assert_eq!(at(inside), 10_000, "{cents} {sign} {octave}");
                assert_eq!(at(outside), 0, "{cents} {sign} {octave}");
            }
        }
    }
}

#[test]
fn golden_notes_count_double() {
    // 4 normal beats + 4 golden beats = 4 + 8 = 12 units
    let song = song_from(": 0 4 0 a\n* 4 4 2 b\n");
    let c = chart(&song, 1);
    assert_eq!(c.total_units(), 12);
    assert_eq!(c.golden_units(), 8);
    let only = |golden: bool| {
        perform(&c, move |n| {
            n.filter(|n| n.kind.is_golden() == golden)
                .map(|n| n.midi as f32)
        })
    };
    let no_bonus = ScoringConfig {
        line_bonus: false,
        ..ScoringConfig::default()
    };
    let (_, g) = run(&c, no_bonus, &only(true));
    assert_eq!(
        (g.score.notes, g.score.golden, g.score.total),
        (0, 6667, 6667)
    );
    assert_eq!((g.golden_hit_beats, g.golden_total_beats), (4, 4));
    let (_, n) = run(&c, no_bonus, &only(false));
    assert_eq!(
        (n.score.notes, n.score.golden, n.score.total),
        (3333, 0, 3333)
    );
    // with line bonus: notes are worth 9000
    let (s, g) = run(&c, ScoringConfig::default(), &only(true));
    assert_eq!(g.score.golden, 6000);
    let line = s.line_results()[0];
    // 6000 / (9000 - 2) of the line → 667 bonus, rating round(5.34) = 5
    assert_eq!(line.rating, 5);
    assert_eq!(line.label, LineRating::Good);
    assert_eq!(g.score.line_bonus, 667);
    assert_eq!(g.score.total, 6667);
}

#[test]
fn rap_notes_score_voice_not_pitch() {
    let song = song_from("R 0 4 0 yo\nG 4 4 0 yeah\n");
    let c = chart(&song, 1);
    assert_eq!(c.total_units(), 12);
    // any pitch at all
    let (s, sum) = run(&c, cfg(Difficulty::Hard), &perform(&c, |n| n.map(|_| 47.3)));
    assert_eq!(sum.score.total, 10_000);
    assert_eq!(sum.score.golden, 6000);
    assert!(s.segments().iter().all(|seg| seg.hit));
    // silence
    assert_eq!(
        run(&c, cfg(Difficulty::Easy), &perform(&c, |_| None))
            .1
            .score
            .total,
        0
    );
    // unpitched speech only counts with a level gate
    let loud_unpitched: Vec<_> = perform(&c, |_| None)
        .into_iter()
        .map(|f| SungFrame { level: 0.2, ..f })
        .collect();
    assert_eq!(
        run(&c, ScoringConfig::default(), &loud_unpitched)
            .1
            .score
            .total,
        0
    );
    let gated = ScoringConfig {
        rap_min_level: Some(0.05),
        ..ScoringConfig::default()
    };
    assert_eq!(run(&c, gated, &loud_unpitched).1.score.total, 10_000);
}

#[test]
fn freestyle_notes_are_ignored() {
    let song = song_from(": 0 4 0 a\nF 4 8 3 hum\n- 14\nF 16 4 0 only\n");
    let c = chart(&song, 1);
    assert_eq!(c.total_units(), 4);
    assert_eq!(
        c.lines().len(),
        1,
        "freestyle-only line is not a scored line"
    );
    // perfect on the normal note, garbage during freestyle
    let timing = c.timing();
    let frames: Vec<_> = perform(&c, perfect)
        .into_iter()
        .map(|f| {
            let beat = timing.ms_to_beat(f.t_ms);
            if (4.0..20.0).contains(&beat) {
                SungFrame {
                    midi: Some(50.0),
                    ..f
                }
            } else {
                f
            }
        })
        .collect();
    let (s, sum) = run(&c, ScoringConfig::default(), &frames);
    assert_eq!(sum.score.total, 10_000);
    assert!(
        s.segments()
            .iter()
            .all(|seg| seg.line == 0 && seg.note == 0)
    );
}

#[test]
fn no_scorable_notes_does_not_divide_by_zero() {
    for song in [
        song_from("F 0 4 0 a\nF 4 4 0 b\n"),
        song_from(": 0 0 0 zero\n"),
        song::parse(&common::fixture("broken_no_notes.txt"))
            .song
            .clone_with_bpm(),
    ] {
        let c = chart(&song, 1);
        assert_eq!(c.total_units(), 0);
        let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
        for i in 0..100 {
            s.push(SungFrame {
                t_ms: 1000.0 + 10.0 * f64::from(i),
                midi: Some(60.0),
                level: 0.1,
            });
        }
        assert_eq!(s.score().total, 0);
        let sum = s.finish();
        assert_eq!(sum.score, Default::default());
        assert!(sum.notes_exact == 0.0 && sum.line_bonus_exact == 0.0);
        assert!(s.line_results().is_empty());
    }
}

/// Helper for fixtures without `#BPM`.
trait WithBpm {
    fn clone_with_bpm(self) -> Song;
}
impl WithBpm for Song {
    fn clone_with_bpm(mut self) -> Song {
        self.headers.bpm.get_or_insert(300.0);
        if self.voices.is_empty() {
            self.voices.push(song::Voice {
                number: 1,
                lines: Vec::new(),
            });
        }
        self
    }
}

/// A deliberately imperfect performance so order effects would show.
fn sloppy(chart: &ScoreChart) -> Vec<SungFrame> {
    let mut rng = Lcg(7);
    perform(chart, |n| {
        let r = rng.below(10);
        match (n, r) {
            (_, 0) => None,
            (Some(n), 1..=6) => Some(n.midi as f32 + 0.2),
            (Some(n), _) => Some(n.midi as f32 + 3.0),
            (None, _) => Some(55.0),
        }
    })
}

fn snapshot(s: &Scorer) -> (ScoreSummary, String, String) {
    let mut sum = s.summary();
    sum.frames = Default::default();
    (
        sum,
        format!("{:?}", s.line_results()),
        format!("{:?}", s.segments()),
    )
}

#[test]
fn late_out_of_order_and_duplicate_frames_match_in_order() {
    let song = song::parse(&common::fixture("clean_modern.txt")).song;
    let c = chart(&song, 1);
    let frames = sloppy(&c);
    let (reference, ref_sum) = run(&c, ScoringConfig::default(), &frames);
    assert!(
        ref_sum.score.total > 1000 && ref_sum.score.total < 9000,
        "{ref_sum:?}"
    );

    // Wi-Fi style: 5-frame batches delivered with jitter up to 15 frames
    // (150 ms < 250 ms lateness), shuffled inside, some batches resent.
    let mut rng = Lcg(99);
    let mut batches: Vec<(u64, Vec<SungFrame>)> = frames
        .chunks(5)
        .enumerate()
        .map(|(i, b)| (i as u64 * 5 + rng.below(15), b.to_vec()))
        .collect();
    let resend: Vec<_> = batches
        .iter()
        .step_by(7)
        .cloned()
        .map(|(t, b)| (t + 3, b))
        .collect();
    batches.extend(resend);
    batches.sort_by_key(|(arrival, _)| *arrival);
    let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
    for (_, mut b) in batches {
        b.reverse();
        for f in b {
            assert_eq!(s.push(f), PushOutcome::Accepted);
        }
    }
    s.finish();
    assert_eq!(snapshot(&s), snapshot(&reference));
    assert!(s.stats().duplicates > 0);
    assert_eq!(s.stats().too_late, 0);

    // Fully reversed within a lateness window that covers the whole song.
    let all = ScoringConfig {
        max_lateness_ms: 1e9,
        ..ScoringConfig::default()
    };
    let (ref_all, _) = run(&c, all, &frames);
    let mut rev = frames.clone();
    rev.reverse();
    let (s, _) = run(&c, all, &rev);
    assert_eq!(snapshot(&s), snapshot(&ref_all));
    assert_eq!(snapshot(&s), snapshot(&reference));
}

#[test]
fn frames_beyond_lateness_are_dropped() {
    let song = song_from(": 0 4 0 a\n- 6\n: 8 4 0 b\n");
    let c = chart(&song, 1);
    let frames = perform(&c, perfect);
    let timing = c.timing();
    let (first_note, rest): (Vec<_>, Vec<_>) =
        frames.iter().partition(|f| timing.ms_to_beat(f.t_ms) < 6.0);
    let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
    s.push_all(rest);
    for f in first_note {
        assert_eq!(s.push(f), PushOutcome::TooLate);
    }
    let sum = s.finish();
    assert!(sum.frames.too_late > 0);
    assert_eq!(sum.hit_beats, 4);
    assert_eq!(s.push(frames[0]), PushOutcome::Finished);
    assert_eq!(
        s.push(SungFrame {
            t_ms: f64::NAN,
            midi: None,
            level: 0.0
        }),
        PushOutcome::Finished
    );
}

#[test]
fn latency_offset_is_applied() {
    let song = song::parse(&common::fixture("clean_modern.txt")).song;
    let c = chart(&song, 1);
    // the microphone stamps frames 120 ms after the singer sang
    let late: Vec<_> = perform(&c, perfect)
        .into_iter()
        .map(|f| SungFrame {
            t_ms: f.t_ms + 120.0,
            ..f
        })
        .collect();
    let uncalibrated = run(&c, ScoringConfig::default(), &late).1.score.total;
    assert!(uncalibrated < 9000, "{uncalibrated}");
    let calibrated = ScoringConfig {
        latency_ms: 120.0,
        ..ScoringConfig::default()
    };
    assert_eq!(run(&c, calibrated, &late).1.score.total, 10_000);
    let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
    s.set_latency_ms(120.0);
    s.push_all(late);
    assert_eq!(s.finish().score.total, 10_000);
}

#[test]
fn incremental_results_and_line_popups() {
    let song = song_from(": 0 4 0 a\n: 4 4 2 b\n- 10\n: 12 4 4 c\n: 16 4 5 d\n- 22\n: 24 8 7 e\n");
    let c = chart(&song, 1);
    // sing line 0 perfectly, half of line 1, nothing of line 2
    let frames = perform(&c, |n| match n {
        Some(n) if n.line == 0 || (n.line == 1 && n.note == 0) => Some(n.midi as f32),
        _ => None,
    });
    let timing = c.timing();
    // the microphone stops when the last note ends
    let frames: Vec<_> = frames
        .into_iter()
        .filter(|f| f.t_ms < timing.beat_to_ms(32.0))
        .collect();
    let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
    let mut last_total = 0;
    let mut seen_lines = 0;
    for f in &frames {
        s.push(*f);
        let total = s.score().total;
        assert!(total >= last_total);
        last_total = total;
        let results = s.line_results();
        if results.len() > seen_lines {
            // popups appear once the line is over plus the lateness window
            let r = results[seen_lines];
            let line_end = timing.beat_to_ms(c.lines()[seen_lines].end_beat as f64);
            assert!(f.t_ms >= line_end + 250.0 && f.t_ms < line_end + 250.0 + 60.0);
            assert_eq!(r.total_after, total);
            seen_lines = results.len();
        }
    }
    assert_eq!(seen_lines, 2, "last line decided only by advance_to/finish");
    s.advance_to(timing.beat_to_ms(32.0) + 300.0);
    assert_eq!(s.line_results().len(), 3);
    let sum = s.finish();
    let ratings: Vec<_> = s
        .line_results()
        .iter()
        .map(|r| (r.line, r.rating))
        .collect();
    assert_eq!(ratings, vec![(0, 8), (1, 4), (2, 0)]);
    assert!(s.line_results()[0].is_perfect());
    // 12 of 24 units hit: 9000 * 12 / 24; bonus = 1000/3 * (1 + 1500/2998)
    assert_eq!(sum.score.notes, 4500);
    assert_eq!(sum.score.line_bonus, 500);
    assert_eq!(sum.lines_completed, 3);
    assert_eq!(sum.perfect_lines, 1);
}

#[test]
fn segments_show_folded_sung_pitch() {
    let song = song_from(": 0 4 0 a\n: 4 4 0 b\n: 8 4 0 c\n");
    let c = chart(&song, 1);
    // note a: 13 semitones up (one sharp, octave up); b: a fifth up; c: silent
    let frames = perform(&c, |n| match n.map(|n| n.note) {
        Some(0) => Some(60.0 + 13.0),
        Some(1) => Some(60.0 + 7.0),
        _ => None,
    });
    let (s, _) = run(&c, cfg(Difficulty::Hard), &frames);
    let segs: Vec<_> = s
        .segments()
        .iter()
        .map(|g| (g.note, g.start_beat, g.end_beat, g.midi, g.hit))
        .collect();
    assert_eq!(segs, vec![(0, 0, 4, 61, false), (1, 4, 8, 55, false)]);
    let (s, _) = run(&c, cfg(Difficulty::Medium), &frames);
    let segs: Vec<_> = s
        .segments()
        .iter()
        .map(|g| (g.note, g.midi, g.hit))
        .collect();
    assert_eq!(segs, vec![(0, 60, true), (1, 55, false)]);
}

#[test]
fn provisional_segments_cover_undecided_beats() {
    let song = song_from(": 0 40 0 long\n");
    let c = chart(&song, 1);
    let frames = perform(&c, perfect);
    let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
    let timing = c.timing();
    s.push_all(
        frames
            .iter()
            .copied()
            .filter(|f| timing.ms_to_beat(f.t_ms) < 20.0),
    );
    let decided: i64 = s.segments().iter().map(|g| g.end_beat - g.start_beat).sum();
    let live: i64 = s
        .provisional_segments()
        .iter()
        .map(|g| g.end_beat - g.start_beat)
        .sum();
    assert_eq!(decided + live, 20);
    assert!(
        live >= 4,
        "250 ms at 50 ms per beat is ~5 undecided beats, got {live}"
    );
    assert_eq!(s.segments().len(), 1);
}

#[test]
fn duet_scorers_share_a_chart_per_voice() {
    let song = song::parse(&common::fixture("duet.txt")).song;
    let p1 = chart(&song, 1);
    let p2 = chart(&song, 2);
    let mut singers = [
        Scorer::new(Arc::clone(&p1), cfg(Difficulty::Easy)),
        Scorer::new(Arc::clone(&p1), cfg(Difficulty::Hard)),
        Scorer::new(Arc::clone(&p2), cfg(Difficulty::Medium)),
    ];
    assert_eq!(Arc::strong_count(&p1), 3);
    let f1 = perform(&p1, perfect);
    let f2 = perform(&p2, perfect);
    singers[0].push_all(f1.iter().copied());
    singers[1].push_all(f2.iter().copied()); // singing the wrong part
    singers[2].push_all(f2.iter().copied());
    let totals: Vec<_> = singers.iter_mut().map(|s| s.finish().score.total).collect();
    assert_eq!(totals[0], 10_000);
    assert_eq!(totals[1], 0);
    assert_eq!(totals[2], 10_000);
}

#[test]
fn hz_frames_and_garbage_input() {
    let song = song_from(": 0 4 9 a\n");
    let c = chart(&song, 1);
    let mut s = Scorer::new(Arc::clone(&c), ScoringConfig::default());
    assert_eq!(
        s.push(SungFrame {
            t_ms: f64::INFINITY,
            midi: Some(60.0),
            level: 0.0
        }),
        PushOutcome::Invalid
    );
    s.push(SungFrame {
        t_ms: 1005.0,
        midi: Some(f32::NAN),
        level: 0.0,
    });
    for i in 0..20 {
        s.push(SungFrame::from_hz(
            1003.0 + 10.0 * f64::from(i),
            Some(440.0),
            0.1,
        ));
    }
    let sum = s.finish();
    assert_eq!(sum.frames.invalid, 1);
    assert_eq!(sum.hit_beats, 4);
    assert_eq!(sum.score.total, 10_000);
}
