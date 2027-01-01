// Generated from crates/server/src/api/types.rs by ts-rs (crates/server/src/api/types_ts.rs).
// Do not edit: change the Rust types, then run
//   UG_WRITE_API_TYPES=1 cargo test -p ultragecko-server api_types
// (`cargo test` fails while this file is stale).

/**
 * Body of every non-2xx JSON response.
 */
export type ErrorBody = {
  /**
   * The error.
   */
  error: ErrorInfo;
};

/**
 * Error details.
 */
export type ErrorInfo = {
  /**
   * Machine-readable code: `not_found`, `bad_request`, `stale`, `internal`.
   */
  code: string;
  /**
   * Human-readable English message.
   */
  message: string;
};

/**
 * Sort key for [`SongListQuery::sort`].
 */
export type SortKey = "relevance" | "artist" | "title" | "year" | "added";

/**
 * Sort direction.
 */
export type SortOrder = "asc" | "desc";

/**
 * Query string of `GET /api/v1/songs`.
 */
export type SongListQuery = {
  /**
   * Search text. Every word must match (as a prefix) a word of the title,
   * artist, edition, genre, language, year, creator, tags or duet singer
   * names. Accent- and case-insensitive.
   */
  q: string | null;
  /**
   * Sort key; default `relevance` with `q`, else `artist`.
   */
  sort: SortKey | null;
  /**
   * Sort direction, default `asc`.
   */
  order: SortOrder;
  /**
   * Page size, 1..=500, default 50.
   */
  limit: number | null;
  /**
   * Number of items to skip, default 0.
   */
  offset: number | null;
  /**
   * Only songs with this `#LANGUAGE` value (one of possibly several; folded comparison).
   */
  language: string | null;
  /**
   * Only songs with this `#GENRE` value.
   */
  genre: string | null;
  /**
   * Only songs with this `#EDITION` value.
   */
  edition: string | null;
  /**
   * Only songs from this origin (one of the `#ULTRAGECKO-ORIGIN` values,
   * i.e. whose library the song came from when libraries were merged;
   * folded comparison).
   */
  origin: string | null;
  /**
   * Only songs with this `#TAGS` value (folded comparison).
   */
  keyword: string | null;
  /**
   * Only songs from exactly this year.
   */
  year: number | null;
  /**
   * Only songs from this year or later.
   */
  year_from: number | null;
  /**
   * Only songs from this year or earlier.
   */
  year_to: number | null;
  /**
   * `true`: only duets; `false`: only solo songs.
   */
  duet: boolean | null;
  /**
   * `true`: only songs whose video file exists; `false`: only songs without one.
   */
  has_video: boolean | null;
  /**
   * `true`: only playable songs (see [`SongSummary::playable`]); `false`: only unplayable ones.
   */
  playable: boolean | null;
};

/**
 * One page of results.
 */
export type Page<T> = {
  /**
   * Number of matching items over all pages.
   */
  total: number;
  /**
   * Offset of the first item.
   */
  offset: number;
  /**
   * Page size used.
   */
  limit: number;
  /**
   * The items.
   */
  items: Array<T>;
};

/**
 * A song in listings.
 *
 * Songs are identified by content ([`SongSummary::id`]); when several files
 * in the libraries have identical content, listings show one of them (the
 * one with the fewest missing media, then the first by path) and the song
 * detail lists the others under `duplicates`.
 */
export type SongSummary = {
  /**
   * Stable id: 24 hex characters derived from the song text (see docs).
   */
  id: string;
  /**
   * `#TITLE`, or the file name without extension if missing.
   */
  title: string;
  /**
   * The title to show: `title` without trailing duet, version and junk
   * markers such as `[DUET]`, `(Live)` or `[VIDEO]` (see
   * `library::tags`); what they said is in `tags`.
   */
  display_title: string;
  /**
   * `#ARTIST`, or `""` if missing.
   */
  artist: string;
  /**
   * The artist line to show: `artist`, plus `feat. X` when the title named
   * featured artists (they are not in `display_title`).
   */
  display_artist: string;
  /**
   * `#YEAR`.
   */
  year: number | null;
  /**
   * `#LANGUAGE` values.
   */
  languages: Array<string>;
  /**
   * `#GENRE` values.
   */
  genres: Array<string>;
  /**
   * `#EDITION` values.
   */
  editions: Array<string>;
  /**
   * Origins from the `#ULTRAGECKO-ORIGIN` header: whose library the song
   * came from (several when it was in more than one); empty if unknown.
   */
  origins: Array<string>;
  /**
   * `#TAGS` values (free keywords such as `Christmas`); searchable and a
   * filter (`keyword`), not shown as tags.
   */
  keywords: Array<string>;
  /**
   * More than one voice.
   */
  duet: boolean;
  /**
   * Parsed without errors, the audio file exists and is in a format the
   * game can decode (see `needs_conversion`).
   */
  playable: boolean;
  /**
   * The video file exists.
   */
  has_video: boolean;
  /**
   * The cover image exists.
   */
  has_cover: boolean;
  /**
   * Changes when the cover file changes (a short hash of its size and
   * mtime, recorded by the scan); `null` without a cover or before the scan
   * has looked at it. Clients append it to cover URLs (`&v=`), because
   * thumbnails may be cached for a day.
   */
  cover_version: string | null;
  /**
   * What describes this chart's version, in display order (see
   * [`SongTag`]); empty for most songs.
   */
  tags: Array<SongTag>;
  /**
   * Preview start in ms (`#PREVIEWSTART` or medley start), if any.
   */
  preview_start_ms: number | null;
  /**
   * End of the last note in ms, if timing is known.
   */
  notes_end_ms: number | null;
  /**
   * Problem counts.
   */
  problems: ProblemCounts;
  /**
   * Library id (see [`LibraryInfo`]).
   */
  library_id: number;
  /**
   * Path of the `.txt` file, relative to its library root.
   */
  path: string;
  /**
   * Unix seconds when this file was first indexed.
   */
  added_at: number;
  /**
   * Format of the audio file sniffed from its first bytes during the scan:
   * `mp3`, `mp2`, `mp1`, `aac` (ADTS), `mp4`, `ogg`, `flac`, `wav`, `webm`,
   * `unknown`; `null` when the audio file is missing or not yet probed.
   */
  audio_codec: string | null;
  /**
   * The audio file exists but is in a format the game cannot decode (MPEG
   * Layer I/II, often found in files named `.mp3`). Such songs are not
   * `playable` until the file is converted.
   */
  needs_conversion: boolean;
  /**
   * Integrated loudness of the audio file (ITU-R BS.1770 / EBU R128),
   * LUFS, measured by the server after a scan; `null` until measured, or
   * when the file cannot be decoded by the server or is silent. Clients
   * derive their playback gain from it and `peak_db`.
   */
  loudness_lufs: number | null;
  /**
   * True peak of the audio file, dBTP (can be above 0 for clipped
   * masters); `null` exactly when `loudness_lufs` is.
   */
  peak_db: number | null;
};

/**
 * A short quiet label describing a chart's version (shown after the
 * artist). Order: duet, version(s), "known from", then language or length
 * when they are needed to tell same-song charts apart.
 */
export type SongTag = {
  kind: TagKind;
  /**
   * Display text in sentence case: `Duet`, `Live`, `Radio edit`,
   * `Spanish`, `3:12`.
   */
  text: string;
};

/**
 * What a [`SongTag`] says.
 */
export type TagKind = "duet" | "version" | "from" | "language" | "length";

/**
 * Counts of a song's problems.
 */
export type ProblemCounts = {
  /**
   * Parser diagnostics with severity `error`.
   */
  errors: number;
  /**
   * Parser diagnostics with severity `warning`.
   */
  warnings: number;
  /**
   * Declared media files that were not found.
   */
  missing_media: number;
};

/**
 * `GET /api/v1/songs/{id}`.
 */
export type SongDetail = {
  /**
   * `#VERSION` as written, `null` for unversioned (legacy) files.
   */
  format_version: string | null;
  /**
   * Detected text encoding: `utf8`, `utf8_bom`, `utf16_le`, `utf16_be`,
   * `windows1252`, `windows1250`.
   */
  encoding: string;
  /**
   * No diagnostic has severity `error` (independent of media).
   */
  parse_ok: boolean;
  /**
   * All header values.
   */
  headers: HeadersJson;
  /**
   * Every diagnostic from decoding, parsing and validation, in file order.
   */
  diagnostics: Array<DiagnosticJson>;
  /**
   * Media referenced by the headers, keyed by kind (`audio`, `video`,
   * `cover`, `background`, `vocals`, `instrumental`). Kinds not declared are absent.
   */
  media: Partial<Record<"audio" | "video" | "cover" | "background" | "vocals" | "instrumental", MediaInfo>>;
  /**
   * URL of the raw `.txt` file.
   */
  txt_url: string;
  /**
   * Other files with identical content.
   */
  duplicates: Array<FileRef>;
  /**
   * Unix seconds when the file was last modified.
   */
  modified_at: number;
  /**
   * The parsed song, ready for playback.
   */
  chart: Chart;
  /**
   * Stable id: 24 hex characters derived from the song text (see docs).
   */
  id: string;
  /**
   * `#TITLE`, or the file name without extension if missing.
   */
  title: string;
  /**
   * The title to show: `title` without trailing duet, version and junk
   * markers such as `[DUET]`, `(Live)` or `[VIDEO]` (see
   * `library::tags`); what they said is in `tags`.
   */
  display_title: string;
  /**
   * `#ARTIST`, or `""` if missing.
   */
  artist: string;
  /**
   * The artist line to show: `artist`, plus `feat. X` when the title named
   * featured artists (they are not in `display_title`).
   */
  display_artist: string;
  /**
   * `#YEAR`.
   */
  year: number | null;
  /**
   * `#LANGUAGE` values.
   */
  languages: Array<string>;
  /**
   * `#GENRE` values.
   */
  genres: Array<string>;
  /**
   * `#EDITION` values.
   */
  editions: Array<string>;
  /**
   * Origins from the `#ULTRAGECKO-ORIGIN` header: whose library the song
   * came from (several when it was in more than one); empty if unknown.
   */
  origins: Array<string>;
  /**
   * `#TAGS` values (free keywords such as `Christmas`); searchable and a
   * filter (`keyword`), not shown as tags.
   */
  keywords: Array<string>;
  /**
   * More than one voice.
   */
  duet: boolean;
  /**
   * Parsed without errors, the audio file exists and is in a format the
   * game can decode (see `needs_conversion`).
   */
  playable: boolean;
  /**
   * The video file exists.
   */
  has_video: boolean;
  /**
   * The cover image exists.
   */
  has_cover: boolean;
  /**
   * Changes when the cover file changes (a short hash of its size and
   * mtime, recorded by the scan); `null` without a cover or before the scan
   * has looked at it. Clients append it to cover URLs (`&v=`), because
   * thumbnails may be cached for a day.
   */
  cover_version: string | null;
  /**
   * What describes this chart's version, in display order (see
   * [`SongTag`]); empty for most songs.
   */
  tags: Array<SongTag>;
  /**
   * Preview start in ms (`#PREVIEWSTART` or medley start), if any.
   */
  preview_start_ms: number | null;
  /**
   * End of the last note in ms, if timing is known.
   */
  notes_end_ms: number | null;
  /**
   * Problem counts.
   */
  problems: ProblemCounts;
  /**
   * Library id (see [`LibraryInfo`]).
   */
  library_id: number;
  /**
   * Path of the `.txt` file, relative to its library root.
   */
  path: string;
  /**
   * Unix seconds when this file was first indexed.
   */
  added_at: number;
  /**
   * Format of the audio file sniffed from its first bytes during the scan:
   * `mp3`, `mp2`, `mp1`, `aac` (ADTS), `mp4`, `ogg`, `flac`, `wav`, `webm`,
   * `unknown`; `null` when the audio file is missing or not yet probed.
   */
  audio_codec: string | null;
  /**
   * The audio file exists but is in a format the game cannot decode (MPEG
   * Layer I/II, often found in files named `.mp3`). Such songs are not
   * `playable` until the file is converted.
   */
  needs_conversion: boolean;
  /**
   * Integrated loudness of the audio file (ITU-R BS.1770 / EBU R128),
   * LUFS, measured by the server after a scan; `null` until measured, or
   * when the file cannot be decoded by the server or is silent. Clients
   * derive their playback gain from it and `peak_db`.
   */
  loudness_lufs: number | null;
  /**
   * True peak of the audio file, dBTP (can be above 0 for clipped
   * masters); `null` exactly when `loudness_lufs` is.
   */
  peak_db: number | null;
};

/**
 * A file in a library.
 */
export type FileRef = {
  /**
   * Library id.
   */
  library_id: number;
  /**
   * Path relative to the library root.
   */
  path: string;
};

/**
 * One parser diagnostic.
 */
export type DiagnosticJson = {
  /**
   * 1-based line in the decoded text, if tied to a line.
   */
  line: number | null;
  /**
   * `info`, `warning` or `error`.
   */
  severity: "info" | "warning" | "error";
  /**
   * Category in `snake_case`, e.g. `missing_end_marker` (the core parser's `DiagnosticKind`).
   */
  kind: string;
  /**
   * English description.
   */
  message: string;
};

/**
 * A declared media file.
 */
export type MediaInfo = {
  /**
   * The file name as written in the header.
   */
  declared: string;
  /**
   * The file was found (case-insensitively) and can be fetched from `url`.
   */
  available: boolean;
  /**
   * `/api/v1/songs/{id}/{kind}` when available.
   */
  url: string | null;
  /**
   * Why it is not available: `not_found` or `outside_folder` (the header
   * points outside the song folder; such files are never served).
   */
  missing_reason: "not_found" | "outside_folder" | null;
  /**
   * Audio only: the sniffed format (see [`SongSummary::audio_codec`]).
   */
  codec: string | null;
};

/**
 * All header values, in the units written in the file (see [`Chart`] for ms).
 */
export type HeadersJson = {
  title: string | null;
  artist: string | null;
  audio: string | null;
  mp3: string | null;
  bpm: number | null;
  gap: number | null;
  video: string | null;
  video_gap: number | null;
  cover: string | null;
  background: string | null;
  vocals: string | null;
  instrumental: string | null;
  start: number | null;
  end: number | null;
  preview_start: number | null;
  medley_start_beat: number | null;
  medley_end_beat: number | null;
  medley_start: number | null;
  medley_end: number | null;
  calc_medley: boolean | null;
  language: Array<string>;
  genre: Array<string>;
  edition: Array<string>;
  creator: Array<string>;
  tags: Array<string>;
  year: number | null;
  /**
   * `#P1`…`#P9` names keyed by voice number.
   */
  voice_names: { [key in number]: string };
  provided_by: string | null;
  comment: string | null;
  rendition: string | null;
  audio_url: string | null;
  video_url: string | null;
  cover_url: string | null;
  background_url: string | null;
  /**
   * Unknown, duplicate or unparsable headers as `[KEY, value]` pairs in file order.
   */
  extra: Array<[string, string]>;
};

/**
 * The playable form of a song. All `*_ms` values are milliseconds from the
 * start of the audio file and are `null` when the song has no valid `#BPM`
 * (such a song is not playable).
 */
export type Chart = {
  /**
   * `legacy` (unversioned and 1.x: `#BPM` counts quarter beats, `#START`,
   * `#PREVIEWSTART` and `#VIDEOGAP` are seconds) or `v2` (2.x draft).
   */
  time_units: string;
  /**
   * `#BPM` as written.
   */
  bpm: number | null;
  /**
   * Duration of one beat in ms (already accounts for `time_units`).
   */
  ms_per_beat: number | null;
  /**
   * Time of beat 0 (`#GAP`, default 0).
   */
  gap_ms: number | null;
  /**
   * `#START` in ms: where playback should begin.
   */
  start_ms: number | null;
  /**
   * `#END` in ms: where playback should stop.
   */
  end_ms: number | null;
  /**
   * `#VIDEOGAP` in ms (USDX semantics): video time = audio time + gap, so a
   * positive gap skips into the video.
   */
  video_gap_ms: number | null;
  /**
   * Song-selection preview start in ms (`#PREVIEWSTART`, else medley start).
   */
  preview_start_ms: number | null;
  /**
   * Medley section, if declared.
   */
  medley: TimeRangeJson | null;
  /**
   * First note start to last note end over all voices.
   */
  notes_range: TimeRangeJson | null;
  /**
   * Voices sorted by number; one voice for solo songs.
   */
  voices: Array<VoiceJson>;
};

/**
 * A time span in ms.
 */
export type TimeRangeJson = {
  start_ms: number;
  end_ms: number;
};

/**
 * One singer's part.
 */
export type VoiceJson = {
  /**
   * 1..=9.
   */
  number: number;
  /**
   * `#Pn` name, if any.
   */
  name: string | null;
  /**
   * Lines (phrases) in order. Lines without notes are omitted.
   */
  lines: Array<LineJson>;
};

/**
 * A line (phrase).
 */
export type LineJson = {
  /**
   * First note start beat.
   */
  start_beat: number;
  /**
   * Last note end beat (exclusive).
   */
  end_beat: number;
  start_ms: number | null;
  end_ms: number | null;
  /**
   * Beat of the `-` line break that ends this line (`null` for the last line).
   */
  break_beat: number | null;
  break_ms: number | null;
  /**
   * Concatenated note texts.
   */
  text: string;
  notes: Array<NoteJson>;
};

/**
 * A note.
 */
export type NoteJson = {
  /**
   * `normal`, `golden`, `freestyle`, `rap` or `rap_golden`.
   */
  kind: "normal" | "golden" | "freestyle" | "rap" | "rap_golden";
  start_beat: number;
  /**
   * Beats; may be 0.
   */
  duration: number;
  /**
   * UltraStar pitch (semitones relative to C4).
   */
  pitch: number;
  /**
   * MIDI note number (`pitch + 60`).
   */
  midi: number;
  /**
   * Lyric exactly as written; spaces mark word boundaries, `~` continues a syllable.
   */
  text: string;
  start_ms: number | null;
  end_ms: number | null;
};

/**
 * Query string of `GET /api/v1/problems`.
 */
export type ProblemQuery = {
  /**
   * Which songs to list: `all` (default: errors, warnings, missing media,
   * audio that needs conversion, or duplicates), `errors`, `warnings`,
   * `missing_media`, `duplicates`, `unplayable`, `needs_conversion`, or
   * `same_song`: every file of a song there is more than once (identical or
   * not), sorted by song. A duet, another version (live, radio edit, ...)
   * or another language is another song. `warnings` leaves out files with
   * nothing but old notations (`deprecated`).
   */
  filter: string | null;
  /**
   * Only songs that can (`true`) or cannot be played.
   */
  playable: boolean | null;
  /**
   * Only songs with a diagnostic of this kind (e.g. `missing_end_marker`).
   */
  kind: string | null;
  /**
   * Only songs missing this media kind.
   */
  missing: string | null;
  /**
   * Page size, 1..=500, default 50.
   */
  limit: number | null;
  /**
   * Offset, default 0.
   */
  offset: number | null;
};

/**
 * `GET /api/v1/problems`.
 */
export type ProblemsResponse = {
  /**
   * Files the last scans could not read (only on the first page).
   */
  unreadable: Array<UnreadableFile>;
  /**
   * Number of matching items over all pages.
   */
  total: number;
  /**
   * Offset of the first item.
   */
  offset: number;
  /**
   * Page size used.
   */
  limit: number;
  /**
   * The items.
   */
  items: Array<ProblemEntry>;
};

/**
 * A song file with problems.
 */
export type ProblemEntry = {
  id: string;
  title: string;
  artist: string;
  library_id: number;
  path: string;
  playable: boolean;
  /**
   * The audio exists, but in a format the game cannot decode (MPEG Layer I/II).
   */
  needs_conversion: boolean;
  problems: ProblemCounts;
  /**
   * Warnings and errors (info diagnostics are only in the song detail).
   */
  diagnostics: Array<DiagnosticJson>;
  /**
   * Media declared but not available.
   */
  missing_media: Array<MissingMedia>;
  /**
   * This file has the same content as the listed song `id` and is hidden from listings.
   */
  duplicate: boolean;
  /**
   * The notes go on this long (ms) after the audio has ended: the audio is
   * cut short, or the notes' timing is wrong. Known once the loudness pass
   * has decoded the file.
   */
  cut_short_ms: number | null;
};

/**
 * A declared but unavailable media file.
 */
export type MissingMedia = {
  /**
   * Media kind.
   */
  kind: string;
  /**
   * The header value.
   */
  declared: string;
  /**
   * `not_found` or `outside_folder`.
   */
  reason: string;
};

/**
 * A file the scanner could not read or index.
 */
export type UnreadableFile = {
  library_id: number;
  /**
   * Relative path (may be lossy if the name is not valid UTF-8).
   */
  path: string;
  message: string;
};

/**
 * `GET /api/v1/stats`.
 */
export type LibraryStats = {
  /**
   * Distinct songs (by id) – what listings show.
   */
  songs: number;
  /**
   * Indexed song files, including duplicates.
   */
  files: number;
  /**
   * Files whose content duplicates another file.
   */
  duplicate_files: number;
  /**
   * Distinct songs that are playable.
   */
  playable: number;
  duets: number;
  with_video: number;
  /**
   * Distinct songs with at least one error diagnostic.
   */
  with_errors: number;
  /**
   * Distinct songs with at least one warning diagnostic.
   */
  with_warnings: number;
  /**
   * Distinct songs whose audio needs converting before it can be played.
   */
  needs_conversion: number;
  /**
   * Distinct songs missing a declared file, per media kind.
   */
  missing_media: { [key in string]: number };
  /**
   * Song files per detected encoding.
   */
  encodings: { [key in string]: number };
  /**
   * Most common languages, genres and editions (top 20 each, by song count).
   */
  languages: Array<ValueCount>;
  genres: Array<ValueCount>;
  editions: Array<ValueCount>;
  /**
   * Songs per origin (`#ULTRAGECKO-ORIGIN` value), most common first.
   */
  origins: Array<ValueCount>;
  /**
   * Songs per diagnostic `severity/kind`, e.g. `error/missing_end_marker`.
   */
  diagnostics: Array<ValueCount>;
  /**
   * Configured library roots.
   */
  libraries: Array<LibraryInfo>;
  /**
   * The scanner's state.
   */
  scan: ScanStatus;
};

/**
 * `GET /api/v1/origins` (and `/guest/v1/origins`): every origin
 * (`#ULTRAGECKO-ORIGIN` value) with its number of songs, by name.
 */
export type OriginsResponse = {
  items: Array<ValueCount>;
};

/**
 * A value and how many songs have it.
 */
export type ValueCount = {
  value: string;
  count: number;
};

/**
 * A library root. Its local path is not exposed; `name` is the directory name.
 */
export type LibraryInfo = {
  id: number;
  name: string;
  /**
   * Indexed song files.
   */
  files: number;
  /**
   * The root was readable at the last scan.
   */
  available: boolean;
};

/**
 * `GET /api/v1/scan`, `POST /api/v1/scan`, and part of the stats.
 */
export type ScanStatus = {
  /**
   * A scan is in progress.
   */
  running: boolean;
  /**
   * `idle`, `walking` (listing files), `parsing`, `writing` or `finishing`.
   */
  phase: string;
  /**
   * Unix seconds when the current (or last) scan started.
   */
  started_at: number | null;
  /**
   * Song `.txt` candidates found so far in the current scan.
   */
  files_found: number;
  /**
   * Files that need parsing (new or changed) in the current scan.
   */
  to_parse: number;
  /**
   * Of those, parsed so far.
   */
  parsed: number;
  /**
   * Result of the last finished scan.
   */
  last: ScanReport | null;
  /**
   * Error that aborted the last scan, if any.
   */
  last_error: string | null;
  /**
   * The loudness measurement after the scan (see [`LoudnessPass`]).
   */
  loudness: LoudnessPass;
  /**
   * The cover thumbnail pass after the scan (see [`ThumbnailPass`]).
   */
  thumbnails: ThumbnailPass;
};

/**
 * Progress of the background pass that makes the song-select tile
 * thumbnails of covers that have none yet (after a scan; one cover at a
 * time at low priority, pausing while a song is being sung).
 */
export type ThumbnailPass = {
  /**
   * The pass is running.
   */
  running: boolean;
  /**
   * Covers this pass looks at (those with a thumbnail already are quick).
   */
  total: number;
  /**
   * Of those, done so far.
   */
  done: number;
};

/**
 * Progress of the background loudness measurement that follows a scan:
 * audio files that are new or changed since they were last measured are
 * decoded and measured, a couple at a time at low priority.
 */
export type LoudnessPass = {
  /**
   * The pass is running (it pauses while a song is being sung).
   */
  running: boolean;
  /**
   * Audio files this pass measures.
   */
  total: number;
  /**
   * Of those, done so far (measured or found unmeasurable).
   */
  done: number;
};

/**
 * Result of a finished scan.
 */
export type ScanReport = {
  /**
   * Unix seconds.
   */
  started_at: number;
  /**
   * Unix seconds.
   */
  finished_at: number;
  duration_ms: number;
  /**
   * Time spent listing directories.
   */
  walk_ms: number;
  /**
   * Time spent reading and parsing changed files (in parallel).
   */
  parse_ms: number;
  /**
   * Time spent writing parsed songs to the index.
   */
  write_ms: number;
  /**
   * Time spent sniffing the codec of new or changed audio files.
   */
  probe_ms: number;
  /**
   * `.txt` files seen.
   */
  txt_files: number;
  /**
   * Song files that were new or changed and got (re)parsed.
   */
  parsed: number;
  /**
   * Song files skipped because size and mtime were unchanged.
   */
  unchanged: number;
  /**
   * Song files removed from the index (deleted or no longer songs).
   */
  removed: number;
  /**
   * `.txt` files that are not songs (no `#` header at the start), e.g. readmes.
   */
  not_songs: number;
  /**
   * Files that could not be read.
   */
  unreadable: number;
  /**
   * Library roots that could not be read (their songs were kept).
   */
  unavailable_libraries: Array<string>;
};

/**
 * Response of `POST /api/v1/scan`.
 */
export type ScanStarted = {
  /**
   * `true` if this request started a scan, `false` if one was already running.
   */
  started: boolean;
  status: ScanStatus;
};
