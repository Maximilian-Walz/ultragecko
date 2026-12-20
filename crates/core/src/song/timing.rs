//! Beat ↔ millisecond conversion and time ranges.
//!
//! All times are milliseconds from the start of the audio file.

use super::headers::TimeUnits;
use super::model::{Line, Note, Song, Voice};

/// A half-open time span in milliseconds from audio start.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TimeRange {
    /// Start (inclusive).
    pub start_ms: f64,
    /// End (exclusive).
    pub end_ms: f64,
}

impl TimeRange {
    /// `end_ms - start_ms`.
    pub fn duration_ms(&self) -> f64 {
        self.end_ms - self.start_ms
    }

    /// Whether `ms` lies in `[start_ms, end_ms)`.
    pub fn contains(&self, ms: f64) -> bool {
        ms >= self.start_ms && ms < self.end_ms
    }
}

/// Converts between beats and milliseconds for one song.
///
/// For unversioned and 1.x files the header BPM counts quarter beats:
/// one beat lasts `60_000 / (BPM * 4)` ms. In the 2.x draft the BPM is not
/// quadrupled: one beat lasts `60_000 / BPM` ms. Beat 0 is at `GAP` ms.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Timing {
    ms_per_beat: f64,
    gap_ms: f64,
}

impl Timing {
    /// Creates a timing from the header BPM and GAP (ms). Returns `None` if
    /// `bpm` is not a positive finite number or `gap_ms` is not finite.
    pub fn new(bpm: f64, gap_ms: f64, units: TimeUnits) -> Option<Self> {
        if !(bpm.is_finite() && bpm > 0.0 && gap_ms.is_finite()) {
            return None;
        }
        let beats_per_minute = match units {
            TimeUnits::Legacy => bpm * 4.0,
            TimeUnits::V2 => bpm,
        };
        Some(Self {
            ms_per_beat: 60_000.0 / beats_per_minute,
            gap_ms,
        })
    }

    /// Duration of one beat in milliseconds.
    pub fn ms_per_beat(&self) -> f64 {
        self.ms_per_beat
    }

    /// Time of beat 0 (the GAP).
    pub fn gap_ms(&self) -> f64 {
        self.gap_ms
    }

    /// Time of a (possibly fractional) beat.
    pub fn beat_to_ms(&self, beat: f64) -> f64 {
        self.gap_ms + beat * self.ms_per_beat
    }

    /// Fractional beat at a time.
    pub fn ms_to_beat(&self, ms: f64) -> f64 {
        (ms - self.gap_ms) / self.ms_per_beat
    }

    /// Time span of a note.
    pub fn note_range(&self, note: &Note) -> TimeRange {
        TimeRange {
            start_ms: self.beat_to_ms(note.start_beat as f64),
            end_ms: self.beat_to_ms(note.end_beat() as f64),
        }
    }

    /// Time span of a line: first note start to last note end.
    pub fn line_range(&self, line: &Line) -> Option<TimeRange> {
        Some(TimeRange {
            start_ms: self.beat_to_ms(line.start_beat()? as f64),
            end_ms: self.beat_to_ms(line.end_beat()? as f64),
        })
    }

    /// Iterates the non-empty lines of a voice with absolute times.
    pub fn timed_lines<'a>(&self, voice: &'a Voice) -> impl Iterator<Item = TimedLine<'a>> + 'a {
        let timing = *self;
        voice
            .lines
            .iter()
            .enumerate()
            .filter_map(move |(index, line)| {
                Some(TimedLine {
                    index,
                    line,
                    range: timing.line_range(line)?,
                    break_ms: line.break_beat.map(|b| timing.beat_to_ms(b as f64)),
                    timing,
                })
            })
    }
}

/// A line with absolute times, from [`Timing::timed_lines`].
#[derive(Clone, Copy, Debug)]
pub struct TimedLine<'a> {
    /// Index into [`Voice::lines`].
    pub index: usize,
    /// The line.
    pub line: &'a Line,
    /// First note start to last note end.
    pub range: TimeRange,
    /// Time of the line's `-` marker, if any.
    pub break_ms: Option<f64>,
    timing: Timing,
}

impl<'a> TimedLine<'a> {
    /// The line's notes with absolute times.
    pub fn notes(&self) -> impl Iterator<Item = TimedNote<'a>> + 'a {
        let timing = self.timing;
        self.line
            .notes
            .iter()
            .enumerate()
            .map(move |(index, note)| TimedNote {
                index,
                note,
                range: timing.note_range(note),
            })
    }
}

/// A note with absolute times, from [`TimedLine::notes`].
#[derive(Clone, Copy, Debug)]
pub struct TimedNote<'a> {
    /// Index into [`Line::notes`].
    pub index: usize,
    /// The note.
    pub note: &'a Note,
    /// Note start to note end.
    pub range: TimeRange,
}

impl Song {
    /// Beat/ms conversion for this song; `None` without a valid `#BPM`.
    pub fn timing(&self) -> Option<Timing> {
        let h = &self.headers;
        Timing::new(h.bpm?, h.gap.unwrap_or(0.0), h.time_units())
    }

    /// `#START` in ms (seconds in unversioned/1.x files, ms in 2.x).
    pub fn start_ms(&self) -> Option<f64> {
        self.headers.start.map(|v| self.seconds_or_ms(v))
    }

    /// `#END` in ms (ms in every version).
    pub fn end_ms(&self) -> Option<f64> {
        self.headers.end
    }

    /// `#VIDEOGAP` in ms (seconds in unversioned/1.x files, ms in 2.x).
    /// Positive: the video starts later than the audio.
    pub fn video_gap_ms(&self) -> Option<f64> {
        self.headers.video_gap.map(|v| self.seconds_or_ms(v))
    }

    /// Where the song-selection preview (and the results screen's replay)
    /// starts, in ms: `#PREVIEWSTART` (seconds in unversioned/1.x, ms in 2.x),
    /// falling back to the medley start as the specification recommends, then
    /// to the chorus guessed from the lyrics ([`Song::chorus_start_ms`]). A
    /// `#PREVIEWSTART` of 0 or less counts as absent (as in UltraStar Deluxe).
    pub fn preview_start_ms(&self) -> Option<f64> {
        match self.headers.preview_start {
            Some(v) if v > 0.0 => Some(self.seconds_or_ms(v)),
            _ => self
                .medley_range_ms()
                .map(|r| r.start_ms)
                .or_else(|| self.chorus_start_ms()),
        }
    }

    /// A cheap chorus guess from the first voice's lyrics: the first time the
    /// most repeated line (at least twice, at least 8 letters) is sung, moved
    /// back over the lines before it that repeat as often (the start of the
    /// block, at most 4 lines), with 1 s of lead-in. `None` without a
    /// repeated line or timing.
    pub fn chorus_start_ms(&self) -> Option<f64> {
        let timing = self.timing()?;
        let voice = self.voices.first()?;
        let key = |l: &Line| -> String {
            let text: String = l.notes.iter().map(|n| n.text.as_str()).collect();
            let mut out = String::new();
            for w in text
                .split(|c: char| !c.is_alphanumeric())
                .filter(|w| !w.is_empty())
            {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(&w.to_lowercase());
            }
            out
        };
        let keys: Vec<String> = voice.lines.iter().map(key).collect();
        let mut counts = std::collections::HashMap::<&str, usize>::new();
        for k in &keys {
            if k.chars().filter(|c| c.is_alphanumeric()).count() >= 8 {
                *counts.entry(k.as_str()).or_default() += 1;
            }
        }
        // Most repeated; ties: the one sung first.
        let mut best: Option<(usize, usize)> = None; // (count, first index)
        for (i, k) in keys.iter().enumerate() {
            let Some(&n) = counts.get(k.as_str()) else {
                continue;
            };
            if n < 2 {
                continue;
            }
            if best.is_none_or(|(bn, _)| n > bn) {
                best = Some((n, i));
            }
        }
        let (n, mut first) = best?;
        for _ in 0..4 {
            if first == 0 {
                break;
            }
            match counts.get(keys[first - 1].as_str()) {
                Some(&m) if m >= n => first -= 1,
                _ => break,
            }
        }
        let beat = voice.lines[first].start_beat()?;
        Some((timing.beat_to_ms(beat as f64) - 1000.0).max(0.0))
    }

    /// The medley section in ms: `#MEDLEYSTART`/`#MEDLEYEND` (ms) if both are
    /// present, else `#MEDLEYSTARTBEAT`/`#MEDLEYENDBEAT` converted with BPM
    /// and GAP. `None` unless both ends are known and start < end.
    pub fn medley_range_ms(&self) -> Option<TimeRange> {
        let h = &self.headers;
        let range = match (
            h.medley_start,
            h.medley_end,
            h.medley_start_beat,
            h.medley_end_beat,
        ) {
            (Some(s), Some(e), _, _) => TimeRange {
                start_ms: s,
                end_ms: e,
            },
            (_, _, Some(s), Some(e)) => {
                let t = self.timing()?;
                TimeRange {
                    start_ms: t.beat_to_ms(s as f64),
                    end_ms: t.beat_to_ms(e as f64),
                }
            }
            _ => return None,
        };
        (range.start_ms < range.end_ms).then_some(range)
    }

    /// Time span of all notes of all voices.
    pub fn notes_range_ms(&self) -> Option<TimeRange> {
        let t = self.timing()?;
        let (mut start, mut end) = (i64::MAX, i64::MIN);
        for (s, e) in self.voices.iter().filter_map(Voice::beat_range) {
            start = start.min(s);
            end = end.max(e);
        }
        (start <= end).then(|| TimeRange {
            start_ms: t.beat_to_ms(start as f64),
            end_ms: t.beat_to_ms(end as f64),
        })
    }

    fn seconds_or_ms(&self, v: f64) -> f64 {
        match self.headers.time_units() {
            TimeUnits::Legacy => v * 1000.0,
            TimeUnits::V2 => v,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_bpm_is_quarter_beats() {
        // BPM 300 → 1200 beats/min → 50 ms per beat
        let t = Timing::new(300.0, 1000.0, TimeUnits::Legacy).unwrap();
        assert_eq!(t.ms_per_beat(), 50.0);
        assert_eq!(t.beat_to_ms(0.0), 1000.0);
        assert_eq!(t.beat_to_ms(10.0), 1500.0);
        assert_eq!(t.ms_to_beat(1500.0), 10.0);
    }

    #[test]
    fn v2_bpm_is_not_quadrupled() {
        let t = Timing::new(1200.0, 0.0, TimeUnits::V2).unwrap();
        assert_eq!(t.ms_per_beat(), 50.0);
    }

    #[test]
    fn chorus_start_is_the_first_repeated_block() {
        // BPM 300 (legacy) → 50 ms per beat, GAP 0. Lines at beats 0, 10, 20, 30, 40, 50.
        let line = |beat: i64, text: &str| format!(": {beat} 4 0 {text}\n- {}\n", beat + 8);
        let mut txt = String::from("#TITLE:t\n#ARTIST:a\n#BPM:300\n#GAP:0\n");
        for (i, t) in [
            "Verse one goes here",
            "And another verse",
            "Chorus line number one",
            "Chorus line number two",
            "Second verse here now",
            "Chorus line number one",
            "Chorus line number two",
        ]
        .iter()
        .enumerate()
        {
            txt += &line(i as i64 * 10, t);
        }
        txt += "E\n";
        let song = crate::song::parser::parse_str(&txt).song;
        // The block starts at line 2 (beat 20 = 1000 ms), minus 1 s of lead-in.
        assert_eq!(song.chorus_start_ms(), Some(0.0));
        assert_eq!(song.preview_start_ms(), Some(0.0));
        let mut late = String::from("#TITLE:t\n#ARTIST:a\n#BPM:300\n#GAP:5000\n");
        for (i, t) in [
            "Intro words are here",
            "Refrain comes right now",
            "Verse in between",
            "Refrain comes right now",
        ]
        .iter()
        .enumerate()
        {
            late += &line(i as i64 * 10, t);
        }
        late += "E\n";
        // Line 1 at beat 10 = 5000 + 500 ms, minus 1 s.
        assert_eq!(
            crate::song::parser::parse_str(&late).song.chorus_start_ms(),
            Some(4500.0)
        );
        let once = "#TITLE:t\n#ARTIST:a\n#BPM:300\n#GAP:0\n: 0 4 0 Only once\nE\n";
        assert_eq!(
            crate::song::parser::parse_str(once).song.chorus_start_ms(),
            None
        );
    }

    #[test]
    fn invalid_bpm() {
        assert!(Timing::new(0.0, 0.0, TimeUnits::Legacy).is_none());
        assert!(Timing::new(f64::NAN, 0.0, TimeUnits::Legacy).is_none());
    }
}
