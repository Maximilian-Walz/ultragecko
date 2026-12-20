//! The plan file (`plan.json`): every type that `plan` writes and `apply`
//! reads. Paths of source files are absolute; paths inside the destination
//! are relative to it and `/`-separated.

use std::{collections::BTreeMap, path::PathBuf};

use serde::{Deserialize, Serialize};

/// Bump when the meaning of the plan changes; `apply` refuses other versions.
pub const PLAN_FORMAT: u32 = 1;

/// One `--source DIR=ORIGIN`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SourceSpec {
    /// Absolute source root.
    pub root: PathBuf,
    /// Who the songs under this root belong to (e.g. `Juno`).
    pub origin: String,
}

/// How a winner is chosen among duplicates of one song.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Policy {
    /// Best quality facts win (see `planner::quality_criteria`).
    #[default]
    Quality,
    /// The first `--source` with a playable copy wins; quality breaks ties.
    SourceOrder,
    /// The newest `.txt` (mtime) with a playable copy wins; quality breaks ties.
    Newest,
    /// Only exact duplicates (same chart and same media) are merged; every
    /// other copy is kept as its own song.
    KeepAll,
}

impl Policy {
    pub const ALL: [Self; 4] = [
        Self::Quality,
        Self::SourceOrder,
        Self::Newest,
        Self::KeepAll,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Quality => "quality",
            Self::SourceOrder => "source-order",
            Self::Newest => "newest",
            Self::KeepAll => "keep-all",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.as_str() == s)
    }

    pub fn describe(self) -> &'static str {
        match self {
            Self::Quality => {
                "the copy with the best facts wins, compared in this order: chart parses without \
                 errors; audio present and playable; media complete (not truncated); notes fit \
                 into the audio; video playable (else convertible, else none); video resolution; \
                 audio quality; fewer chart warnings; golden notes; cover present; cover size; \
                 newer .txt; earlier --source; path"
            }
            Self::SourceOrder => {
                "the copy from the earliest --source that has a chart without errors and its audio \
                 wins; the quality order breaks ties within a source"
            }
            Self::Newest => {
                "the copy with the newest .txt (modification time) among those with a chart \
                 without errors and audio wins; the quality order breaks ties"
            }
            Self::KeepAll => {
                "only exact copies (same chart text and byte-identical media) are merged; every \
                 other copy is kept as a separate song"
            }
        }
    }
}

/// Line ending policy for written charts.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Eol {
    /// `\n` (what the format specification recommends).
    #[default]
    Lf,
    /// `\r\n`.
    Crlf,
    /// Keep each file's dominant line ending.
    Keep,
}

/// The individually switchable fix rules. Names are the CLI names
/// (`--rule NAME=off`).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rules {
    /// Write charts as UTF-8 without BOM and drop `#ENCODING`.
    pub utf8: bool,
    /// Line endings (see [`Eol`]); `keep` disables the rule.
    pub eol: Eol,
    /// Repair UTF-8 text that was mis-decoded as Windows-1252/Latin-1 and saved again.
    pub mojibake: bool,
    /// Map `#LANGUAGE` variants (`Englisch`, `Deutsch`, `Detusch`, ...) to English names.
    pub language: bool,
    /// Unify the letter case of `#GENRE` and `#EDITION` values across the library.
    pub metadata_case: bool,
    /// Write `P1`/`P2` markers into duets whose markers were lost.
    pub explicit_duet: bool,
    /// Move a `#VERSION` that is not a format version into `#COMMENT`; complete `1.0` to `1.0.0`.
    pub invalid_version: bool,
    /// Fix media references that match a file only ignoring case/Unicode normalisation.
    pub media_case: bool,
    /// Drop references to media files that do not exist (audio references are kept).
    pub drop_missing_media: bool,
    /// Write the parser's corrections (trimmed overlapping notes, moved line breaks) into the file.
    pub parser_corrections: bool,
    /// Name folders and files `Artist - Title` with characters safe on Windows/FAT/ext4.
    pub naming: bool,
    /// Do not copy junk (macOS/Windows metadata, editor backups, scripts).
    pub junk: bool,
    /// Do not copy highscore files (`.sco`).
    pub highscores: bool,
    /// Record origins in `#ULTRAGECKO-ORIGIN`.
    pub origin_header: bool,
    /// Do not copy files in song folders that no chart references.
    pub drop_unreferenced: bool,
    /// Convert media the game cannot play (the only lossy operation).
    pub convert_media: bool,
}

impl Default for Rules {
    fn default() -> Self {
        Self {
            utf8: true,
            eol: Eol::Lf,
            mojibake: true,
            language: true,
            metadata_case: true,
            explicit_duet: true,
            invalid_version: true,
            media_case: true,
            drop_missing_media: true,
            parser_corrections: true,
            naming: true,
            junk: true,
            highscores: true,
            origin_header: true,
            drop_unreferenced: false,
            convert_media: true,
        }
    }
}

/// Rule names for the CLI and the report, with one-line descriptions.
pub const RULES: [(&str, &str); 16] = [
    ("utf8", "write charts as UTF-8 without BOM, drop #ENCODING"),
    ("eol", "line endings: lf (default), crlf or keep"),
    (
        "mojibake",
        "repair UTF-8 text mis-decoded as Windows-1252/Latin-1",
    ),
    (
        "language",
        "normalise #LANGUAGE names (Englisch -> English, ...)",
    ),
    (
        "metadata_case",
        "unify letter case of #GENRE/#EDITION values",
    ),
    (
        "explicit_duet",
        "write P1/P2 markers into duets that lost them",
    ),
    (
        "invalid_version",
        "move a non-version #VERSION into #COMMENT",
    ),
    (
        "media_case",
        "fix media references that differ only in case/Unicode form",
    ),
    (
        "drop_missing_media",
        "drop references to missing media (not audio)",
    ),
    (
        "parser_corrections",
        "write the parser's corrections into the chart",
    ),
    (
        "naming",
        "name folders/files 'Artist - Title' with safe characters",
    ),
    ("junk", "do not copy junk files"),
    ("highscores", "do not copy .sco highscore files"),
    ("origin_header", "record origins in #ULTRAGECKO-ORIGIN"),
    (
        "drop_unreferenced",
        "do not copy files no chart references (default off)",
    ),
    (
        "convert_media",
        "convert audio/video the game cannot play (lossy)",
    ),
];

impl Rules {
    /// Sets a rule from `name=value` (`on`/`off`, or `lf`/`crlf`/`keep` for `eol`).
    pub fn set(&mut self, spec: &str) -> Result<(), String> {
        let (name, value) = spec
            .split_once('=')
            .ok_or_else(|| format!("rule {spec:?}: expected NAME=on|off"))?;
        let name = name.trim().replace('-', "_");
        let value = value.trim().to_ascii_lowercase();
        if name == "eol" {
            self.eol = match value.as_str() {
                "lf" => Eol::Lf,
                "crlf" => Eol::Crlf,
                "keep" | "off" => Eol::Keep,
                _ => {
                    return Err(format!(
                        "rule eol: expected lf, crlf or keep, got {value:?}"
                    ));
                }
            };
            return Ok(());
        }
        let on = match value.as_str() {
            "on" | "true" | "yes" | "1" => true,
            "off" | "false" | "no" | "0" => false,
            _ => return Err(format!("rule {name}: expected on or off, got {value:?}")),
        };
        let slot = match name.as_str() {
            "utf8" => &mut self.utf8,
            "mojibake" => &mut self.mojibake,
            "language" => &mut self.language,
            "metadata_case" => &mut self.metadata_case,
            "explicit_duet" => &mut self.explicit_duet,
            "invalid_version" => &mut self.invalid_version,
            "media_case" => &mut self.media_case,
            "drop_missing_media" => &mut self.drop_missing_media,
            "parser_corrections" => &mut self.parser_corrections,
            "naming" => &mut self.naming,
            "junk" => &mut self.junk,
            "highscores" => &mut self.highscores,
            "origin_header" => &mut self.origin_header,
            "drop_unreferenced" => &mut self.drop_unreferenced,
            "convert_media" => &mut self.convert_media,
            _ => {
                let names: Vec<&str> = RULES.iter().map(|r| r.0).collect();
                return Err(format!(
                    "unknown rule {name:?}; rules: {}",
                    names.join(", ")
                ));
            }
        };
        *slot = on;
        Ok(())
    }
}

/// Everything that shapes a plan besides the sources.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PlanOptions {
    pub policy: Policy,
    /// Combine the winner's chart with a loser's video/cover/background when safe.
    pub combine: bool,
    pub rules: Rules,
}

impl Default for PlanOptions {
    fn default() -> Self {
        Self {
            policy: Policy::Quality,
            combine: true,
            rules: Rules::default(),
        }
    }
}

/// A source file as seen while planning.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ns: i64,
}

/// What ffprobe (or the cheap sniffer) found in a media file.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct MediaFacts {
    /// ffprobe `format_name` (e.g. `mov,mp4,m4a,3gp,3g2,mj2`, `avi`, `mp3`).
    pub container: String,
    /// Codec of the first real video stream (attached pictures excluded).
    pub video_codec: Option<String>,
    /// Codec of the first audio stream.
    pub audio_codec: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_s: Option<f64>,
    /// Overall bit rate in bit/s.
    pub bit_rate: Option<u64>,
    /// Audio stream bit rate in bit/s.
    pub audio_bit_rate: Option<u64>,
    pub interlaced: bool,
    /// ffprobe could not read the file (message), e.g. `moov atom not found`.
    pub error: Option<String>,
    /// Errors when decoding the last seconds (sign of a truncated file).
    pub tail_error: Option<String>,
}

/// Role of a file in a song folder.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Chart,
    Audio,
    Video,
    Cover,
    Background,
    Vocals,
    Instrumental,
    /// A file in the song folder that no chart references.
    Extra,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chart => "chart",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Cover => "cover",
            Self::Background => "background",
            Self::Vocals => "vocals",
            Self::Instrumental => "instrumental",
            Self::Extra => "extra",
        }
    }
}

/// How a declared media reference matched a file.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Resolution {
    Exact,
    /// Matched only ignoring case or Unicode normalisation.
    CaseOnly,
    /// Matched (uniquely) only after mapping characters FAT/Windows cannot
    /// store (`?` stored as macOS SFM `U+F025`, ...), repairing mojibake or
    /// removing a sync-conflict suffix (`_DiskStation_…_CaseConflict`).
    Loose,
    Missing,
    /// `..`, absolute path or URL.
    Outside,
}

/// A media reference of a candidate chart.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct MediaRef {
    pub role: Role,
    /// Header value as written.
    pub declared: String,
    pub resolution: Resolution,
    /// Absolute path of the file found.
    pub file: Option<PathBuf>,
    pub size: Option<u64>,
    pub sha256: Option<String>,
    pub facts: Option<MediaFacts>,
}

/// Playability of a media file in the game (Chromium).
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Playability {
    /// Missing, unreadable or not media at all.
    None,
    /// Readable but Chromium cannot play it; convertible with ffmpeg.
    NeedsConversion,
    /// Plays as is.
    Playable,
}

/// Comparable quality facts of a candidate.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Quality {
    /// No error diagnostics.
    pub chart_ok: bool,
    pub errors: usize,
    pub warnings: usize,
    pub note_count: usize,
    pub golden_notes: usize,
    pub duet: bool,
    pub audio: Option<Playability>,
    pub audio_codec: Option<String>,
    pub audio_kbps: Option<u32>,
    pub audio_lossless: bool,
    pub audio_duration_s: Option<f64>,
    pub video: Option<Playability>,
    pub video_codec: Option<String>,
    pub video_container: Option<String>,
    pub video_height: Option<u32>,
    pub video_width: Option<u32>,
    pub video_kbps: Option<u32>,
    pub cover: bool,
    pub cover_px: Option<(u32, u32)>,
    /// End of the last note, seconds from audio start.
    pub notes_end_s: Option<f64>,
    /// Notes end within the audio (+1 s); `None` if unknown.
    pub notes_fit_audio: Option<bool>,
    /// Some referenced media looks truncated or unreadable.
    pub media_incomplete: bool,
    pub txt_mtime_ns: i64,
}

/// One chart (`.txt` file) found in a source.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Candidate {
    pub id: usize,
    /// Index into [`Plan::sources`].
    pub source: usize,
    pub origin: String,
    /// Absolute path of the `.txt`.
    pub txt: PathBuf,
    /// Path relative to the source root.
    pub rel: String,
    pub stamp: FileStamp,
    pub sha256: String,
    /// The content-derived song id (same as the server index).
    pub chart_id: String,
    pub artist: String,
    pub title: String,
    /// Normalised title used for grouping.
    pub title_key: String,
    /// Normalised primary artists used for grouping.
    pub artist_keys: Vec<String>,
    /// Markers that make a different song: `duet`, `live`, `acoustic`, ...
    pub variant: Vec<String>,
    pub encoding: String,
    pub media: Vec<MediaRef>,
    pub quality: Quality,
}

/// How a duplicate relates to the winner of its group.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Relation {
    /// Same chart text and byte-identical media.
    Identical,
    /// Same chart text, some media differ.
    SameChartDifferentMedia,
    /// Another chart of the same recording (name matches, audio duration agrees).
    DifferentChart,
}

impl Relation {
    pub fn label(self) -> &'static str {
        match self {
            Self::Identical => "identical",
            Self::SameChartDifferentMedia => "same chart, different media",
            Self::DifferentChart => "different chart of the same recording",
        }
    }
}

/// A non-winning copy.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Loser {
    pub candidate: usize,
    pub relation: Relation,
    /// Why it lost, in plain words.
    pub reason: String,
}

/// Copies of one song (one "slot"): a winner and the copies it replaces.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DuplicateGroup {
    pub id: usize,
    pub name: String,
    /// The most different relation among the losers.
    pub class: Relation,
    pub winner: usize,
    pub losers: Vec<Loser>,
    /// Parts taken from losers (e.g. a video), with the reason.
    pub borrowed: Vec<String>,
    /// Combinations that were considered but rejected, with the reason.
    pub not_borrowed: Vec<String>,
}

/// Several distinct versions of the same name (e.g. solo and duet, or
/// different recordings), all kept.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct VersionCluster {
    pub name: String,
    /// The winners of the versions.
    pub kept: Vec<usize>,
    pub why: String,
}

/// What `apply` does with one destination file.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    /// Copy bit for bit from `src`.
    Copy,
    /// Write the chart prepared in the plan directory (`charts/…`).
    Chart { chart: String },
    /// Run ffmpeg (`args` contain `{in}` and `{out}` placeholders).
    Convert {
        what: String,
        args: Vec<String>,
        /// Source duration, for the verification of the output.
        duration_s: Option<f64>,
        estimated_s: f64,
    },
}

/// One file of the destination library.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PlannedFile {
    /// Relative to the destination.
    pub dest: String,
    /// Absolute source path (`None` for charts written from the plan).
    pub src: Option<PathBuf>,
    pub role: Role,
    /// Source size/mtime at planning time.
    pub src_stamp: Option<FileStamp>,
    /// Expected size and hash of the destination file (`None` for conversions).
    pub size: Option<u64>,
    pub sha256: Option<String>,
    pub action: Action,
}

/// A fix applied to one chart, before and after.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Fix {
    pub rule: String,
    pub before: String,
    pub after: String,
}

/// One song of the destination library.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PlannedSong {
    /// Destination folder, relative.
    pub dir: String,
    /// The chart file, relative to the destination.
    pub txt: String,
    /// The winning candidate.
    pub candidate: usize,
    pub group: Option<usize>,
    pub origins: Vec<String>,
    pub artist: String,
    pub title: String,
    pub fixes: Vec<Fix>,
    /// Problems that remain (the song is copied anyway), e.g. "audio missing".
    pub remaining: Vec<String>,
    /// Whether the chart is expected to be playable after apply.
    pub playable: bool,
}

/// Why a source file is not copied.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    /// `.DS_Store`, `._*` AppleDouble files.
    MacosMetadata,
    /// `Thumbs.db`, `desktop.ini`.
    WindowsMetadata,
    /// `.txt_bak`, `.bak`, `.txt.new`, `.txd`, `~` files.
    EditorBackup,
    /// `.py`, `.sh`, `.bat`, ...
    Script,
    /// UltraStar highscores (`.sco`).
    Highscore,
    /// A `.txt` that is not a song (readme) or too large.
    NotASong,
    /// A folder with files but no song chart.
    NoChart,
    /// Hidden folder that is not a source root.
    HiddenFolder,
    /// Symbolic link (not followed).
    Symlink,
    /// Could not be read.
    Unreadable,
    /// The chart lost against a duplicate (see the groups).
    DuplicateLoser,
    /// Not referenced by the winning chart (only with `drop_unreferenced`).
    Unreferenced,
    /// A file of a losing duplicate's folder.
    LoserFolderFile,
}

impl SkipReason {
    pub fn label(self) -> &'static str {
        match self {
            Self::MacosMetadata => "macOS metadata (.DS_Store, ._*)",
            Self::WindowsMetadata => "Windows metadata (Thumbs.db, desktop.ini)",
            Self::EditorBackup => "editor backups / inactive chart copies",
            Self::Script => "scripts",
            Self::Highscore => "UltraStar highscore files (.sco)",
            Self::NotASong => ".txt files that are not songs",
            Self::NoChart => "folders without a chart",
            Self::HiddenFolder => "hidden folders that are not sources",
            Self::Symlink => "symbolic links",
            Self::Unreadable => "unreadable files",
            Self::DuplicateLoser => "charts that lost against a duplicate",
            Self::Unreferenced => "files no chart references",
            Self::LoserFolderFile => "media of losing duplicates",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Skipped {
    pub path: PathBuf,
    pub size: u64,
    pub reason: SkipReason,
}

/// Kinds of suspicious findings.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum SuspectKind {
    /// The last notes are after the end of the audio.
    NotesPastAudio,
    /// ffprobe cannot read the file.
    UnreadableMedia,
    /// Decoding the end of the file fails: probably truncated.
    Truncated,
    /// Size or mtime changed while planning (copy in progress?).
    ChangedDuringPlanning,
    /// Media missing in a folder that was written very recently.
    MissingInRecentFolder,
    /// Empty file.
    EmptyFile,
    /// Unreadable chart / no audio / chart with errors.
    UnplayableChart,
    /// The decoder complains near the end of the file (often harmless:
    /// trailing tags or garbage, seek artefacts).
    DecodeWarnings,
}

impl SuspectKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::NotesPastAudio => "notes run past the end of the audio",
            Self::UnreadableMedia => "media files ffprobe cannot read",
            Self::Truncated => "media that looks truncated (shorter than its own header says)",
            Self::ChangedDuringPlanning => "files that changed while planning",
            Self::MissingInRecentFolder => {
                "missing media in folders written in the last hour while the source was still being written"
            }
            Self::EmptyFile => "empty files",
            Self::UnplayableChart => "songs that will not be playable",
            Self::DecodeWarnings => {
                "decoder warnings near the end of a file (usually harmless trailing data or \
                 seek artefacts; listed in case a copy was cut off)"
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Suspect {
    pub kind: SuspectKind,
    pub path: PathBuf,
    pub detail: String,
}

/// What lossy-but-transparent re-encoding could save (not done).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct SavingsEstimate {
    pub item: String,
    pub files: usize,
    pub bytes_now: u64,
    pub bytes_after: u64,
    pub how: String,
}

/// Totals for the report.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Totals {
    pub source_bytes: u64,
    pub source_files: usize,
    pub dest_bytes_estimate: u64,
    pub dest_files: usize,
    pub skipped_bytes: u64,
    pub conversion_seconds_estimate: f64,
    /// Encoder speed measured while planning (× realtime), if measured.
    pub video_encode_speed: Option<f64>,
}

/// The whole plan.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Plan {
    pub format: u32,
    /// Random-ish id; `apply` records it in the destination to allow resuming.
    pub id: String,
    pub created_at: i64,
    pub dest: PathBuf,
    pub sources: Vec<SourceSpec>,
    pub options: PlanOptions,
    pub candidates: Vec<Candidate>,
    pub groups: Vec<DuplicateGroup>,
    pub versions: Vec<VersionCluster>,
    pub songs: Vec<PlannedSong>,
    /// Every destination file, sorted by path.
    pub files: Vec<PlannedFile>,
    pub skipped: Vec<Skipped>,
    pub suspects: Vec<Suspect>,
    pub savings: Vec<SavingsEstimate>,
    /// Notes about tools and limits (e.g. "no lossless image optimiser installed").
    pub notes: Vec<String>,
    /// Counts of #LANGUAGE values after the fixes.
    pub languages_after: BTreeMap<String, usize>,
    pub totals: Totals,
}
