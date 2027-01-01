//! Request and response types of the `/api/v1` library API.
//!
//! This module is the source of truth for the JSON shapes; `docs/library-api.md`
//! describes them for clients, and the web pages' TypeScript types
//! (`web/pitch/src/api-types.ts`) are generated from it (`types_ts.rs`; the
//! `ts(type = …)` attributes narrow string fields there). Conventions:
//!
//! - Field names are `snake_case`; enums are `snake_case` strings.
//! - Times inside a song are milliseconds (`f64`) from the start of the audio
//!   file. Timestamps (`added_at`, ...) are Unix seconds.
//! - Paths are relative to their library root, `/`-separated. Absolute local
//!   paths never appear, so a remote instance can consume the API as is.
//! - Optional values are `null` when unknown; lists are always present.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------- errors

/// Body of every non-2xx JSON response.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ErrorBody {
    /// The error.
    pub error: ErrorInfo,
}

/// Error details.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ErrorInfo {
    /// Machine-readable code: `not_found`, `bad_request`, `stale`, `internal`.
    pub code: String,
    /// Human-readable English message.
    pub message: String,
}

// ---------------------------------------------------------------- listing

/// Sort key for [`SongListQuery::sort`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SortKey {
    /// Search relevance; the default when `q` is given (falls back to `artist` without `q`).
    Relevance,
    /// Artist, then title (accent- and case-insensitive). Default without `q`.
    #[default]
    Artist,
    /// Title, then artist.
    Title,
    /// Year (songs without a year last), then artist and title.
    Year,
    /// When the song file was first indexed.
    Added,
}

/// Sort direction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SortOrder {
    /// Ascending (default; for `relevance`: best first).
    #[default]
    Asc,
    /// Descending.
    Desc,
}

/// Query string of `GET /api/v1/songs`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(default)]
pub struct SongListQuery {
    /// Search text. Every word must match (as a prefix) a word of the title,
    /// artist, edition, genre, language, year, creator, tags or duet singer
    /// names. Accent- and case-insensitive.
    pub q: Option<String>,
    /// Sort key; default `relevance` with `q`, else `artist`.
    pub sort: Option<SortKey>,
    /// Sort direction, default `asc`.
    pub order: SortOrder,
    /// Page size, 1..=500, default 50.
    pub limit: Option<u32>,
    /// Number of items to skip, default 0.
    pub offset: Option<u32>,
    /// Only songs with this `#LANGUAGE` value (one of possibly several; folded comparison).
    pub language: Option<String>,
    /// Only songs with this `#GENRE` value.
    pub genre: Option<String>,
    /// Only songs with this `#EDITION` value.
    pub edition: Option<String>,
    /// Only songs from this origin (one of the `#ULTRAGECKO-ORIGIN` values,
    /// i.e. whose library the song came from when libraries were merged;
    /// folded comparison).
    pub origin: Option<String>,
    /// Only songs with this `#TAGS` value (folded comparison).
    pub keyword: Option<String>,
    /// Only songs from exactly this year.
    pub year: Option<i32>,
    /// Only songs from this year or later.
    pub year_from: Option<i32>,
    /// Only songs from this year or earlier.
    pub year_to: Option<i32>,
    /// `true`: only duets; `false`: only solo songs.
    pub duet: Option<bool>,
    /// `true`: only songs whose video file exists; `false`: only songs without one.
    pub has_video: Option<bool>,
    /// `true`: only playable songs (see [`SongSummary::playable`]); `false`: only unplayable ones.
    pub playable: Option<bool>,
}

/// One page of results.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Page<T> {
    /// Number of matching items over all pages.
    pub total: u64,
    /// Offset of the first item.
    pub offset: u32,
    /// Page size used.
    pub limit: u32,
    /// The items.
    pub items: Vec<T>,
}

/// A song in listings.
///
/// Songs are identified by content ([`SongSummary::id`]); when several files
/// in the libraries have identical content, listings show one of them (the
/// one with the fewest missing media, then the first by path) and the song
/// detail lists the others under `duplicates`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SongSummary {
    /// Stable id: 24 hex characters derived from the song text (see docs).
    pub id: String,
    /// `#TITLE`, or the file name without extension if missing.
    pub title: String,
    /// The title to show: `title` without trailing duet, version and junk
    /// markers such as `[DUET]`, `(Live)` or `[VIDEO]` (see
    /// `library::tags`); what they said is in `tags`.
    #[serde(default)]
    pub display_title: String,
    /// `#ARTIST`, or `""` if missing.
    pub artist: String,
    /// The artist line to show: `artist`, plus `feat. X` when the title named
    /// featured artists (they are not in `display_title`).
    #[serde(default)]
    pub display_artist: String,
    /// `#YEAR`.
    pub year: Option<i32>,
    /// `#LANGUAGE` values.
    pub languages: Vec<String>,
    /// `#GENRE` values.
    pub genres: Vec<String>,
    /// `#EDITION` values.
    pub editions: Vec<String>,
    /// Origins from the `#ULTRAGECKO-ORIGIN` header: whose library the song
    /// came from (several when it was in more than one); empty if unknown.
    pub origins: Vec<String>,
    /// `#TAGS` values (free keywords such as `Christmas`); searchable and a
    /// filter (`keyword`), not shown as tags.
    #[serde(default)]
    pub keywords: Vec<String>,
    /// More than one voice.
    pub duet: bool,
    /// Parsed without errors, the audio file exists and is in a format the
    /// game can decode (see `needs_conversion`).
    pub playable: bool,
    /// The video file exists.
    pub has_video: bool,
    /// The cover image exists.
    pub has_cover: bool,
    /// Changes when the cover file changes (a short hash of its size and
    /// mtime, recorded by the scan); `null` without a cover or before the scan
    /// has looked at it. Clients append it to cover URLs (`&v=`), because
    /// thumbnails may be cached for a day.
    #[serde(default)]
    pub cover_version: Option<String>,
    /// What describes this chart's version, in display order (see
    /// [`SongTag`]); empty for most songs.
    #[serde(default)]
    pub tags: Vec<SongTag>,
    /// Preview start in ms (`#PREVIEWSTART` or medley start), if any.
    pub preview_start_ms: Option<f64>,
    /// End of the last note in ms, if timing is known.
    pub notes_end_ms: Option<f64>,
    /// Problem counts.
    pub problems: ProblemCounts,
    /// Library id (see [`LibraryInfo`]).
    pub library_id: i64,
    /// Path of the `.txt` file, relative to its library root.
    pub path: String,
    /// Unix seconds when this file was first indexed.
    pub added_at: i64,
    /// Format of the audio file sniffed from its first bytes during the scan:
    /// `mp3`, `mp2`, `mp1`, `aac` (ADTS), `mp4`, `ogg`, `flac`, `wav`, `webm`,
    /// `unknown`; `null` when the audio file is missing or not yet probed.
    pub audio_codec: Option<String>,
    /// The audio file exists but is in a format the game cannot decode (MPEG
    /// Layer I/II, often found in files named `.mp3`). Such songs are not
    /// `playable` until the file is converted.
    pub needs_conversion: bool,
    /// Integrated loudness of the audio file (ITU-R BS.1770 / EBU R128),
    /// LUFS, measured by the server after a scan; `null` until measured, or
    /// when the file cannot be decoded by the server or is silent. Clients
    /// derive their playback gain from it and `peak_db`.
    #[serde(default)]
    pub loudness_lufs: Option<f64>,
    /// True peak of the audio file, dBTP (can be above 0 for clipped
    /// masters); `null` exactly when `loudness_lufs` is.
    #[serde(default)]
    pub peak_db: Option<f64>,
}

/// A short quiet label describing a chart's version (shown after the
/// artist). Order: duet, version(s), "known from", then language or length
/// when they are needed to tell same-song charts apart.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SongTag {
    pub kind: TagKind,
    /// Display text in sentence case: `Duet`, `Live`, `Radio edit`,
    /// `Spanish`, `3:12`.
    pub text: String,
}

/// What a [`SongTag`] says.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TagKind {
    /// The chart has two or more voices.
    Duet,
    /// The recording: `#RENDITION`, else a version marker in the title.
    Version,
    /// `Known from <name>`: the film, musical, show or event of the
    /// `#ULTRAGECKO-FROM` header (not when the artist is that name).
    From,
    /// `#LANGUAGE`, only when a same-song chart is in another language.
    Language,
    /// Sung length (`m:ss`), only when nothing else tells same-song charts apart.
    Length,
}

/// Counts of a song's problems.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ProblemCounts {
    /// Parser diagnostics with severity `error`.
    pub errors: u32,
    /// Parser diagnostics with severity `warning`.
    pub warnings: u32,
    /// Declared media files that were not found.
    pub missing_media: u32,
}

// ---------------------------------------------------------------- detail

/// `GET /api/v1/songs/{id}`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SongDetail {
    /// Listing fields.
    #[serde(flatten)]
    pub summary: SongSummary,
    /// `#VERSION` as written, `null` for unversioned (legacy) files.
    pub format_version: Option<String>,
    /// Detected text encoding: `utf8`, `utf8_bom`, `utf16_le`, `utf16_be`,
    /// `windows1252`, `windows1250`.
    pub encoding: String,
    /// No diagnostic has severity `error` (independent of media).
    pub parse_ok: bool,
    /// All header values.
    pub headers: HeadersJson,
    /// Every diagnostic from decoding, parsing and validation, in file order.
    pub diagnostics: Vec<DiagnosticJson>,
    /// Media referenced by the headers, keyed by kind (`audio`, `video`,
    /// `cover`, `background`, `vocals`, `instrumental`). Kinds not declared are absent.
    #[cfg_attr(
        test,
        ts(
            type = r#"Partial<Record<"audio" | "video" | "cover" | "background" | "vocals" | "instrumental", MediaInfo>>"#
        )
    )]
    pub media: BTreeMap<String, MediaInfo>,
    /// URL of the raw `.txt` file.
    pub txt_url: String,
    /// Other files with identical content.
    pub duplicates: Vec<FileRef>,
    /// Unix seconds when the file was last modified.
    pub modified_at: i64,
    /// The parsed song, ready for playback.
    pub chart: Chart,
}

/// A file in a library.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct FileRef {
    /// Library id.
    pub library_id: i64,
    /// Path relative to the library root.
    pub path: String,
}

/// One parser diagnostic.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct DiagnosticJson {
    /// 1-based line in the decoded text, if tied to a line.
    pub line: Option<usize>,
    /// `info`, `warning` or `error`.
    #[cfg_attr(test, ts(type = r#""info" | "warning" | "error""#))]
    pub severity: String,
    /// Category in `snake_case`, e.g. `missing_end_marker` (the core parser's `DiagnosticKind`).
    pub kind: String,
    /// English description.
    pub message: String,
}

/// A declared media file.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct MediaInfo {
    /// The file name as written in the header.
    pub declared: String,
    /// The file was found (case-insensitively) and can be fetched from `url`.
    pub available: bool,
    /// `/api/v1/songs/{id}/{kind}` when available.
    pub url: Option<String>,
    /// Why it is not available: `not_found` or `outside_folder` (the header
    /// points outside the song folder; such files are never served).
    #[cfg_attr(test, ts(type = r#""not_found" | "outside_folder" | null"#))]
    pub missing_reason: Option<String>,
    /// Audio only: the sniffed format (see [`SongSummary::audio_codec`]).
    pub codec: Option<String>,
}

/// All header values, in the units written in the file (see [`Chart`] for ms).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct HeadersJson {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub audio: Option<String>,
    pub mp3: Option<String>,
    pub bpm: Option<f64>,
    pub gap: Option<f64>,
    pub video: Option<String>,
    pub video_gap: Option<f64>,
    pub cover: Option<String>,
    pub background: Option<String>,
    pub vocals: Option<String>,
    pub instrumental: Option<String>,
    pub start: Option<f64>,
    pub end: Option<f64>,
    pub preview_start: Option<f64>,
    pub medley_start_beat: Option<i64>,
    pub medley_end_beat: Option<i64>,
    pub medley_start: Option<f64>,
    pub medley_end: Option<f64>,
    pub calc_medley: Option<bool>,
    pub language: Vec<String>,
    pub genre: Vec<String>,
    pub edition: Vec<String>,
    pub creator: Vec<String>,
    pub tags: Vec<String>,
    pub year: Option<i32>,
    /// `#P1`…`#P9` names keyed by voice number.
    pub voice_names: BTreeMap<u8, String>,
    pub provided_by: Option<String>,
    pub comment: Option<String>,
    pub rendition: Option<String>,
    pub audio_url: Option<String>,
    pub video_url: Option<String>,
    pub cover_url: Option<String>,
    pub background_url: Option<String>,
    /// Unknown, duplicate or unparsable headers as `[KEY, value]` pairs in file order.
    pub extra: Vec<(String, String)>,
}

/// The playable form of a song. All `*_ms` values are milliseconds from the
/// start of the audio file and are `null` when the song has no valid `#BPM`
/// (such a song is not playable).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Chart {
    /// `legacy` (unversioned and 1.x: `#BPM` counts quarter beats, `#START`,
    /// `#PREVIEWSTART` and `#VIDEOGAP` are seconds) or `v2` (2.x draft).
    pub time_units: String,
    /// `#BPM` as written.
    pub bpm: Option<f64>,
    /// Duration of one beat in ms (already accounts for `time_units`).
    pub ms_per_beat: Option<f64>,
    /// Time of beat 0 (`#GAP`, default 0).
    pub gap_ms: Option<f64>,
    /// `#START` in ms: where playback should begin.
    pub start_ms: Option<f64>,
    /// `#END` in ms: where playback should stop.
    pub end_ms: Option<f64>,
    /// `#VIDEOGAP` in ms (USDX semantics): video time = audio time + gap, so a
    /// positive gap skips into the video.
    pub video_gap_ms: Option<f64>,
    /// Song-selection preview start in ms (`#PREVIEWSTART`, else medley start).
    pub preview_start_ms: Option<f64>,
    /// Medley section, if declared.
    pub medley: Option<TimeRangeJson>,
    /// First note start to last note end over all voices.
    pub notes_range: Option<TimeRangeJson>,
    /// Voices sorted by number; one voice for solo songs.
    pub voices: Vec<VoiceJson>,
}

/// A time span in ms.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct TimeRangeJson {
    pub start_ms: f64,
    pub end_ms: f64,
}

/// One singer's part.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct VoiceJson {
    /// 1..=9.
    pub number: u8,
    /// `#Pn` name, if any.
    pub name: Option<String>,
    /// Lines (phrases) in order. Lines without notes are omitted.
    pub lines: Vec<LineJson>,
}

/// A line (phrase).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LineJson {
    /// First note start beat.
    pub start_beat: i64,
    /// Last note end beat (exclusive).
    pub end_beat: i64,
    pub start_ms: Option<f64>,
    pub end_ms: Option<f64>,
    /// Beat of the `-` line break that ends this line (`null` for the last line).
    pub break_beat: Option<i64>,
    pub break_ms: Option<f64>,
    /// Concatenated note texts.
    pub text: String,
    pub notes: Vec<NoteJson>,
}

/// A note.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct NoteJson {
    /// `normal`, `golden`, `freestyle`, `rap` or `rap_golden`.
    #[cfg_attr(
        test,
        ts(type = r#""normal" | "golden" | "freestyle" | "rap" | "rap_golden""#)
    )]
    pub kind: String,
    pub start_beat: i64,
    /// Beats; may be 0.
    pub duration: i64,
    /// UltraStar pitch (semitones relative to C4).
    pub pitch: i32,
    /// MIDI note number (`pitch + 60`).
    pub midi: i32,
    /// Lyric exactly as written; spaces mark word boundaries, `~` continues a syllable.
    pub text: String,
    pub start_ms: Option<f64>,
    pub end_ms: Option<f64>,
}

// ---------------------------------------------------------------- problems

/// Query string of `GET /api/v1/problems`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(default)]
pub struct ProblemQuery {
    /// Which songs to list: `all` (default: errors, warnings, missing media,
    /// audio that needs conversion, or duplicates), `errors`, `warnings`,
    /// `missing_media`, `duplicates`, `unplayable`, `needs_conversion`, or
    /// `same_song`: every file of a song there is more than once (identical or
    /// not), sorted by song. A duet, another version (live, radio edit, ...)
    /// or another language is another song. `warnings` leaves out files with
    /// nothing but old notations (`deprecated`).
    pub filter: Option<String>,
    /// Only songs that can (`true`) or cannot be played.
    pub playable: Option<bool>,
    /// Only songs with a diagnostic of this kind (e.g. `missing_end_marker`).
    pub kind: Option<String>,
    /// Only songs missing this media kind.
    pub missing: Option<String>,
    /// Page size, 1..=500, default 50.
    pub limit: Option<u32>,
    /// Offset, default 0.
    pub offset: Option<u32>,
}

/// `GET /api/v1/problems`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ProblemsResponse {
    /// Problem songs, sorted by severity (unplayable first), then path.
    #[serde(flatten)]
    pub page: Page<ProblemEntry>,
    /// Files the last scans could not read (only on the first page).
    pub unreadable: Vec<UnreadableFile>,
}

/// A song file with problems.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ProblemEntry {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub library_id: i64,
    pub path: String,
    pub playable: bool,
    /// The audio exists, but in a format the game cannot decode (MPEG Layer I/II).
    pub needs_conversion: bool,
    pub problems: ProblemCounts,
    /// Warnings and errors (info diagnostics are only in the song detail).
    pub diagnostics: Vec<DiagnosticJson>,
    /// Media declared but not available.
    pub missing_media: Vec<MissingMedia>,
    /// This file has the same content as the listed song `id` and is hidden from listings.
    pub duplicate: bool,
    /// The notes go on this long (ms) after the audio has ended: the audio is
    /// cut short, or the notes' timing is wrong. Known once the loudness pass
    /// has decoded the file.
    pub cut_short_ms: Option<f64>,
}

/// A declared but unavailable media file.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct MissingMedia {
    /// Media kind.
    pub kind: String,
    /// The header value.
    pub declared: String,
    /// `not_found` or `outside_folder`.
    pub reason: String,
}

/// A file the scanner could not read or index.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UnreadableFile {
    pub library_id: i64,
    /// Relative path (may be lossy if the name is not valid UTF-8).
    pub path: String,
    pub message: String,
}

// ---------------------------------------------------------------- stats & scan

/// `GET /api/v1/stats`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LibraryStats {
    /// Distinct songs (by id) – what listings show.
    pub songs: u64,
    /// Indexed song files, including duplicates.
    pub files: u64,
    /// Files whose content duplicates another file.
    pub duplicate_files: u64,
    /// Distinct songs that are playable.
    pub playable: u64,
    pub duets: u64,
    pub with_video: u64,
    /// Distinct songs with at least one error diagnostic.
    pub with_errors: u64,
    /// Distinct songs with at least one warning diagnostic.
    pub with_warnings: u64,
    /// Distinct songs whose audio needs converting before it can be played.
    pub needs_conversion: u64,
    /// Distinct songs missing a declared file, per media kind.
    pub missing_media: BTreeMap<String, u64>,
    /// Song files per detected encoding.
    pub encodings: BTreeMap<String, u64>,
    /// Most common languages, genres and editions (top 20 each, by song count).
    pub languages: Vec<ValueCount>,
    pub genres: Vec<ValueCount>,
    pub editions: Vec<ValueCount>,
    /// Songs per origin (`#ULTRAGECKO-ORIGIN` value), most common first.
    pub origins: Vec<ValueCount>,
    /// Songs per diagnostic `severity/kind`, e.g. `error/missing_end_marker`.
    pub diagnostics: Vec<ValueCount>,
    /// Configured library roots.
    pub libraries: Vec<LibraryInfo>,
    /// The scanner's state.
    pub scan: ScanStatus,
}

/// `GET /api/v1/origins` (and `/guest/v1/origins`): every origin
/// (`#ULTRAGECKO-ORIGIN` value) with its number of songs, by name.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct OriginsResponse {
    pub items: Vec<ValueCount>,
}

/// A value and how many songs have it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ValueCount {
    pub value: String,
    pub count: u64,
}

/// A library root. Its local path is not exposed; `name` is the directory name.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LibraryInfo {
    pub id: i64,
    pub name: String,
    /// Indexed song files.
    pub files: u64,
    /// The root was readable at the last scan.
    pub available: bool,
}

/// `GET /api/v1/scan`, `POST /api/v1/scan`, and part of the stats.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ScanStatus {
    /// A scan is in progress.
    pub running: bool,
    /// `idle`, `walking` (listing files), `parsing`, `writing` or `finishing`.
    pub phase: String,
    /// Unix seconds when the current (or last) scan started.
    pub started_at: Option<i64>,
    /// Song `.txt` candidates found so far in the current scan.
    pub files_found: u64,
    /// Files that need parsing (new or changed) in the current scan.
    pub to_parse: u64,
    /// Of those, parsed so far.
    pub parsed: u64,
    /// Result of the last finished scan.
    pub last: Option<ScanReport>,
    /// Error that aborted the last scan, if any.
    pub last_error: Option<String>,
    /// The loudness measurement after the scan (see [`LoudnessPass`]).
    #[serde(default)]
    pub loudness: LoudnessPass,
    /// The cover thumbnail pass after the scan (see [`ThumbnailPass`]).
    #[serde(default)]
    pub thumbnails: ThumbnailPass,
}

/// Progress of the background pass that makes the song-select tile
/// thumbnails of covers that have none yet (after a scan; one cover at a
/// time at low priority, pausing while a song is being sung).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ThumbnailPass {
    /// The pass is running.
    pub running: bool,
    /// Covers this pass looks at (those with a thumbnail already are quick).
    pub total: u64,
    /// Of those, done so far.
    pub done: u64,
}

/// Progress of the background loudness measurement that follows a scan:
/// audio files that are new or changed since they were last measured are
/// decoded and measured, a couple at a time at low priority.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LoudnessPass {
    /// The pass is running (it pauses while a song is being sung).
    pub running: bool,
    /// Audio files this pass measures.
    pub total: u64,
    /// Of those, done so far (measured or found unmeasurable).
    pub done: u64,
}

/// Result of a finished scan.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ScanReport {
    /// Unix seconds.
    pub started_at: i64,
    /// Unix seconds.
    pub finished_at: i64,
    pub duration_ms: u64,
    /// Time spent listing directories.
    pub walk_ms: u64,
    /// Time spent reading and parsing changed files (in parallel).
    pub parse_ms: u64,
    /// Time spent writing parsed songs to the index.
    #[serde(default)]
    pub write_ms: u64,
    /// Time spent sniffing the codec of new or changed audio files.
    #[serde(default)]
    pub probe_ms: u64,
    /// `.txt` files seen.
    pub txt_files: u64,
    /// Song files that were new or changed and got (re)parsed.
    pub parsed: u64,
    /// Song files skipped because size and mtime were unchanged.
    pub unchanged: u64,
    /// Song files removed from the index (deleted or no longer songs).
    pub removed: u64,
    /// `.txt` files that are not songs (no `#` header at the start), e.g. readmes.
    pub not_songs: u64,
    /// Files that could not be read.
    pub unreadable: u64,
    /// Library roots that could not be read (their songs were kept).
    pub unavailable_libraries: Vec<String>,
}

/// Response of `POST /api/v1/scan`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ScanStarted {
    /// `true` if this request started a scan, `false` if one was already running.
    pub started: bool,
    pub status: ScanStatus,
}
