//! Scoring of sung pitch against one voice of a song, following the
//! UltraStar Deluxe (USDX) model.
//!
//! # Model
//!
//! - A song is worth at most 10 000 points: 9 000 for notes and 1 000 line
//!   bonus (or 10 000 for notes with [`ScoringConfig::line_bonus`] off).
//! - Every beat of a note is worth `factor` units: normal and rap 1, golden
//!   and golden rap 2, freestyle 0. A hit beat earns
//!   `note_points × factor / total_units`.
//! - A pitched beat is hit when the sung pitch, rounded to a semitone and
//!   compared modulo octave, is within the [`Difficulty`] tolerance
//!   (easy ±2, medium ±1, hard ±0). With [`ScoringConfig::tolerance_cents`]
//!   the exact pitch is compared with that limit instead, without rounding.
//!   Rap beats only need voice.
//! - When the last note of a line is decided, the line earns
//!   `1000 / scored_lines × perfection`, where perfection is the line's
//!   points divided by its maximum minus 2 (USDX's small "bonus slack"),
//!   clamped to 0..=1. It also gets a 0..=8 [`LineResult::rating`] for
//!   "Perfect!"-style popups.
//!
//! # Frames and time
//!
//! Frames carry their capture time in song milliseconds (the same clock as
//! [`Timing`](crate::song::Timing): ms from audio start). Scoring uses only
//! that time, never arrival time. Each scorer keeps a *watermark*: the
//! newest frame time seen (or the time given to [`Scorer::advance_to`]).
//! Frames older than `watermark − max_lateness_ms` are rejected as late;
//! everything newer is buffered, so frames may arrive in any order and
//! duplicates (same timestamp) count once. Beats are decided once the
//! watermark has passed them by `max_lateness_ms`.
//!
//! A frame at time `t` belongs to song beat `floor(ms_to_beat(t − latency))`.
//! A beat is hit when at least half of its frames are hits; its displayed
//! pitch is the target (when hit, as USDX snaps hit tones) or the most
//! common sung pitch folded to the octave nearest the target.
//!
//! ```
//! use std::sync::Arc;
//! use ultragecko_core::{scoring::*, song};
//!
//! let parsed = song::parse_str("#TITLE:T\n#ARTIST:A\n#BPM:300\n#GAP:0\n: 0 4 9 la\nE\n");
//! let chart = Arc::new(ScoreChart::from_song(&parsed.song, 1).unwrap());
//! let mut scorer = Scorer::new(chart, ScoringConfig::default());
//! // 50 ms per beat; sing A4 (MIDI 69) for the 4 beats
//! for i in 0..20 {
//!     scorer.push(SungFrame { t_ms: 5.0 + 10.0 * i as f64, midi: Some(69.2), level: 0.1 });
//! }
//! let summary = scorer.finish();
//! assert_eq!(summary.score.total, 10_000);
//! assert_eq!(scorer.line_results()[0].rating, 8);
//! ```

mod chart;

use std::sync::Arc;

pub use chart::{ChartLine, ChartNote, ScoreChart, score_factor};

use crate::song::{NoteKind, semitone_distance_mod_octave};

/// Maximum points of a song (USDX `MAX_SONG_SCORE`).
pub const MAX_SONG_SCORE: u32 = 10_000;
/// Points reserved for the line bonus (USDX `MAX_SONG_LINE_BONUS`).
pub const MAX_SONG_LINE_BONUS: u32 = 1_000;
/// Highest [`LineResult::rating`] (USDX `MAX_LINE_RATING`).
pub const MAX_LINE_RATING: u8 = 8;

/// Pitch tolerance setting.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Difficulty {
    /// ±2 semitones.
    Easy,
    /// ±1 semitone.
    #[default]
    Medium,
    /// Exact semitone.
    Hard,
}

impl Difficulty {
    /// Allowed distance in semitones between rounded sung pitch and target
    /// (USDX: `2 - Ini.Difficulty`).
    pub fn tolerance(self) -> i32 {
        match self {
            Self::Easy => 2,
            Self::Medium => 1,
            Self::Hard => 0,
        }
    }
}

/// Settings of one [`Scorer`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScoringConfig {
    /// Pitch tolerance.
    pub difficulty: Difficulty,
    /// A limit in cents that replaces [`Self::difficulty`]: the sung pitch is not
    /// rounded, it may be this far from the target (octave ignored).
    pub tolerance_cents: Option<f64>,
    /// Reserve [`MAX_SONG_LINE_BONUS`] of the points for the line bonus (as
    /// current USDX always does). When off, notes are worth all 10 000
    /// points and no line bonus is added; line results are still reported.
    pub line_bonus: bool,
    /// How much older than the newest frame seen a frame may be and still
    /// count, in ms. Also how long scoring waits before deciding a beat.
    pub max_lateness_ms: f64,
    /// Microphone input latency in ms (calibration), subtracted from every
    /// frame time: positive when frame timestamps are later than the moment
    /// the singer sang.
    pub latency_ms: f64,
    /// Rap notes count a frame as "voice present" when it has a pitch. If
    /// this is set, a frame whose `level` reaches it counts too (rap is
    /// often spoken and unpitched). `None` by default because background
    /// music picked up by the microphone would also pass a level gate.
    pub rap_min_level: Option<f32>,
}

impl Default for ScoringConfig {
    fn default() -> Self {
        Self {
            difficulty: Difficulty::Medium,
            tolerance_cents: None,
            line_bonus: true,
            max_lateness_ms: 250.0,
            latency_ms: 0.0,
            rap_min_level: None,
        }
    }
}

/// One pitch measurement of a singer, in song time.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SungFrame {
    /// Capture time in ms from audio start (song time), before the latency
    /// offset is applied.
    pub t_ms: f64,
    /// Fractional MIDI note (69.0 = A4), `None` when unvoiced.
    pub midi: Option<f32>,
    /// RMS level of the analysis window, linear full scale (0..=1).
    pub level: f32,
}

impl SungFrame {
    /// Frame from a frequency in Hz (as [`PitchFrame`](crate::pitch::PitchFrame)
    /// gives); non-positive frequencies count as unvoiced.
    pub fn from_hz(t_ms: f64, hz: Option<f32>, level: f32) -> Self {
        Self {
            t_ms,
            midi: hz.filter(|&f| f > 0.0).map(crate::pitch::hz_to_midi),
            level,
        }
    }
}

/// What [`Scorer::push`] did with a frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushOutcome {
    /// Buffered for scoring (it may still turn out to be a duplicate).
    Accepted,
    /// Older than the lateness window: its beat was already decided.
    TooLate,
    /// Time not finite.
    Invalid,
    /// [`Scorer::finish`] was already called.
    Finished,
}

/// Frame counters of a [`Scorer`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FrameStats {
    /// Frames accepted by [`Scorer::push`].
    pub accepted: u64,
    /// Frames rejected as too late.
    pub too_late: u64,
    /// Frames with a non-finite time.
    pub invalid: u64,
    /// Accepted frames dropped because another frame had the same time.
    pub duplicates: u64,
}

/// Points, rounded to integers as USDX does (`TPlayer.UpdateIntScores`):
/// the total is the rounded sum of the exact parts, and the rounded parts
/// are nudged by one so they add up to it. A perfect performance therefore
/// scores exactly 10 000.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Score {
    /// Points from normal and rap notes.
    pub notes: u32,
    /// Points from golden and golden rap notes.
    pub golden: u32,
    /// Line bonus points.
    pub line_bonus: u32,
    /// `notes + golden + line_bonus`.
    pub total: u32,
}

/// Coarse popup label of a [`LineResult::rating`], following USDX's theme
/// texts (`Theme.Sing.LineBonusText`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LineRating {
    /// Ratings 0 and 1.
    Awful,
    /// Rating 2.
    Poor,
    /// Rating 3.
    Bad,
    /// Rating 4.
    NotBad,
    /// Rating 5.
    Good,
    /// Rating 6.
    Great,
    /// Rating 7.
    Awesome,
    /// Rating 8.
    Perfect,
}

impl LineRating {
    /// Label of a 0..=8 rating (larger values count as 8).
    pub fn from_rating(rating: u8) -> Self {
        match rating {
            0 | 1 => Self::Awful,
            2 => Self::Poor,
            3 => Self::Bad,
            4 => Self::NotBad,
            5 => Self::Good,
            6 => Self::Great,
            7 => Self::Awesome,
            _ => Self::Perfect,
        }
    }
}

/// Outcome of one completed line.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LineResult {
    /// Index into [`Voice::lines`](crate::song::Voice::lines).
    pub line: usize,
    /// Score units hit in this line.
    pub hit_units: u64,
    /// Score units of the line.
    pub max_units: u64,
    /// USDX line perfection, 0..=1: line points ÷ (max line points − 2),
    /// clamped.
    pub perfection: f64,
    /// `round(perfection × 8)`, 0..=[`MAX_LINE_RATING`].
    pub rating: u8,
    /// Popup label of `rating`.
    pub label: LineRating,
    /// Line bonus earned (exact; 0 when line bonus is off).
    pub bonus: f64,
    /// Rounded total score right after this line, for the popup.
    pub total_after: u32,
}

impl LineResult {
    /// Whether the line counts as perfect (USDX `LastSentencePerfect`).
    pub fn is_perfect(&self) -> bool {
        self.perfection >= 1.0
    }
}

/// A run of decided beats of one note with the same displayed pitch and hit
/// state: what the UI draws as a sung-note bar on the highway. Beats in
/// which the singer was (mostly) silent have no segment.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct HitSegment {
    /// Index into [`Voice::lines`](crate::song::Voice::lines).
    pub line: usize,
    /// Index into the line's notes.
    pub note: usize,
    /// Note type.
    pub kind: NoteKind,
    /// First beat (inclusive).
    pub start_beat: i64,
    /// End beat (exclusive).
    pub end_beat: i64,
    /// Displayed MIDI pitch: the target when hit (USDX snaps hits),
    /// otherwise the sung pitch folded into the octave nearest the target
    /// (`target - 6 ..= target + 5`). Rap segments show the target.
    pub midi: i32,
    /// Whether these beats were hits.
    pub hit: bool,
}

/// Progress of one note.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NoteResult {
    /// Index into [`Voice::lines`](crate::song::Voice::lines).
    pub line: usize,
    /// Index into the line's notes.
    pub note: usize,
    /// Note type.
    pub kind: NoteKind,
    /// Beats hit so far.
    pub hit_beats: u64,
    /// Beats decided so far.
    pub decided_beats: u64,
    /// Beats of the note.
    pub beats: u64,
}

impl NoteResult {
    /// All beats decided.
    pub fn is_complete(&self) -> bool {
        self.decided_beats == self.beats
    }

    /// Complete and every beat hit (USDX's "perfect note" sparkle).
    pub fn is_perfect(&self) -> bool {
        self.is_complete() && self.hit_beats == self.beats
    }
}

/// Final (or current) breakdown of a performance.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScoreSummary {
    /// Rounded points.
    pub score: Score,
    /// Exact note points (normal + rap) before rounding.
    pub notes_exact: f64,
    /// Exact golden points before rounding.
    pub golden_exact: f64,
    /// Exact line bonus before rounding.
    pub line_bonus_exact: f64,
    /// Beats hit so far, all notes.
    pub hit_beats: u64,
    /// Beats decided so far.
    pub decided_beats: u64,
    /// Scored beats in the chart.
    pub total_beats: u64,
    /// Golden (and golden rap) beats hit.
    pub golden_hit_beats: u64,
    /// Golden (and golden rap) beats in the chart.
    pub golden_total_beats: u64,
    /// Lines completed.
    pub lines_completed: u32,
    /// Lines with scored notes.
    pub lines_total: u32,
    /// Completed lines with perfection 1.
    pub perfect_lines: u32,
    /// Frame counters.
    pub frames: FrameStats,
}

#[derive(Clone, Copy, Debug)]
struct Pending {
    beat: i64,
    t_ms: f64,
    midi: Option<f32>,
    level: f32,
}

/// Incremental scorer for one singer on one voice.
///
/// Feed it frames with [`push`](Self::push) as they arrive and read
/// [`score`](Self::score), [`line_results`](Self::line_results) and
/// [`segments`](Self::segments) every UI frame; all queries are cheap.
/// Call [`advance_to`](Self::advance_to) with the current song time so beats
/// get decided even while the microphone sends nothing, and
/// [`finish`](Self::finish) at the end of the song.
#[derive(Clone, Debug)]
pub struct Scorer {
    chart: Arc<ScoreChart>,
    config: ScoringConfig,
    /// Frames of beats not yet decided.
    pending: Vec<Pending>,
    /// Beats below this are decided.
    horizon_beat: i64,
    watermark_ms: f64,
    finished: bool,
    note_next: Vec<i64>,
    note_hits: Vec<u64>,
    first_open: usize,
    line_remaining: Vec<u32>,
    line_hit_units: Vec<u64>,
    line_results: Vec<LineResult>,
    hit_units: u64,
    hit_golden_units: u64,
    hit_beats: u64,
    golden_hit_beats: u64,
    decided_beats: u64,
    perfection_sum: f64,
    segments: Vec<HitSegment>,
    stats: FrameStats,
}

impl Scorer {
    /// Creates a scorer. Cheap: shares the chart and allocates a few
    /// counters per note and line.
    pub fn new(chart: Arc<ScoreChart>, config: ScoringConfig) -> Self {
        let notes = chart.notes().len();
        Self {
            note_next: chart.notes().iter().map(|n| n.start_beat).collect(),
            note_hits: vec![0; notes],
            line_remaining: chart.lines().iter().map(|l| l.notes).collect(),
            line_hit_units: vec![0; chart.lines().len()],
            chart,
            config,
            pending: Vec::new(),
            horizon_beat: i64::MIN,
            watermark_ms: f64::NEG_INFINITY,
            finished: false,
            first_open: 0,
            line_results: Vec::new(),
            hit_units: 0,
            hit_golden_units: 0,
            hit_beats: 0,
            golden_hit_beats: 0,
            decided_beats: 0,
            perfection_sum: 0.0,
            segments: Vec::new(),
            stats: FrameStats::default(),
        }
    }

    /// The chart being scored.
    pub fn chart(&self) -> &ScoreChart {
        &self.chart
    }

    /// Current settings.
    pub fn config(&self) -> &ScoringConfig {
        &self.config
    }

    /// Changes the latency offset for frames pushed from now on.
    pub fn set_latency_ms(&mut self, latency_ms: f64) {
        if latency_ms.is_finite() {
            self.config.latency_ms = latency_ms;
        }
    }

    /// Changes the lateness window from now on. Beats already decided stay
    /// decided.
    pub fn set_max_lateness_ms(&mut self, ms: f64) {
        if ms.is_finite() && ms >= 0.0 {
            self.config.max_lateness_ms = ms;
        }
    }

    /// Adds one frame. Frames may arrive late (within
    /// [`ScoringConfig::max_lateness_ms`] of the newest one), out of order
    /// or more than once.
    pub fn push(&mut self, frame: SungFrame) -> PushOutcome {
        if self.finished {
            return PushOutcome::Finished;
        }
        let t = frame.t_ms - self.config.latency_ms;
        if !t.is_finite() {
            self.stats.invalid += 1;
            return PushOutcome::Invalid;
        }
        let beat = self.beat_of(t);
        if beat < self.horizon_beat {
            self.stats.too_late += 1;
            return PushOutcome::TooLate;
        }
        self.stats.accepted += 1;
        self.pending.push(Pending {
            beat,
            t_ms: t,
            midi: frame.midi.filter(|m| m.is_finite()),
            level: frame.level,
        });
        self.advance_watermark(t);
        PushOutcome::Accepted
    }

    /// Adds several frames; see [`push`](Self::push).
    pub fn push_all(&mut self, frames: impl IntoIterator<Item = SungFrame>) {
        for f in frames {
            self.push(f);
        }
    }

    /// Tells the scorer that song time `song_ms` has been reached, so beats
    /// older than `song_ms − max_lateness_ms` can be decided even if the
    /// microphone sent nothing. Frames older than that are then rejected,
    /// so pass the song time at which frames are expected to have arrived.
    pub fn advance_to(&mut self, song_ms: f64) {
        if !self.finished && song_ms.is_finite() {
            self.advance_watermark(song_ms);
        }
    }

    /// Decides every remaining beat and returns the final summary. Further
    /// frames are ignored.
    pub fn finish(&mut self) -> ScoreSummary {
        if !self.finished {
            self.decide_until(i64::MAX);
            self.finished = true;
        }
        self.summary()
    }

    /// Whether [`finish`](Self::finish) was called.
    pub fn is_finished(&self) -> bool {
        self.finished
    }

    /// Song time (ms, latency-adjusted) before which every beat is decided.
    pub fn decided_until_ms(&self) -> f64 {
        match self.horizon_beat {
            i64::MIN => f64::NEG_INFINITY,
            i64::MAX => f64::INFINITY,
            b => self.chart.timing().beat_to_ms(b as f64),
        }
    }

    /// Current rounded score.
    pub fn score(&self) -> Score {
        let (n, g, l) = self.exact_points();
        usdx_int_scores(n, g, l)
    }

    /// Results of completed lines, in completion order (time order for
    /// well-formed songs). New results are appended: remember how many you
    /// have shown to spawn popups for the new ones.
    pub fn line_results(&self) -> &[LineResult] {
        &self.line_results
    }

    /// Sung-note bars of decided beats, in the order beats were decided
    /// (time order for songs without overlapping notes). New beats extend
    /// the last segment or append new ones.
    pub fn segments(&self) -> &[HitSegment] {
        &self.segments
    }

    /// Bars for beats that have frames but are not decided yet (the last
    /// `max_lateness_ms` or so), evaluated from the frames received so far.
    /// They may still change. Allocates; meant for drawing the live tip of
    /// the sung line.
    pub fn provisional_segments(&self) -> Vec<HitSegment> {
        let mut frames = self.pending.clone();
        sort_dedup(&mut frames);
        let mut out = Vec::new();
        let Some(max_beat) = frames.last().map(|f| f.beat) else {
            return out;
        };
        let notes = self.chart.notes();
        for (i, note) in notes.iter().enumerate().skip(self.first_open) {
            if note.start_beat > max_beat {
                break;
            }
            let from = self.note_next[i];
            if from >= note.end_beat {
                continue;
            }
            self.eval_range(note, &frames, from, note.end_beat, |seg_beat, eval| {
                if let Some((midi, hit)) = eval {
                    push_segment(&mut out, note, seg_beat, midi, hit);
                }
            });
        }
        out
    }

    /// Per-note progress, in chart order ([`ScoreChart::notes`]).
    pub fn note_results(&self) -> impl Iterator<Item = NoteResult> + '_ {
        self.chart
            .notes()
            .iter()
            .enumerate()
            .map(move |(i, n)| NoteResult {
                line: n.line,
                note: n.note,
                kind: n.kind,
                hit_beats: self.note_hits[i],
                decided_beats: self.note_next[i].abs_diff(n.start_beat),
                beats: n.beats(),
            })
    }

    /// Frame counters.
    pub fn stats(&self) -> FrameStats {
        self.stats
    }

    /// Current breakdown; after [`finish`](Self::finish) the final one.
    pub fn summary(&self) -> ScoreSummary {
        let (n, g, l) = self.exact_points();
        let golden_total_beats = self
            .chart
            .notes()
            .iter()
            .filter(|n| n.kind.is_golden())
            .map(ChartNote::beats)
            .sum();
        ScoreSummary {
            score: usdx_int_scores(n, g, l),
            notes_exact: n,
            golden_exact: g,
            line_bonus_exact: l,
            hit_beats: self.hit_beats,
            decided_beats: self.decided_beats,
            total_beats: self.chart.total_beats(),
            golden_hit_beats: self.golden_hit_beats,
            golden_total_beats,
            lines_completed: self.line_results.len() as u32,
            lines_total: self.chart.lines().len() as u32,
            perfect_lines: self.line_results.iter().filter(|r| r.is_perfect()).count() as u32,
            frames: self.stats,
        }
    }

    // ---- internals ----

    fn note_points(&self) -> f64 {
        if self.config.line_bonus {
            f64::from(MAX_SONG_SCORE - MAX_SONG_LINE_BONUS)
        } else {
            f64::from(MAX_SONG_SCORE)
        }
    }

    /// Exact (notes, golden, line bonus) points.
    fn exact_points(&self) -> (f64, f64, f64) {
        let total = self.chart.total_units();
        if total == 0 {
            return (0.0, 0.0, 0.0);
        }
        let p = self.note_points();
        let t = total as f64;
        let notes = p * self.hit_units as f64 / t;
        let golden = p * self.hit_golden_units as f64 / t;
        let lines = self.chart.lines().len();
        let line = if self.config.line_bonus && lines > 0 {
            // Summing perfections and multiplying once keeps a perfect run
            // at exactly 1000 (USDX adds 1000/n per line in floating point).
            f64::from(MAX_SONG_LINE_BONUS) * self.perfection_sum / lines as f64
        } else {
            0.0
        };
        (notes, golden, line)
    }

    fn beat_of(&self, t_ms: f64) -> i64 {
        // `as` saturates; t is finite here.
        self.chart.timing().ms_to_beat(t_ms).floor() as i64
    }

    fn advance_watermark(&mut self, t_ms: f64) {
        if t_ms <= self.watermark_ms {
            return;
        }
        self.watermark_ms = t_ms;
        let h = self.beat_of(t_ms - self.config.max_lateness_ms);
        if h > self.horizon_beat {
            self.decide_until(h);
        }
    }

    /// Decides all beats below `h`.
    fn decide_until(&mut self, h: i64) {
        if h <= self.horizon_beat {
            return;
        }
        let mut frames = std::mem::take(&mut self.pending);
        self.stats.duplicates += sort_dedup(&mut frames) as u64;
        let chart = Arc::clone(&self.chart);
        let notes = chart.notes();
        let mut i = self.first_open;
        while i < notes.len() && notes[i].start_beat < h {
            let note = &notes[i];
            let from = self.note_next[i];
            let to = note.end_beat.min(h);
            if from < to {
                let mut hits = 0u64;
                let mut segs = std::mem::take(&mut self.segments);
                self.eval_range(note, &frames, from, to, |beat, eval| {
                    if let Some((midi, hit)) = eval {
                        hits += u64::from(hit);
                        push_segment(&mut segs, note, beat, midi, hit);
                    }
                });
                self.segments = segs;
                self.record(i, hits, to.abs_diff(from));
                self.note_next[i] = to;
                if to == note.end_beat {
                    self.note_completed(note.line_slot);
                }
            }
            i += 1;
        }
        while self.first_open < notes.len()
            && self.note_next[self.first_open] >= notes[self.first_open].end_beat
        {
            self.first_open += 1;
        }
        frames.retain(|f| f.beat >= h);
        self.pending = frames;
        self.horizon_beat = h;
    }

    fn record(&mut self, note_ix: usize, hits: u64, decided: u64) {
        let note = &self.chart.notes()[note_ix];
        let units = hits * score_factor(note.kind);
        self.note_hits[note_ix] += hits;
        self.line_hit_units[note.line_slot] += units;
        self.hit_beats += hits;
        self.decided_beats += decided;
        if note.kind.is_golden() {
            self.hit_golden_units += units;
            self.golden_hit_beats += hits;
        } else {
            self.hit_units += units;
        }
    }

    fn note_completed(&mut self, slot: usize) {
        self.line_remaining[slot] -= 1;
        if self.line_remaining[slot] > 0 {
            return;
        }
        let line = &self.chart.lines()[slot];
        let total = self.chart.total_units() as f64;
        let p = self.note_points();
        let max_line = p * line.units as f64 / total;
        let got = p * self.line_hit_units[slot] as f64 / total;
        // USDX: perfection = LineScore / (MaxLineScore - 2), and 1 for lines
        // worth 2 points or less. We use the plain fraction for such tiny
        // lines instead, so silence never earns a bonus.
        let perfection = if max_line <= 2.0 {
            got / max_line
        } else {
            got / (max_line - 2.0)
        }
        .clamp(0.0, 1.0);
        self.perfection_sum += perfection;
        let rating = (perfection * f64::from(MAX_LINE_RATING)).round_ties_even() as u8;
        let bonus = if self.config.line_bonus {
            f64::from(MAX_SONG_LINE_BONUS) * perfection / self.chart.lines().len() as f64
        } else {
            0.0
        };
        let result = LineResult {
            line: line.line,
            hit_units: self.line_hit_units[slot],
            max_units: line.units,
            perfection,
            rating,
            label: LineRating::from_rating(rating),
            bonus,
            total_after: self.score().total,
        };
        self.line_results.push(result);
    }

    /// Evaluates beats `from..to` of `note` from sorted, deduplicated
    /// `frames`, calling `f(beat, Some((display_midi, hit)))` for each beat
    /// that has frames (`None` when the singer was mostly silent).
    fn eval_range(
        &self,
        note: &ChartNote,
        frames: &[Pending],
        from: i64,
        to: i64,
        mut f: impl FnMut(i64, Option<(i32, bool)>),
    ) {
        let start = frames.partition_point(|p| p.beat < from);
        let end = frames.partition_point(|p| p.beat < to);
        let mut rest = &frames[start..end];
        while let Some(first) = rest.first() {
            let n = rest.iter().take_while(|p| p.beat == first.beat).count();
            f(first.beat, self.eval_beat(note, &rest[..n]));
            rest = &rest[n..];
        }
    }

    fn eval_beat(&self, note: &ChartNote, frames: &[Pending]) -> Option<(i32, bool)> {
        let total = frames.len();
        if note.kind.is_rap() {
            let min_level = self.config.rap_min_level;
            let voiced = frames
                .iter()
                .filter(|p| p.midi.is_some() || min_level.is_some_and(|l| p.level >= l))
                .count();
            return (voiced > 0 && voiced * 2 >= total).then_some((note.midi, true));
        }
        let tol = self.config.difficulty.tolerance();
        // Distances (folded to -6..=5) of voiced frames, rounded as USDX
        // rounds the detected tone to a semitone.
        let mut counts = [0usize; 12];
        let mut voiced = 0;
        let mut within = 0;
        let limit = self.config.tolerance_cents.map(|c| c / 100.0);
        for m in frames.iter().filter_map(|p| p.midi) {
            let rounded = m.round().clamp(-1e6, 1e6) as i32;
            let d = semitone_distance_mod_octave(rounded, note.midi);
            counts[(d + 6) as usize] += 1;
            voiced += 1;
            if limit.is_some_and(|l| semitones_apart(m, note.midi) <= l) {
                within += 1;
            }
        }
        let hits: usize = match limit {
            Some(_) => within,
            None => (-tol..=tol).map(|d| counts[(d + 6) as usize]).sum(),
        };
        if hits > 0 && hits * 2 >= total {
            return Some((note.midi, true));
        }
        if voiced == 0 || voiced * 2 < total {
            return None;
        }
        // Most common folded pitch; ties go to the one nearest the target.
        let best = (-6i32..=5)
            .max_by_key(|&d| (counts[(d + 6) as usize], std::cmp::Reverse(d.abs()), -d))
            .unwrap_or(0);
        Some((note.midi + best, false))
    }
}

/// Distance in semitones between an exact pitch and a target, octave ignored
/// (0..=6), to a thousandth: pitches are `f32`, a limit must not depend on
/// their last bits.
fn semitones_apart(midi: f32, target: i32) -> f64 {
    let d = (f64::from(midi) - f64::from(target)).rem_euclid(12.0);
    (d.min(12.0 - d) * 1000.0).round() / 1000.0
}

fn push_segment(segs: &mut Vec<HitSegment>, note: &ChartNote, beat: i64, midi: i32, hit: bool) {
    if let Some(last) = segs.last_mut()
        && last.line == note.line
        && last.note == note.note
        && last.end_beat == beat
        && last.midi == midi
        && last.hit == hit
    {
        last.end_beat = beat + 1;
        return;
    }
    segs.push(HitSegment {
        line: note.line,
        note: note.note,
        kind: note.kind,
        start_beat: beat,
        end_beat: beat.saturating_add(1),
        midi,
        hit,
    });
}

/// Sorts by (beat, time, pitch, level) and removes frames with the same time
/// as the previous one. Returns the number removed.
fn sort_dedup(frames: &mut Vec<Pending>) -> usize {
    let key = |p: &Pending| p.midi.unwrap_or(f32::NEG_INFINITY);
    frames.sort_by(|a, b| {
        a.beat
            .cmp(&b.beat)
            .then(a.t_ms.total_cmp(&b.t_ms))
            .then(key(a).total_cmp(&key(b)))
            .then(a.level.total_cmp(&b.level))
    });
    let before = frames.len();
    frames.dedup_by(|b, a| a.t_ms == b.t_ms);
    before - frames.len()
}

/// USDX `TPlayer.UpdateIntScores`: round the total and each part (Pascal
/// `Round` rounds half to even), then nudge one part by 1 so the parts add
/// up to the total.
fn usdx_int_scores(notes: f64, golden: f64, line: f64) -> Score {
    let r = |x: f64| x.round_ties_even() as i64;
    let total = r(notes + golden + line);
    let (mut n, mut g, mut l) = (r(notes), r(golden), r(line));
    let sum = n + g + l;
    if sum > total {
        if g > 0 {
            g -= 1;
        } else if n > 0 {
            n -= 1;
        } else {
            l -= 1;
        }
    } else if sum < total {
        if n > 0 || g == 0 {
            n += 1;
        } else {
            g += 1;
        }
    }
    let c = |x: i64| x.clamp(0, i64::from(u32::MAX)) as u32;
    Score {
        notes: c(n),
        golden: c(g),
        line_bonus: c(l),
        total: c(total),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn int_scores_sum_to_total() {
        // parts round (half to even) to 6000 + 3000 + 1001 = 10001 > 10000
        let s = usdx_int_scores(5999.5, 2999.5, 1001.0);
        assert_eq!(s.total, 10_000);
        assert_eq!((s.notes, s.golden, s.line_bonus), (6000, 2999, 1001));
        assert_eq!(s.notes + s.golden + s.line_bonus, s.total);
        let s = usdx_int_scores(0.4, 0.4, 0.4);
        assert_eq!(s.total, 1);
        assert_eq!(s.notes + s.golden + s.line_bonus, 1);
        assert_eq!(usdx_int_scores(0.0, 0.0, 0.0), Score::default());
    }

    #[test]
    fn rating_labels() {
        assert_eq!(LineRating::from_rating(0), LineRating::Awful);
        assert_eq!(LineRating::from_rating(5), LineRating::Good);
        assert_eq!(LineRating::from_rating(8), LineRating::Perfect);
    }
}
