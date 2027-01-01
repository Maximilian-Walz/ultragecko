//! wasm-bindgen API for the game UI (`web/app`): parse a song's `.txt`
//! bytes and score sung pitch frames against it locally, on the UI's own
//! song clock.
//!
//! Build with `pnpm --filter @ultragecko/game-wasm build` (see
//! `web/game-wasm/README.md`); the generated `game.d.ts` documents the
//! JavaScript API. Object-valued results use the same `snake_case` field
//! names as the server's JSON (`GET /api/v1/songs/{id}`), so a voice from
//! [`GameSong::voice`] has the shape of the server's `chart.voices[]`.
//!
//! Per-frame queries avoid allocation: score parts are plain number
//! getters, and sung-note segments are flat `Float64Array`s (see
//! [`SegmentField`]) that can be read incrementally or written into a
//! caller-owned buffer.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ultragecko_core::scoring::{
    self, Difficulty, HitSegment, LineRating, ScoreChart, ScoringConfig, SungFrame,
};
use ultragecko_core::song::{self, NoteKind, ParsedSong, Severity, Timing};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &str = r#"
/** Severity of a parser diagnostic. */
export type Severity = "info" | "warning" | "error";
/** Note type, as in the server's chart JSON. */
export type NoteKindName = "normal" | "golden" | "freestyle" | "rap" | "rap_golden";
/** Popup label of a line rating (0..=8). */
export type LineRatingName =
  | "awful" | "poor" | "bad" | "not_bad" | "good" | "great" | "awesome" | "perfect";

/** A problem found while decoding, parsing or validating the song. */
export interface Diagnostic {
  /** 1-based line in the decoded text, if known. */
  line: number | null;
  severity: Severity;
  /** Stable snake_case kind, e.g. "missing_end_marker" (same as the server's). */
  kind: string;
  message: string;
}

/** Header values the game needs. Times in ms (already unit-converted). */
export interface SongInfo {
  title: string | null;
  artist: string | null;
  /** #AUDIO, else #MP3. */
  audio: string | null;
  video: string | null;
  /** "major.minor.patch", or null for unversioned files. */
  format_version: string | null;
  bpm: number | null;
  gap_ms: number | null;
  ms_per_beat: number | null;
  start_ms: number | null;
  end_ms: number | null;
  video_gap_ms: number | null;
  preview_start_ms: number | null;
  medley: { start_ms: number; end_ms: number } | null;
  /** First note start to last note end over all voices. */
  notes_range: { start_ms: number; end_ms: number } | null;
  /** Voice numbers (1..=9), sorted. */
  voices: number[];
  voice_names: Record<string, string>;
}

/** One singer's part; same shape as the server's chart.voices[]. */
export interface VoiceChart {
  number: number;
  name: string | null;
  /** All lines; `lines[i]` is line index `i` of segments and line results. */
  lines: ChartLine[];
}

export interface ChartLine {
  /** First note start beat (null only for a line without notes). */
  start_beat: number | null;
  /** Last note end beat, exclusive. */
  end_beat: number | null;
  start_ms: number | null;
  end_ms: number | null;
  /** Beat of the '-' that ends this line (null for the last line). */
  break_beat: number | null;
  break_ms: number | null;
  text: string;
  notes: ChartNote[];
}

export interface ChartNote {
  kind: NoteKindName;
  start_beat: number;
  duration: number;
  /** UltraStar pitch (semitones relative to C4). */
  pitch: number;
  /** MIDI note (pitch + 60). Many old files use MIDI-like pitches, so this
   *  can exceed 127: place notes relative to the line, not absolutely. */
  midi: number;
  text: string;
  start_ms: number | null;
  end_ms: number | null;
}

/** Scorer settings; every field is optional. */
export interface ScorerConfig {
  /** Pitch tolerance: easy ±2, medium ±1 (default), hard exact semitone. */
  difficulty?: "easy" | "medium" | "hard";
  /** A limit in cents instead of `difficulty`: the exact pitch may be this far off (default null). */
  tolerance_cents?: number | null;
  /** Reserve 1000 of the 10000 points for the line bonus (default true). */
  line_bonus?: boolean;
  /** Microphone latency, subtracted from frame times (default 0). */
  latency_ms?: number;
  /** How late a frame may arrive, and how long beats wait before being decided (default 250). */
  max_lateness_ms?: number;
  /** Count unpitched frames at or above this level as voice for rap notes (default null: off). */
  rap_min_level?: number | null;
}

/** Rounded points; notes + golden + line_bonus = total (max 10000). */
export interface Score {
  notes: number;
  golden: number;
  line_bonus: number;
  total: number;
}

export interface ScoreSummary {
  score: Score;
  notes_exact: number;
  golden_exact: number;
  line_bonus_exact: number;
  hit_beats: number;
  decided_beats: number;
  total_beats: number;
  golden_hit_beats: number;
  golden_total_beats: number;
  lines_completed: number;
  lines_total: number;
  perfect_lines: number;
  frames: { accepted: number; too_late: number; invalid: number; duplicates: number };
}

/** Outcome of one completed line. */
export interface LineResult {
  /** Index into VoiceChart.lines. */
  line: number;
  hit_units: number;
  max_units: number;
  /** 0..=1. */
  perfection: number;
  /** 0..=8. */
  rating: number;
  label: LineRatingName;
  /** Line bonus earned (exact). */
  bonus: number;
  /** Rounded total right after this line. */
  total_after: number;
}
"#;

/// Layout of one sung-note segment in the flat `Float64Array`s returned by
/// [`Scorer::segments_since`], [`Scorer::write_segments`] and
/// [`Scorer::provisional_segments`]: segment `i` occupies
/// `[i * Stride, (i + 1) * Stride)`, field `f` is at `i * Stride + f`.
#[wasm_bindgen]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SegmentField {
    /// Line index (into `VoiceChart.lines`).
    Line = 0,
    /// Note index within the line.
    Note = 1,
    /// A [`NoteKindCode`].
    Kind = 2,
    /// First beat (inclusive).
    StartBeat = 3,
    /// End beat (exclusive).
    EndBeat = 4,
    /// Song time of `StartBeat` in ms.
    StartMs = 5,
    /// Song time of `EndBeat` in ms.
    EndMs = 6,
    /// Displayed MIDI pitch: the target when hit, else the sung pitch
    /// folded into the octave nearest the target.
    Midi = 7,
    /// 1 when these beats were hits, else 0.
    Hit = 8,
    /// Numbers per segment.
    Stride = 9,
}

const STRIDE: usize = SegmentField::Stride as usize;

/// Numeric note kind used in segment arrays.
#[wasm_bindgen]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoteKindCode {
    Normal = 0,
    Golden = 1,
    Freestyle = 2,
    Rap = 3,
    RapGolden = 4,
}

impl From<NoteKind> for NoteKindCode {
    fn from(k: NoteKind) -> Self {
        match k {
            NoteKind::Normal => Self::Normal,
            NoteKind::Golden => Self::Golden,
            NoteKind::Freestyle => Self::Freestyle,
            NoteKind::Rap => Self::Rap,
            NoteKind::RapGolden => Self::RapGolden,
        }
    }
}

/// What [`Scorer::push`] did with a frame.
#[wasm_bindgen]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushOutcome {
    /// Buffered for scoring.
    Accepted = 0,
    /// Older than the lateness window; its beat was already decided.
    TooLate = 1,
    /// Time not finite.
    Invalid = 2,
    /// `finish()` was already called.
    Finished = 3,
}

impl From<scoring::PushOutcome> for PushOutcome {
    fn from(o: scoring::PushOutcome) -> Self {
        match o {
            scoring::PushOutcome::Accepted => Self::Accepted,
            scoring::PushOutcome::TooLate => Self::TooLate,
            scoring::PushOutcome::Invalid => Self::Invalid,
            scoring::PushOutcome::Finished => Self::Finished,
        }
    }
}

/// Fractional MIDI note of a frequency in Hz (69 = A4 = 440 Hz); NaN for
/// non-positive or non-finite input.
#[wasm_bindgen(js_name = hzToMidi)]
pub fn hz_to_midi(hz: f32) -> f64 {
    if hz.is_finite() && hz > 0.0 {
        f64::from(ultragecko_core::pitch::hz_to_midi(hz))
    } else {
        f64::NAN
    }
}

fn kind_name(k: NoteKind) -> &'static str {
    match k {
        NoteKind::Normal => "normal",
        NoteKind::Golden => "golden",
        NoteKind::Freestyle => "freestyle",
        NoteKind::Rap => "rap",
        NoteKind::RapGolden => "rap_golden",
    }
}

fn rating_name(r: LineRating) -> &'static str {
    match r {
        LineRating::Awful => "awful",
        LineRating::Poor => "poor",
        LineRating::Bad => "bad",
        LineRating::NotBad => "not_bad",
        LineRating::Good => "good",
        LineRating::Great => "great",
        LineRating::Awesome => "awesome",
        LineRating::Perfect => "perfect",
    }
}

fn severity_name(s: Severity) -> &'static str {
    s.as_str()
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    value
        .serialize(&serde_wasm_bindgen::Serializer::json_compatible())
        .map_err(|e| JsError::new(&e.to_string()))
}

// ------------------------------------------------------------ JSON mirrors

#[derive(Serialize)]
struct DiagnosticJs<'a> {
    line: Option<usize>,
    severity: &'static str,
    kind: &'static str,
    message: &'a str,
}

#[derive(Serialize)]
struct RangeJs {
    start_ms: f64,
    end_ms: f64,
}

impl From<song::TimeRange> for RangeJs {
    fn from(r: song::TimeRange) -> Self {
        Self {
            start_ms: r.start_ms,
            end_ms: r.end_ms,
        }
    }
}

#[derive(Serialize)]
struct SongInfoJs<'a> {
    title: Option<&'a str>,
    artist: Option<&'a str>,
    audio: Option<&'a str>,
    video: Option<&'a str>,
    format_version: Option<String>,
    bpm: Option<f64>,
    gap_ms: Option<f64>,
    ms_per_beat: Option<f64>,
    start_ms: Option<f64>,
    end_ms: Option<f64>,
    video_gap_ms: Option<f64>,
    preview_start_ms: Option<f64>,
    medley: Option<RangeJs>,
    notes_range: Option<RangeJs>,
    voices: Vec<u8>,
    voice_names: std::collections::BTreeMap<String, &'a str>,
}

#[derive(Serialize)]
struct NoteJs<'a> {
    kind: &'static str,
    start_beat: i64,
    duration: i64,
    pitch: i32,
    midi: i32,
    text: &'a str,
    start_ms: Option<f64>,
    end_ms: Option<f64>,
}

#[derive(Serialize)]
struct LineJs<'a> {
    start_beat: Option<i64>,
    end_beat: Option<i64>,
    start_ms: Option<f64>,
    end_ms: Option<f64>,
    break_beat: Option<i64>,
    break_ms: Option<f64>,
    text: String,
    notes: Vec<NoteJs<'a>>,
}

#[derive(Serialize)]
struct VoiceJs<'a> {
    number: u8,
    name: Option<&'a str>,
    lines: Vec<LineJs<'a>>,
}

#[derive(Serialize)]
struct ScoreJs {
    notes: u32,
    golden: u32,
    line_bonus: u32,
    total: u32,
}

impl From<scoring::Score> for ScoreJs {
    fn from(s: scoring::Score) -> Self {
        Self {
            notes: s.notes,
            golden: s.golden,
            line_bonus: s.line_bonus,
            total: s.total,
        }
    }
}

#[derive(Serialize)]
struct FramesJs {
    accepted: f64,
    too_late: f64,
    invalid: f64,
    duplicates: f64,
}

#[derive(Serialize)]
struct SummaryJs {
    score: ScoreJs,
    notes_exact: f64,
    golden_exact: f64,
    line_bonus_exact: f64,
    hit_beats: f64,
    decided_beats: f64,
    total_beats: f64,
    golden_hit_beats: f64,
    golden_total_beats: f64,
    lines_completed: u32,
    lines_total: u32,
    perfect_lines: u32,
    frames: FramesJs,
}

impl From<scoring::ScoreSummary> for SummaryJs {
    fn from(s: scoring::ScoreSummary) -> Self {
        Self {
            score: s.score.into(),
            notes_exact: s.notes_exact,
            golden_exact: s.golden_exact,
            line_bonus_exact: s.line_bonus_exact,
            hit_beats: s.hit_beats as f64,
            decided_beats: s.decided_beats as f64,
            total_beats: s.total_beats as f64,
            golden_hit_beats: s.golden_hit_beats as f64,
            golden_total_beats: s.golden_total_beats as f64,
            lines_completed: s.lines_completed,
            lines_total: s.lines_total,
            perfect_lines: s.perfect_lines,
            frames: FramesJs {
                accepted: s.frames.accepted as f64,
                too_late: s.frames.too_late as f64,
                invalid: s.frames.invalid as f64,
                duplicates: s.frames.duplicates as f64,
            },
        }
    }
}

#[derive(Serialize)]
struct LineResultJs {
    line: usize,
    hit_units: f64,
    max_units: f64,
    perfection: f64,
    rating: u8,
    label: &'static str,
    bonus: f64,
    total_after: u32,
}

impl From<&scoring::LineResult> for LineResultJs {
    fn from(r: &scoring::LineResult) -> Self {
        Self {
            line: r.line,
            hit_units: r.hit_units as f64,
            max_units: r.max_units as f64,
            perfection: r.perfection,
            rating: r.rating,
            label: rating_name(r.label),
            bonus: r.bonus,
            total_after: r.total_after,
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ConfigJs {
    difficulty: Option<String>,
    tolerance_cents: Option<f64>,
    line_bonus: Option<bool>,
    latency_ms: Option<f64>,
    max_lateness_ms: Option<f64>,
    rap_min_level: Option<f32>,
}

impl ConfigJs {
    const FIELDS: [&str; 6] = [
        "difficulty",
        "tolerance_cents",
        "line_bonus",
        "latency_ms",
        "max_lateness_ms",
        "rap_min_level",
    ];

    /// Reads a JS config object, rejecting unknown keys (such as camelCase
    /// spellings) that would otherwise be ignored silently.
    fn from_js(value: JsValue) -> Result<Self, String> {
        if let Some(obj) = value.dyn_ref::<js_sys::Object>() {
            for key in js_sys::Object::keys(obj).iter() {
                let key = key.as_string().unwrap_or_default();
                if !Self::FIELDS.contains(&key.as_str()) {
                    return Err(format!(
                        "invalid scorer config: unknown field {key:?} (expected one of {})",
                        Self::FIELDS.join(", ")
                    ));
                }
            }
        }
        serde_wasm_bindgen::from_value(value).map_err(|e| format!("invalid scorer config: {e}"))
    }

    fn into_config(self) -> Result<ScoringConfig, String> {
        let mut c = ScoringConfig::default();
        if let Some(d) = self.difficulty {
            c.difficulty = match d.as_str() {
                "easy" => Difficulty::Easy,
                "medium" => Difficulty::Medium,
                "hard" => Difficulty::Hard,
                other => return Err(format!("unknown difficulty {other:?}")),
            };
        }
        if let Some(t) = self.tolerance_cents {
            if !(t.is_finite() && t > 0.0) {
                return Err("tolerance_cents must be a finite number > 0".into());
            }
            c.tolerance_cents = Some(t);
        }
        if let Some(b) = self.line_bonus {
            c.line_bonus = b;
        }
        if let Some(l) = self.latency_ms {
            if !l.is_finite() {
                return Err("latency_ms must be finite".into());
            }
            c.latency_ms = l;
        }
        if let Some(m) = self.max_lateness_ms {
            if !(m.is_finite() && m >= 0.0) {
                return Err("max_lateness_ms must be a finite number >= 0".into());
            }
            c.max_lateness_ms = m;
        }
        c.rap_min_level = self.rap_min_level.filter(|l| l.is_finite());
        Ok(c)
    }
}

// --------------------------------------------------------------- GameSong

/// A parsed song plus one score chart per voice. Create it once per song
/// with [`GameSong::parse`] and share it between all scorers.
#[wasm_bindgen]
pub struct GameSong {
    parsed: ParsedSong,
    text: String,
    timing: Option<Timing>,
    charts: Vec<(u8, Arc<ScoreChart>)>,
}

#[wasm_bindgen]
impl GameSong {
    /// Parses the raw bytes of a `.txt` song file (any encoding the
    /// library accepts). Never throws: problems are in
    /// [`diagnostics`](Self::diagnostics) and
    /// [`playable`](Self::playable).
    pub fn parse(bytes: &[u8]) -> GameSong {
        let (parsed, text) = song::parse_decoded(bytes);
        let timing = parsed.song.timing();
        let charts = parsed
            .song
            .voices
            .iter()
            .filter_map(|v| {
                ScoreChart::from_song(&parsed.song, v.number).map(|c| (v.number, Arc::new(c)))
            })
            .collect();
        GameSong {
            parsed,
            text,
            timing,
            charts,
        }
    }

    /// `true` when no diagnostic is an error.
    #[wasm_bindgen(getter)]
    pub fn playable(&self) -> bool {
        self.parsed.is_playable()
    }

    /// Whether `#BPM` is valid, so beats can be converted to time and
    /// scorers can be created.
    #[wasm_bindgen(getter, js_name = hasTiming)]
    pub fn has_timing(&self) -> bool {
        self.timing.is_some()
    }

    /// Whether the song has more than one voice.
    #[wasm_bindgen(getter, js_name = isDuet)]
    pub fn is_duet(&self) -> bool {
        self.parsed.song.is_duet()
    }

    /// Voice numbers (1..=9), sorted.
    #[wasm_bindgen(getter, js_name = voiceNumbers)]
    pub fn voice_numbers(&self) -> Vec<u8> {
        self.parsed.song.voices.iter().map(|v| v.number).collect()
    }

    /// The decoded text of the file (line numbers of diagnostics refer to it).
    #[wasm_bindgen(getter)]
    pub fn text(&self) -> String {
        self.text.clone()
    }

    /// Decoding, parsing and validation diagnostics.
    #[wasm_bindgen(unchecked_return_type = "Diagnostic[]")]
    pub fn diagnostics(&self) -> Result<JsValue, JsError> {
        let list: Vec<DiagnosticJs<'_>> = self
            .parsed
            .diagnostics
            .iter()
            .map(|d| DiagnosticJs {
                line: d.line,
                severity: severity_name(d.severity),
                kind: d.kind.as_str(),
                message: &d.message,
            })
            .collect();
        to_js(&list)
    }

    /// Header values and song-level times.
    #[wasm_bindgen(unchecked_return_type = "SongInfo")]
    pub fn info(&self) -> Result<JsValue, JsError> {
        let s = &self.parsed.song;
        let h = &s.headers;
        let info = SongInfoJs {
            title: h.title.as_deref(),
            artist: h.artist.as_deref(),
            audio: h.audio_file(),
            video: h.video.as_deref(),
            format_version: h.version.map(|v| v.to_string()),
            bpm: h.bpm,
            gap_ms: self.timing.map(|t| t.gap_ms()),
            ms_per_beat: self.timing.map(|t| t.ms_per_beat()),
            start_ms: s.start_ms(),
            end_ms: s.end_ms(),
            video_gap_ms: s.video_gap_ms(),
            preview_start_ms: s.preview_start_ms(),
            medley: s.medley_range_ms().map(Into::into),
            notes_range: s.notes_range_ms().map(Into::into),
            voices: self.voice_numbers(),
            voice_names: h
                .voice_names
                .iter()
                .map(|(n, name)| (n.to_string(), name.as_str()))
                .collect(),
        };
        to_js(&info)
    }

    /// The notes and lines of voice `number` with times, in the shape of
    /// the server's `chart.voices[]`. Throws if there is no such voice.
    #[wasm_bindgen(unchecked_return_type = "VoiceChart")]
    pub fn voice(&self, number: u8) -> Result<JsValue, JsError> {
        let s = &self.parsed.song;
        let v = s
            .voice(number)
            .ok_or_else(|| JsError::new(&format!("the song has no voice {number}")))?;
        let t = self.timing;
        let ms = |beat: i64| t.map(|t| t.beat_to_ms(beat as f64));
        let voice = VoiceJs {
            number,
            name: s.voice_name(number),
            lines: v
                .lines
                .iter()
                .map(|l| LineJs {
                    start_beat: l.start_beat(),
                    end_beat: l.end_beat(),
                    start_ms: l.start_beat().and_then(ms),
                    end_ms: l.end_beat().and_then(ms),
                    break_beat: l.break_beat,
                    break_ms: l.break_beat.and_then(ms),
                    text: l.text(),
                    notes: l
                        .notes
                        .iter()
                        .map(|n| NoteJs {
                            kind: kind_name(n.kind),
                            start_beat: n.start_beat,
                            duration: n.duration,
                            pitch: n.pitch,
                            midi: n.midi_note(),
                            text: &n.text,
                            start_ms: ms(n.start_beat),
                            end_ms: ms(n.end_beat()),
                        })
                        .collect(),
                })
                .collect(),
        };
        to_js(&voice)
    }

    /// Song time in ms of a (fractional) beat; NaN without timing.
    #[wasm_bindgen(js_name = beatToMs)]
    pub fn beat_to_ms(&self, beat: f64) -> f64 {
        self.timing.map_or(f64::NAN, |t| t.beat_to_ms(beat))
    }

    /// Fractional beat at song time `ms`; NaN without timing.
    #[wasm_bindgen(js_name = msToBeat)]
    pub fn ms_to_beat(&self, ms: f64) -> f64 {
        self.timing.map_or(f64::NAN, |t| t.ms_to_beat(ms))
    }
}

impl GameSong {
    fn chart(&self, voice: u8) -> Result<Arc<ScoreChart>, String> {
        if self.timing.is_none() {
            return Err("the song has no valid #BPM; it cannot be scored".into());
        }
        self.charts
            .iter()
            .find(|(n, _)| *n == voice)
            .map(|(_, c)| Arc::clone(c))
            .ok_or_else(|| format!("the song has no voice {voice}"))
    }
}

// ----------------------------------------------------------------- Scorer

#[wasm_bindgen]
extern "C" {
    /// A `ScorerConfig` object (typed in the custom TypeScript section).
    #[wasm_bindgen(typescript_type = "ScorerConfig")]
    pub type ScorerConfigJs;
}

/// Scores one singer on one voice. Feed it pitch frames in song time
/// (ms from audio start, the clock of the audio element) as they arrive,
/// call [`advance_to`](Self::advance_to) every animation frame with the
/// current song time, read the incremental getters, and call
/// [`finish`](Self::finish) at the end.
#[wasm_bindgen]
pub struct Scorer {
    inner: scoring::Scorer,
    timing: Timing,
}

#[wasm_bindgen]
impl Scorer {
    /// Creates a scorer for voice `voice` (1 for solo songs) of `song`.
    /// `config` may be omitted. Throws if the song has no valid timing, no
    /// such voice, or the config is invalid.
    #[wasm_bindgen(constructor)]
    pub fn new(
        song: &GameSong,
        voice: u8,
        config: Option<ScorerConfigJs>,
    ) -> Result<Scorer, JsError> {
        let cfg = match config
            .map(JsValue::from)
            .filter(|c| !c.is_undefined() && !c.is_null())
        {
            None => ConfigJs::default(),
            Some(c) => ConfigJs::from_js(c).map_err(|e| JsError::new(&e))?,
        };
        let cfg = cfg.into_config().map_err(|e| JsError::new(&e))?;
        Self::create(song, voice, cfg).map_err(|e| JsError::new(&e))
    }

    /// Adds one frame: capture time in song ms, fractional MIDI note (NaN
    /// when unvoiced) and RMS level 0..=1.
    pub fn push(&mut self, t_ms: f64, midi: f64, level: f32) -> PushOutcome {
        self.inner.push(frame(t_ms, midi, level)).into()
    }

    /// Like [`push`](Self::push) but with a frequency in Hz (NaN or ≤ 0 = unvoiced).
    #[wasm_bindgen(js_name = pushHz)]
    pub fn push_hz(&mut self, t_ms: f64, hz: f32, level: f32) -> PushOutcome {
        let hz = (hz.is_finite() && hz > 0.0).then_some(hz);
        self.inner.push(SungFrame::from_hz(t_ms, hz, level)).into()
    }

    /// Adds many frames from a flat array `[t_ms, midi, level, t_ms, midi,
    /// level, …]` (midi NaN = unvoiced). A trailing incomplete triple is
    /// ignored. Returns how many frames were accepted.
    #[wasm_bindgen(js_name = pushBatch)]
    pub fn push_batch(&mut self, frames: &[f64]) -> u32 {
        let mut accepted = 0;
        for &[t, midi, level] in frames.as_chunks::<3>().0 {
            let out = self.inner.push(frame(t, midi, level as f32));
            if out == scoring::PushOutcome::Accepted {
                accepted += 1;
            }
        }
        accepted
    }

    /// Declares that song time `ms` has been reached, so beats older than
    /// `ms - max_lateness_ms` are decided even without frames. Call it every
    /// animation frame with the audio clock.
    #[wasm_bindgen(js_name = advanceTo)]
    pub fn advance_to(&mut self, ms: f64) {
        self.inner.advance_to(ms);
    }

    /// Decides all remaining beats and returns the final summary. Later
    /// pushes return `PushOutcome.Finished`.
    #[wasm_bindgen(unchecked_return_type = "ScoreSummary")]
    pub fn finish(&mut self) -> Result<JsValue, JsError> {
        to_js(&SummaryJs::from(self.inner.finish()))
    }

    /// The current breakdown (the final one after `finish()`).
    #[wasm_bindgen(unchecked_return_type = "ScoreSummary")]
    pub fn summary(&self) -> Result<JsValue, JsError> {
        to_js(&SummaryJs::from(self.inner.summary()))
    }

    /// Current rounded score as an object. For per-frame display prefer the
    /// allocation-free getters `total`, `notesPoints`, `goldenPoints`,
    /// `lineBonusPoints`.
    #[wasm_bindgen(unchecked_return_type = "Score")]
    pub fn score(&self) -> Result<JsValue, JsError> {
        to_js(&ScoreJs::from(self.inner.score()))
    }

    /// Current rounded total, 0..=10000.
    #[wasm_bindgen(getter)]
    pub fn total(&self) -> u32 {
        self.inner.score().total
    }

    /// Rounded points from normal and rap notes.
    #[wasm_bindgen(getter, js_name = notesPoints)]
    pub fn notes_points(&self) -> u32 {
        self.inner.score().notes
    }

    /// Rounded points from golden notes.
    #[wasm_bindgen(getter, js_name = goldenPoints)]
    pub fn golden_points(&self) -> u32 {
        self.inner.score().golden
    }

    /// Rounded line bonus points.
    #[wasm_bindgen(getter, js_name = lineBonusPoints)]
    pub fn line_bonus_points(&self) -> u32 {
        self.inner.score().line_bonus
    }

    /// Whether `finish()` was called.
    #[wasm_bindgen(getter, js_name = isFinished)]
    pub fn is_finished(&self) -> bool {
        self.inner.is_finished()
    }

    /// Song time (ms, latency-adjusted) before which every beat is decided;
    /// -Infinity before the first decision.
    #[wasm_bindgen(getter, js_name = decidedUntilMs)]
    pub fn decided_until_ms(&self) -> f64 {
        self.inner.decided_until_ms()
    }

    /// Changes the latency offset for frames pushed from now on.
    #[wasm_bindgen(js_name = setLatencyMs)]
    pub fn set_latency_ms(&mut self, ms: f64) {
        self.inner.set_latency_ms(ms);
    }

    /// Changes the lateness window from now on.
    #[wasm_bindgen(js_name = setMaxLatenessMs)]
    pub fn set_max_lateness_ms(&mut self, ms: f64) {
        self.inner.set_max_lateness_ms(ms);
    }

    /// Number of completed lines so far. Results are only ever appended.
    #[wasm_bindgen(getter, js_name = lineResultCount)]
    pub fn line_result_count(&self) -> u32 {
        self.inner.line_results().len() as u32
    }

    /// Results of completed lines from index `from` on (pass the count you
    /// have already shown; usually returns an empty array).
    #[wasm_bindgen(js_name = lineResultsSince, unchecked_return_type = "LineResult[]")]
    pub fn line_results_since(&self, from: u32) -> Result<JsValue, JsError> {
        let all = self.inner.line_results();
        let from = (from as usize).min(all.len());
        let list: Vec<LineResultJs> = all[from..].iter().map(Into::into).collect();
        to_js(&list)
    }

    /// Number of decided sung-note segments. Segments are appended, and the
    /// last one may still grow (new beats extend it), so after reading up
    /// to `n` segments re-read from `n - 1`.
    #[wasm_bindgen(getter, js_name = segmentCount)]
    pub fn segment_count(&self) -> u32 {
        self.inner.segments().len() as u32
    }

    /// Decided segments from index `from` on, flat (see `SegmentField`).
    #[wasm_bindgen(js_name = segmentsSince)]
    pub fn segments_since(&self, from: u32) -> Vec<f64> {
        let all = self.inner.segments();
        let from = (from as usize).min(all.len());
        let mut out = vec![0.0; (all.len() - from) * STRIDE];
        self.fill(&all[from..], &mut out);
        out
    }

    /// Writes decided segments from index `from` on into `out` (a
    /// caller-owned `Float64Array`, reused across frames), as many as fit.
    /// Returns the number of segments written. Allocation-free on the JS side.
    #[wasm_bindgen(js_name = writeSegments)]
    pub fn write_segments(&self, from: u32, out: &mut [f64]) -> u32 {
        let all = self.inner.segments();
        let from = (from as usize).min(all.len());
        let n = (all.len() - from).min(out.len() / STRIDE);
        self.fill(&all[from..from + n], out);
        n as u32
    }

    /// Segments for beats that have frames but are not decided yet (the
    /// live tip of the sung line, roughly the last `max_lateness_ms`). They
    /// may still change; redraw them every frame. Flat, see `SegmentField`.
    #[wasm_bindgen(js_name = provisionalSegments)]
    pub fn provisional_segments(&self) -> Vec<f64> {
        let segs = self.inner.provisional_segments();
        let mut out = vec![0.0; segs.len() * STRIDE];
        self.fill(&segs, &mut out);
        out
    }
}

fn frame(t_ms: f64, midi: f64, level: f32) -> SungFrame {
    SungFrame {
        t_ms,
        midi: midi.is_finite().then_some(midi as f32),
        level,
    }
}

impl Scorer {
    fn create(song: &GameSong, voice: u8, config: ScoringConfig) -> Result<Scorer, String> {
        let chart = song.chart(voice)?;
        let timing = chart.timing();
        Ok(Scorer {
            inner: scoring::Scorer::new(chart, config),
            timing,
        })
    }

    fn fill(&self, segs: &[HitSegment], out: &mut [f64]) {
        for (s, o) in segs.iter().zip(out.as_chunks_mut::<STRIDE>().0) {
            o[SegmentField::Line as usize] = s.line as f64;
            o[SegmentField::Note as usize] = s.note as f64;
            o[SegmentField::Kind as usize] = NoteKindCode::from(s.kind) as u8 as f64;
            o[SegmentField::StartBeat as usize] = s.start_beat as f64;
            o[SegmentField::EndBeat as usize] = s.end_beat as f64;
            o[SegmentField::StartMs as usize] = self.timing.beat_to_ms(s.start_beat as f64);
            o[SegmentField::EndMs as usize] = self.timing.beat_to_ms(s.end_beat as f64);
            o[SegmentField::Midi as usize] = f64::from(s.midi);
            o[SegmentField::Hit as usize] = if s.hit { 1.0 } else { 0.0 };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SONG: &[u8] =
        b"#TITLE:T\n#ARTIST:A\n#MP3:a.mp3\n#BPM:300\n#GAP:0\n: 0 4 9 la\n- 6\n* 8 4 11 li\nE\n";

    fn perfect(scorer: &mut Scorer) {
        // 50 ms per beat: A4 for beats 0..4, B4 for beats 8..12
        let mut frames = Vec::new();
        let mut t = 0.0;
        while t < 650.0 {
            let midi = if t < 200.0 {
                69.2
            } else if (400.0..600.0).contains(&t) {
                71.1
            } else {
                f64::NAN
            };
            frames.extend([t + 2.0, midi, 0.1]);
            t += 10.0;
        }
        frames.push(1.0); // incomplete triple: ignored
        assert_eq!(scorer.push_batch(&frames), 65);
    }

    #[test]
    fn perfect_and_segments() {
        let song = GameSong::parse(SONG);
        assert!(song.playable() && song.has_timing());
        assert_eq!(song.voice_numbers(), [1]);
        let mut s = Scorer::create(&song, 1, ScoringConfig::default()).unwrap();
        perfect(&mut s);
        s.advance_to(10_000.0);
        assert_eq!(s.total(), 10_000);
        assert_eq!(s.line_result_count(), 2);
        assert_eq!(s.segment_count(), 2);
        let segs = s.segments_since(0);
        assert_eq!(segs.len(), 2 * STRIDE);
        assert_eq!(
            &segs[..STRIDE],
            &[0.0, 0.0, 0.0, 0.0, 4.0, 0.0, 200.0, 69.0, 1.0]
        );
        assert_eq!(segs[STRIDE + SegmentField::Kind as usize], 1.0);
        assert_eq!(s.segments_since(1), &segs[STRIDE..]);
        assert!(s.segments_since(99).is_empty());
        let mut buf = [0.0; STRIDE + 3];
        assert_eq!(s.write_segments(1, &mut buf), 1);
        assert_eq!(&buf[..STRIDE], &segs[STRIDE..]);
        assert!(s.provisional_segments().is_empty());
        assert_eq!(s.inner.finish().score.total, 10_000);
        assert_eq!(s.push(1.0, 69.0, 0.1), PushOutcome::Finished);
    }

    #[test]
    fn silence_scores_zero_and_errors_are_reported() {
        let song = GameSong::parse(SONG);
        let mut s = Scorer::create(&song, 1, ScoringConfig::default()).unwrap();
        assert_eq!(s.push(f64::NAN, 69.0, 0.1), PushOutcome::Invalid);
        assert_eq!(s.push(5.0, f64::NAN, 0.0), PushOutcome::Accepted);
        assert_eq!(s.push_hz(15.0, f32::NAN, 0.0), PushOutcome::Accepted);
        assert_eq!(s.inner.finish().score.total, 0);
        assert!(Scorer::create(&song, 2, ScoringConfig::default()).is_err());
        let no_bpm = GameSong::parse(b"#TITLE:T\n#ARTIST:A\n#MP3:a\n: 0 4 0 a\nE\n");
        assert!(!no_bpm.playable());
        assert!(Scorer::create(&no_bpm, 1, ScoringConfig::default()).is_err());
        assert!(hz_to_midi(-1.0).is_nan());
        assert!((hz_to_midi(440.0) - 69.0).abs() < 1e-4);
    }

    #[test]
    fn config_parsing() {
        let c = ConfigJs {
            difficulty: Some("hard".into()),
            tolerance_cents: Some(75.0),
            line_bonus: Some(false),
            latency_ms: Some(40.0),
            max_lateness_ms: Some(100.0),
            rap_min_level: Some(0.05),
        }
        .into_config()
        .unwrap();
        assert_eq!(c.difficulty, Difficulty::Hard);
        assert_eq!(c.tolerance_cents, Some(75.0));
        assert!(!c.line_bonus);
        assert_eq!((c.latency_ms, c.max_lateness_ms), (40.0, 100.0));
        assert_eq!(c.rap_min_level, Some(0.05));
        let bad = |c: ConfigJs| c.into_config().is_err();
        assert!(bad(ConfigJs {
            difficulty: Some("insane".into()),
            ..Default::default()
        }));
        assert!(bad(ConfigJs {
            tolerance_cents: Some(0.0),
            ..Default::default()
        }));
        assert!(bad(ConfigJs {
            max_lateness_ms: Some(-1.0),
            ..Default::default()
        }));
        assert!(bad(ConfigJs {
            latency_ms: Some(f64::INFINITY),
            ..Default::default()
        }));
    }
}
