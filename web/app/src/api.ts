/**
 * Typed client for the server's `/api/v1` (see docs/library-api.md). The library API's
 * types are generated from the server's (crates/server/src/api/types.rs, see the generated
 * file's header); the others here (highscores, library, settings) are typed by hand, only
 * with the fields the UI uses.
 */

import type {
  DiagnosticJson,
  LineJson,
  NoteJson,
  Page,
  ProblemQuery,
  ProblemsResponse,
  ScanStatus,
  SongDetail,
  SongListQuery,
  SongSummary,
  TimeRangeJson,
  ValueCount,
  VoiceJson,
} from "@ultragecko/pitch/api-types.ts";

export type { Chart, MediaInfo, Page, ProblemCounts, ScanStatus, SongDetail, SongSummary, SortKey } from "@ultragecko/pitch/api-types.ts";
export type ChartNote = NoteJson;
export type ChartLine = LineJson;
export type ChartVoice = VoiceJson;
export type TimeRange = TimeRangeJson;
export type Diagnostic = DiagnosticJson;
export type NoteKind = NoteJson["kind"];
export type MediaKind = keyof SongDetail["media"];
/** An origin (`#ULTRAGECKO-ORIGIN` value) or `#TAGS` keyword and its number of songs. */
export type OriginCount = ValueCount;
/** `GET /api/v1/songs` query: every parameter is optional (the server has defaults). */
export type SongQuery = { [K in keyof SongListQuery]?: NonNullable<SongListQuery[K]> };

/** `GET /api/v1/problems` query. */
export type ProblemFilter = { [K in keyof ProblemQuery]?: NonNullable<ProblemQuery[K]> };

/** What a cover URL needs: the song id and its cover version (cache-busting). */
export interface CoverRef {
  id: string;
  cover_version?: string | null;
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
  /** The limit in cents that counted instead of the level ("Precise difficulty"). */
  cents: number | null;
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
  cents: number | null;
  voice: number | null;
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
  problems(query: ProblemFilter): Promise<ProblemsResponse> {
    const p = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
    return getJson(`/api/v1/problems?${p}`);
  },
  /** Absolute path on this computer of a file `problems` names. */
  songFile(libraryId: number, path: string): Promise<string> {
    const p = new URLSearchParams({ library_id: String(libraryId), path });
    return getJson<{ path: string }>(`/api/v1/library/file?${p}`).then((r) => r.path);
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
