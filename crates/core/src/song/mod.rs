//! UltraStar song (`.txt`) format: data model, tolerant parser, serializer
//! and timing helpers.
//!
//! Implements the UltraStar file format specification
//! (<https://usdx.eu/format/>, <https://github.com/UltraStar-Deluxe/format>):
//! versions 1.0.0, 1.1.0 and 1.2.0 (which share syntax and units), the
//! unversioned legacy format (relative mode, `#ENCODING`, `#DUETSINGERPn`,
//! legacy `P3` = both singers), and the units of the 2.0.0 draft.
//!
//! No I/O happens here: [`parse`] takes bytes, [`parse_str`] takes text.
//!
//! ```
//! use ultragecko_core::song;
//!
//! let parsed = song::parse(b"#TITLE:Demo\n#ARTIST:Nobody\n#MP3:demo.ogg\n#BPM:300\n#GAP:1000\n\
//!                            : 0 4 0 Hel\n: 4 4 2 lo \n- 10\n* 12 4 4 world\nE\n");
//! assert!(parsed.is_playable());
//! let song = &parsed.song;
//! let timing = song.timing().unwrap();
//! for line in timing.timed_lines(&song.voices[0]) {
//!     for note in line.notes() {
//!         let _ = (note.range.start_ms, note.note.midi_note(), &note.note.text);
//!     }
//! }
//! assert_eq!(timing.beat_to_ms(10.0), 1500.0);
//! let text = song.to_txt();
//! assert_eq!(song::parse_str(&text).song, parsed.song);
//! ```

mod diagnostics;
mod encoding;
mod headers;
mod model;
mod parser;
mod timing;
mod validate;
mod writer;

pub use diagnostics::{Diagnostic, DiagnosticKind, Severity, UnknownDiagnosticKind};
pub use encoding::{Decoded, TextEncoding, decode, decode_windows_1250, decode_windows_1252};
pub use headers::{FormatVersion, Headers, TimeUnits};
pub use model::{
    Line, MIDI_C4, Note, NoteKind, Song, Voice, midi_to_ultrastar_pitch, pitch_class,
    semitone_distance_mod_octave, ultrastar_pitch_to_midi,
};
pub use parser::{ParsedSong, parse, parse_decoded, parse_str};
pub use timing::{TimeRange, TimedLine, TimedNote, Timing};
