//! Body data model: notes, lines (phrases), voices and the song itself.

use super::headers::Headers;

/// The type of a note, given by its first character.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NoteKind {
    /// `:` regular note.
    Normal,
    /// `*` golden note (more points).
    Golden,
    /// `F` freestyle note: shown but never scored.
    Freestyle,
    /// `R` rap note: timing scored, pitch ignored.
    Rap,
    /// `G` golden rap note.
    RapGolden,
}

impl NoteKind {
    /// Maps a note type character. Returns `None` for unknown types.
    pub fn from_char(c: char) -> Option<Self> {
        Some(match c {
            ':' => Self::Normal,
            '*' => Self::Golden,
            'F' => Self::Freestyle,
            'R' => Self::Rap,
            'G' => Self::RapGolden,
            _ => return None,
        })
    }

    /// The character used in files.
    pub fn as_char(self) -> char {
        match self {
            Self::Normal => ':',
            Self::Golden => '*',
            Self::Freestyle => 'F',
            Self::Rap => 'R',
            Self::RapGolden => 'G',
        }
    }

    /// Whether singing this note can earn points (everything but freestyle).
    pub fn is_scored(self) -> bool {
        self != Self::Freestyle
    }

    /// Whether the pitch matters for scoring (normal and golden notes only).
    pub fn has_pitch(self) -> bool {
        matches!(self, Self::Normal | Self::Golden)
    }

    /// Whether this is a golden (bonus) note.
    pub fn is_golden(self) -> bool {
        matches!(self, Self::Golden | Self::RapGolden)
    }

    /// Whether this is a rap note (golden or not).
    pub fn is_rap(self) -> bool {
        matches!(self, Self::Rap | Self::RapGolden)
    }
}

/// UltraStar pitch value of MIDI note 60 (C4): UltraStar pitch 0 is C4.
pub const MIDI_C4: i32 = 60;

/// Converts an UltraStar pitch (semitones relative to C4) to a MIDI note number.
pub fn ultrastar_pitch_to_midi(pitch: i32) -> i32 {
    pitch.saturating_add(MIDI_C4)
}

/// Converts a MIDI note number to an UltraStar pitch.
pub fn midi_to_ultrastar_pitch(midi: i32) -> i32 {
    midi.saturating_sub(MIDI_C4)
}

/// Pitch class (0 = C … 11 = B) of an UltraStar pitch or MIDI note
/// (both share the same pitch class because 60 is a multiple of 12).
pub fn pitch_class(pitch: i32) -> u8 {
    // rem_euclid(12) is always in 0..12
    pitch.rem_euclid(12) as u8
}

/// Signed distance in semitones from `target` to `sung`, folded into one
/// octave (-6..=5), for octave-independent scoring. Works on UltraStar
/// pitches or MIDI numbers alike.
pub fn semitone_distance_mod_octave(sung: i32, target: i32) -> i32 {
    let d = (i64::from(sung) - i64::from(target)).rem_euclid(12) as i32;
    if d >= 6 { d - 12 } else { d }
}

/// One note (usually a syllable).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Note {
    /// Note type.
    pub kind: NoteKind,
    /// Absolute start beat (relative-mode files are converted on parse).
    pub start_beat: i64,
    /// Duration in beats (never negative after parsing).
    pub duration: i64,
    /// Pitch in semitones relative to C4 (0 = C4 = MIDI 60).
    /// Meaningless for rap and freestyle notes.
    pub pitch: i32,
    /// Lyric text, exactly as written: leading/trailing spaces are significant
    /// (they mark word boundaries); `~` conventionally continues a syllable.
    pub text: String,
}

impl Note {
    /// End beat (exclusive): `start_beat + duration`.
    pub fn end_beat(&self) -> i64 {
        self.start_beat.saturating_add(self.duration)
    }

    /// MIDI note number of [`pitch`](Self::pitch).
    pub fn midi_note(&self) -> i32 {
        ultrastar_pitch_to_midi(self.pitch)
    }

    /// Pitch class 0..=11 (C..B) of [`pitch`](Self::pitch).
    pub fn pitch_class(&self) -> u8 {
        pitch_class(self.pitch)
    }
}

/// A line (phrase) of lyrics: the notes between two `-` markers.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Line {
    /// Notes in file order.
    pub notes: Vec<Note>,
    /// Beat of the `-` marker that ends this line. `None` only for the last
    /// line of a voice (when the file has no trailing marker). The serializer
    /// synthesizes a marker at the line's end beat if an editor leaves this
    /// `None` on a non-final line.
    pub break_beat: Option<i64>,
}

impl Line {
    /// Start beat of the first note.
    pub fn start_beat(&self) -> Option<i64> {
        self.notes.first().map(|n| n.start_beat)
    }

    /// Largest end beat of all notes.
    pub fn end_beat(&self) -> Option<i64> {
        self.notes.iter().map(Note::end_beat).max()
    }

    /// The line's lyrics: all note texts concatenated.
    pub fn text(&self) -> String {
        self.notes.iter().map(|n| n.text.as_str()).collect()
    }
}

/// One singer's part. Solo songs have one voice numbered 1.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Voice {
    /// Voice number 1..=9 as used by `P1`…`P9` and the `#P1`…`#P9` headers.
    pub number: u8,
    /// Lines in order.
    pub lines: Vec<Line>,
}

impl Voice {
    /// All notes of all lines, in order.
    pub fn notes(&self) -> impl Iterator<Item = &Note> {
        self.lines.iter().flat_map(|l| l.notes.iter())
    }

    /// Start beat of the first note and end beat of the last-ending note.
    pub fn beat_range(&self) -> Option<(i64, i64)> {
        let start = self.notes().map(|n| n.start_beat).min()?;
        let end = self.notes().map(Note::end_beat).max()?;
        Some((start, end))
    }
}

/// A complete song: headers plus voices. This is the editable model;
/// serialize it with [`Song::to_txt`](Song::to_txt).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Song {
    /// Header values.
    pub headers: Headers,
    /// Voices sorted by [`Voice::number`]. Exactly one voice for solo songs.
    pub voices: Vec<Voice>,
}

impl Song {
    /// Whether the song has more than one voice.
    pub fn is_duet(&self) -> bool {
        self.voices.len() > 1
    }

    /// The voice with the given number (1..=9).
    pub fn voice(&self, number: u8) -> Option<&Voice> {
        self.voices.iter().find(|v| v.number == number)
    }

    /// Display name of a voice: `#Pn` header if present.
    pub fn voice_name(&self, number: u8) -> Option<&str> {
        self.headers.voice_names.get(&number).map(String::as_str)
    }

    /// Total number of notes over all voices.
    pub fn note_count(&self) -> usize {
        self.voices.iter().map(|v| v.notes().count()).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pitch_helpers() {
        assert_eq!(ultrastar_pitch_to_midi(0), 60);
        assert_eq!(ultrastar_pitch_to_midi(-2), 58);
        assert_eq!(midi_to_ultrastar_pitch(69), 9);
        assert_eq!(pitch_class(-2), 10);
        assert_eq!(pitch_class(12), 0);
        assert_eq!(semitone_distance_mod_octave(12, 0), 0);
        assert_eq!(semitone_distance_mod_octave(11, 0), -1);
        assert_eq!(semitone_distance_mod_octave(-11, 0), 1);
        assert_eq!(semitone_distance_mod_octave(6, 0), -6);
        assert_eq!(semitone_distance_mod_octave(5, 0), 5);
        assert_eq!(
            semitone_distance_mod_octave(i32::MIN, i32::MAX),
            semitone_distance_mod_octave(i32::MIN, i32::MAX)
        );
    }

    #[test]
    fn note_kinds() {
        for c in [':', '*', 'F', 'R', 'G'] {
            assert_eq!(NoteKind::from_char(c).unwrap().as_char(), c);
        }
        assert!(NoteKind::from_char('X').is_none());
        assert!(!NoteKind::Freestyle.is_scored());
        assert!(!NoteKind::Rap.has_pitch());
        assert!(NoteKind::RapGolden.is_golden());
    }
}
