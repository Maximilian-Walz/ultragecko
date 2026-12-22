/**
 * Typed client for the server's `/api/v1` (see docs/library-api.md; source of truth
 * crates/server/src/api/types.rs). Only the fields the UI uses are typed.
 */

import type { SongTag } from "@ultragecko/pitch/queue.ts";

export interface ProblemCounts {
  errors: number;
  warnings: number;
  missing_media: number;
}

export interface SongSummary {
  id: string;
  /** `#TITLE` as written (searchable; may hold markers such as "[DUET]"). */
  title: string;
  /** The title to show: without trailing duet, version, junk and featured-artist markers (`shownTitle`). */
  display_title: string;
  artist: string;
  /** The artist line to show (`artistOf`): `artist`, plus "feat. X" from the title. */
  display_artist: string;
  year: number | null;
  languages: string[];
  genres: string[];
  editions: string[];
  /** Whose library the song came from (`#ULTRAGECKO-ORIGIN`), empty if unknown. */
  origins: string[];
  /** `#TAGS` keywords ("Christmas"): the details panel and the tag filter, not chips. */
  keywords: string[];
  duet: boolean;
  playable: boolean;
  has_video: boolean;
  has_cover: boolean;
  /** Changes when the cover file changes; appended to cover URLs (thumbnails are cached for a day). */
  cover_version: string | null;
  /** Quiet labels after the artist ("Duet", "Live", "Spanish", "3:12"); empty for most. */
  tags: SongTag[];
  preview_start_ms: number | null;
  notes_end_ms: number | null;
  problems: ProblemCounts;
  library_id: number;
  path: string;
  added_at: number;
  /** Sniffed audio format (mp3, mp2, mp4, ogg, webm, …), null if unknown/missing. */
  audio_codec: string | null;
  /** The audio is in a format the player can't decode (MPEG Layer I/II); not playable. */
  needs_conversion: boolean;
  /**
   * Integrated loudness of the audio (LUFS, measured by the server after a scan); null until
   * measured, or when the server cannot decode the file. With `peak_db` it gives the playback
   * gain (playback/loudness.ts). Optional: older servers do not send it.
   */
  loudness_lufs?: number | null;
  /** True peak of the audio (dBTP); null exactly when `loudness_lufs` is. */
  peak_db?: number | null;
}

/** What a cover URL needs: the song id and its cover version (cache-busting). */
export interface CoverRef {
  id: string;
  cover_version?: string | null;
}

export interface Page<T> {
  total: number;
  offset: number;
  limit: number;
  items: T[];
}

export type NoteKind = "normal" | "golden" | "freestyle" | "rap" | "rap_golden";

export interface ChartNote {
  kind: NoteKind;
  start_beat: number;
  duration: number;
  pitch: number;
  midi: number;
  text: string;
  start_ms: number | null;
  end_ms: number | null;
}

export interface ChartLine {
  start_beat: number;
  end_beat: number;
  start_ms: number | null;
  end_ms: number | null;
  break_beat: number | null;
  break_ms: number | null;
  text: string;
  notes: ChartNote[];
}

export interface ChartVoice {
  number: number;
  name: string | null;
  lines: ChartLine[];
}

export interface TimeRange {
  start_ms: number;
  end_ms: number;
}

export interface Chart {
  time_units: string;
  bpm: number | null;
  ms_per_beat: number | null;
  gap_ms: number | null;
  start_ms: number | null;
  end_ms: number | null;
  video_gap_ms: number | null;
  preview_start_ms: number | null;
  medley: TimeRange | null;
  notes_range: TimeRange | null;
  voices: ChartVoice[];
}

export type MediaKind = "audio" | "video" | "cover" | "background" | "vocals" | "instrumental";

export interface MediaInfo {
  declared: string;
  available: boolean;
  url: string | null;
  missing_reason: "not_found" | "outside_folder" | null;
}

export interface Diagnostic {
  line: number | null;
  severity: "info" | "warning" | "error";
  kind: string;
  message: string;
}

export interface SongDetail extends SongSummary {
  format_version: string | null;
  parse_ok: boolean;
  diagnostics: Diagnostic[];
  media: Partial<Record<MediaKind, MediaInfo>>;
  txt_url: string;
  chart: Chart;
}

export interface Highscore {
  id: number;
  song_id: string;
  artist: string;
  title: string;
  player: string;
  score: number;
  notes: number;
  golden: number;
  line_bonus: number;
  difficulty: "easy" | "medium" | "hard";
  voice: number | null;
  /** Unix seconds. */
  played_at: number;
  /** Sung on this exact chart (false: an earlier edit of the song, matched by artist + title). */
  same_chart: boolean;
}

export interface NewHighscore {
  player: string;
  score: number;
  notes: number;
  golden: number;
  line_bonus: number;
  difficulty: "easy" | "medium" | "hard";
  voice: number | null;
}

export interface ScanStatus {
  running: boolean;
  phase: string;
  /** Unix seconds when the current (or last) scan started. */
  started_at?: number | null;
  /** Song files found so far in the running scan. */
  files_found?: number;
  /** The last finished scan. */
  last?: { duration_ms: number } | null;
  last_error?: string | null;
  /** The loudness measurement after a scan (audio files measured of total). */
  loudness?: { running: boolean; total: number; done: number };
}

/** `GET /api/v1/library`: the song folder in use (loopback only). */
export interface LibraryInfo {
  /** not_configured: no folder chosen yet; unavailable: the folder cannot be opened (see problem). */
  status: "ready" | "not_configured" | "unavailable";
  /** command_line: --library for this run (overrides the saved folder). */
  source: "command_line" | "saved" | "index" | null;
  path: string | null;
  roots: string[];
  problem: { code: string; message: string } | null;
  songs: number | null;
  scan: ScanStatus | null;
  can_change: boolean;
}

export type SortKey = "relevance" | "artist" | "title" | "year" | "added";

export interface SongQuery {
  q?: string;
  sort?: SortKey;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
  has_video?: boolean;
  playable?: boolean;
  /** Only songs from this origin (folded comparison). */
  origin?: string;
  /** true: only duets; false: no duets. */
  duet?: boolean;
  /** Only songs with this `#TAGS` keyword (folded comparison). */
  keyword?: string;
}

/** An origin (`#ULTRAGECKO-ORIGIN` value) and its number of songs. */
export interface OriginCount {
  value: string;
  count: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  return toJson<T>(await fetch(url, { signal }));
}

async function sendJson<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return toJson<T>(await fetch(url, init));
}

async function toJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let code = "http";
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { code: string; message: string } };
      if (body.error) ({ code, message } = body.error);
    } catch {
      // not JSON
    }
    throw new ApiError(res.status, code, message);
  }
  return (await res.json()) as T;
}

export const api = {
  songs(query: SongQuery, signal?: AbortSignal): Promise<Page<SongSummary>> {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") p.set(k, String(v));
    return getJson(`/api/v1/songs?${p}`, signal);
  },
  song(id: string, signal?: AbortSignal): Promise<SongDetail> {
    return getJson(`/api/v1/songs/${encodeURIComponent(id)}`, signal);
  },
  /** Every origin in the library, by name (empty: no song carries one). */
  origins(signal?: AbortSignal): Promise<OriginCount[]> {
    return getJson<{ items: OriginCount[] }>("/api/v1/origins", signal).then((r) => r.items);
  },
  /** Every `#TAGS` keyword in the library, by name (empty: no song has the header). */
  keywords(signal?: AbortSignal): Promise<OriginCount[]> {
    return getJson<{ items: OriginCount[] }>("/api/v1/keywords", signal).then((r) => r.items);
  },
  scan(): Promise<ScanStatus> {
    return getJson("/api/v1/scan");
  },
  /** Starts a rescan of the library (no-op while one runs). */
  async rescan(): Promise<void> {
    await sendJson("POST", "/api/v1/scan");
  },
  library(): Promise<LibraryInfo> {
    return getJson("/api/v1/library");
  },
  /** Switches to (and saves) the song folder at `path`; ApiError with the reason if unusable. */
  setLibrary(path: string): Promise<LibraryInfo> {
    return sendJson("PUT", "/api/v1/library", { path });
  },
  /** Tries the configured (unavailable) folder again. */
  retryLibrary(): Promise<LibraryInfo> {
    return sendJson("POST", "/api/v1/library/retry");
  },
  mediaUrl(id: string, kind: MediaKind): string {
    return `/api/v1/songs/${encodeURIComponent(id)}/${kind}`;
  },
  /**
   * The cover for drawing it `cssPx` wide: the server sends a cached thumbnail of about that
   * many device pixels (rounded up to a few fixed sizes) instead of the full-size file.
   */
  coverUrl(song: CoverRef, cssPx: number): string {
    const w = Math.max(1, Math.ceil(cssPx * (window.devicePixelRatio || 1)));
    const v = song.cover_version ? `&v=${encodeURIComponent(song.cover_version)}` : "";
    return `${this.mediaUrl(song.id, "cover")}?w=${w}${v}`;
  },
  highscores(song: Pick<SongSummary, "id" | "artist" | "title">, limit = 10, signal?: AbortSignal): Promise<Highscore[]> {
    const p = new URLSearchParams({ song_id: song.id, artist: song.artist, title: song.title, limit: String(limit) });
    return getJson<{ items: Highscore[] }>(`/api/v1/highscores?${p}`, signal).then((r) => r.items);
  },
  async saveHighscores(
    song: Pick<SongSummary, "id" | "artist" | "title">,
    entries: NewHighscore[],
  ): Promise<{ id: number; rank: number }[]> {
    const res = await fetch("/api/v1/highscores", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ song_id: song.id, artist: song.artist, title: song.title, entries }),
    });
    if (!res.ok) throw new ApiError(res.status, "http", `saving highscores: HTTP ${res.status}`);
    return ((await res.json()) as { items: { id: number; rank: number }[] }).items;
  },
  async getSettings(): Promise<Record<string, unknown>> {
    return getJson("/api/v1/settings");
  },
  async putSettings(doc: object): Promise<void> {
    const res = await fetch("/api/v1/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(doc),
    });
    if (!res.ok) throw new ApiError(res.status, "http", `saving settings: HTTP ${res.status}`);
  },
};

/** Human-readable reason why a song cannot be played (needs the detail for specifics). */
export function unplayableReason(s: SongSummary, detail?: SongDetail | null): string {
  if (s.needs_conversion) {
    const file = detail?.media.audio?.declared;
    return `The audio file${file ? ` “${file}”` : ""} is MPEG Layer ${s.audio_codec === "mp1" ? "I" : "II"} audio, which the player can't decode. It needs converting (e.g. to MP3 or Opus) before this song can be sung.`;
  }
  if (detail) {
    const err = detail.diagnostics.find((d) => d.severity === "error");
    if (err) return `Song file error${err.line ? ` (line ${err.line})` : ""}: ${err.message}`;
    const audio = detail.media.audio;
    if (!audio) return "The song file names no audio file.";
    if (!audio.available) return `Audio file missing: ${audio.declared}`;
    if (detail.chart.bpm === null) return "The song file has no valid #BPM.";
  }
  if (s.problems.errors > 0) return "The song file has errors.";
  return "The audio file is missing.";
}
