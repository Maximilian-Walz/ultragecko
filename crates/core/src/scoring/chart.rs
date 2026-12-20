//! The immutable, shareable part of scoring: which beats of one voice score
//! how much.

use crate::song::{NoteKind, Song, Timing, Voice};

/// Weight of one beat of a note kind, as USDX's `ScoreFactor`:
/// freestyle 0, normal 1, golden 2, rap 1, golden rap 2.
pub fn score_factor(kind: NoteKind) -> u64 {
    match kind {
        NoteKind::Freestyle => 0,
        NoteKind::Normal | NoteKind::Rap => 1,
        NoteKind::Golden | NoteKind::RapGolden => 2,
    }
}

/// One scored note of a [`ScoreChart`].
#[derive(Clone, Debug, PartialEq)]
pub struct ChartNote {
    /// Index into [`Voice::lines`].
    pub line: usize,
    /// Index into [`Line::notes`](crate::song::Line::notes).
    pub note: usize,
    /// Note type (never freestyle).
    pub kind: NoteKind,
    /// First beat (inclusive).
    pub start_beat: i64,
    /// End beat (exclusive); always greater than `start_beat`.
    pub end_beat: i64,
    /// Target MIDI note (meaningless for rap notes).
    pub midi: i32,
    /// Index into [`ScoreChart::lines`].
    pub(crate) line_slot: usize,
}

impl ChartNote {
    /// Number of beats.
    pub fn beats(&self) -> u64 {
        self.end_beat.abs_diff(self.start_beat)
    }

    /// Score units of the whole note: beats × [`score_factor`].
    pub fn units(&self) -> u64 {
        self.beats().saturating_mul(score_factor(self.kind))
    }
}

/// One line of a [`ScoreChart`] that contains at least one scored note.
/// Lines with only freestyle (or zero-length) notes are left out, as USDX
/// leaves "empty sentences" out of the line bonus.
#[derive(Clone, Debug, PartialEq)]
pub struct ChartLine {
    /// Index into [`Voice::lines`].
    pub line: usize,
    /// Sum of the [`ChartNote::units`] of the line's scored notes.
    pub units: u64,
    /// Number of scored notes in the line.
    pub notes: u32,
    /// End beat (exclusive) of the line's last scored note.
    pub end_beat: i64,
}

/// What can be scored in one voice of a song: notes, their beat weights and
/// the song's beat timing.
///
/// Build it once per voice and share it between singers through an
/// [`Arc`](std::sync::Arc): [`Scorer::new`](super::Scorer::new) only
/// clones the `Arc` and allocates a few counters per note and line.
#[derive(Clone, Debug, PartialEq)]
pub struct ScoreChart {
    timing: Timing,
    notes: Vec<ChartNote>,
    lines: Vec<ChartLine>,
    total_units: u64,
    golden_units: u64,
}

impl ScoreChart {
    /// Builds the chart of one voice. Freestyle notes and notes with a
    /// duration of zero or less are not scored.
    pub fn new(timing: Timing, voice: &Voice) -> Self {
        let mut notes = Vec::new();
        let mut lines: Vec<ChartLine> = Vec::new();
        for (line_ix, line) in voice.lines.iter().enumerate() {
            let mut chart_line = ChartLine {
                line: line_ix,
                units: 0,
                notes: 0,
                end_beat: i64::MIN,
            };
            for (note_ix, note) in line.notes.iter().enumerate() {
                if !note.kind.is_scored() || note.duration <= 0 {
                    continue;
                }
                let n = ChartNote {
                    line: line_ix,
                    note: note_ix,
                    kind: note.kind,
                    start_beat: note.start_beat,
                    end_beat: note.end_beat(),
                    midi: note.midi_note(),
                    line_slot: lines.len(),
                };
                if n.end_beat <= n.start_beat {
                    continue; // saturated at i64::MAX
                }
                chart_line.units = chart_line.units.saturating_add(n.units());
                chart_line.notes += 1;
                chart_line.end_beat = chart_line.end_beat.max(n.end_beat);
                notes.push(n);
            }
            if chart_line.notes > 0 {
                lines.push(chart_line);
            }
        }
        // Stable: notes starting on the same beat keep file order.
        notes.sort_by_key(|n| n.start_beat);
        let total_units = lines.iter().fold(0u64, |a, l| a.saturating_add(l.units));
        let golden_units = notes
            .iter()
            .filter(|n| n.kind.is_golden())
            .fold(0u64, |a, n| a.saturating_add(n.units()));
        Self {
            timing,
            notes,
            lines,
            total_units,
            golden_units,
        }
    }

    /// Chart of voice `number` (1..=9) of `song`. `None` if the song has no
    /// valid timing (`#BPM`) or no such voice.
    pub fn from_song(song: &Song, voice_number: u8) -> Option<Self> {
        Some(Self::new(song.timing()?, song.voice(voice_number)?))
    }

    /// The song's beat timing.
    pub fn timing(&self) -> Timing {
        self.timing
    }

    /// Scored notes sorted by start beat (file order among equal starts).
    pub fn notes(&self) -> &[ChartNote] {
        &self.notes
    }

    /// Lines with at least one scored note, in file order.
    pub fn lines(&self) -> &[ChartLine] {
        &self.lines
    }

    /// Sum of all note units (USDX's track `ScoreValue`). Zero when nothing
    /// in the voice can be scored.
    pub fn total_units(&self) -> u64 {
        self.total_units
    }

    /// Units of golden and golden rap notes.
    pub fn golden_units(&self) -> u64 {
        self.golden_units
    }

    /// Total number of scored beats.
    pub fn total_beats(&self) -> u64 {
        self.notes
            .iter()
            .fold(0u64, |a, n| a.saturating_add(n.beats()))
    }
}
