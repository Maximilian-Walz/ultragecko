// Client for the guest API on the phone listener (`/guest/v1`, docs/queue-api.md).
import type { Page } from "@ultragecko/pitch/api-types.ts";
import type { GuestSong, OriginCount, QueueEntry, QueueView } from "@ultragecko/pitch/queue.ts";
import { deviceId } from "../identity.ts";

export class GuestApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { "X-Device-Id": deviceId() };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`/guest/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let code = "http";
    let message = `HTTP ${res.status}`;
    try {
      const b = (await res.json()) as { error?: { code: string; message: string } };
      if (b.error) ({ code, message } = b.error);
    } catch {
      // not JSON
    }
    throw new GuestApiError(res.status, code, message);
  }
  return (await res.json()) as T;
}

/** The song filters (null: all songs). */
export interface SongFilters {
  /** true: only duets; false: no duets. */
  duet: boolean | null;
  /** A `#TAGS` keyword. */
  keyword: string | null;
  /** Whose library the song came from. */
  origin: string | null;
}

export const guestApi = {
  songs(q: string, f: SongFilters, offset: number, limit: number, signal?: AbortSignal): Promise<Page<GuestSong>> {
    const p = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (q.trim()) p.set("q", q.trim());
    if (f.origin) p.set("origin", f.origin);
    if (f.duet !== null) p.set("duet", String(f.duet));
    if (f.keyword) p.set("keyword", f.keyword);
    return request("GET", `/songs?${p}`, undefined, signal);
  },
  /** Whose libraries the songs came from (empty: the library has no origins). */
  origins(): Promise<OriginCount[]> {
    return request<{ items: OriginCount[] }>("GET", "/origins").then((r) => r.items);
  },
  /** `#TAGS` keywords in the library (empty: none). */
  keywords(): Promise<OriginCount[]> {
    return request<{ items: OriginCount[] }>("GET", "/keywords").then((r) => r.items);
  },
  song(id: string): Promise<GuestSong> {
    return request("GET", `/songs/${encodeURIComponent(id)}`);
  },
  /** The cover for drawing it `cssPx` wide: a server-side thumbnail of about that many device pixels. */
  coverUrl(song: { id: string; cover_version?: string | null }, cssPx: number): string {
    const w = Math.max(1, Math.ceil(cssPx * (window.devicePixelRatio || 1)));
    const v = song.cover_version ? `&v=${encodeURIComponent(song.cover_version)}` : "";
    return `/guest/v1/songs/${encodeURIComponent(song.id)}/cover?w=${w}${v}`;
  },
  queue(): Promise<QueueView> {
    return request("GET", "/queue");
  },
  add(songId: string, name: string): Promise<QueueEntry> {
    return request("POST", "/queue", { song_id: songId, name });
  },
  remove(entryId: number): Promise<QueueView> {
    return request("DELETE", `/queue/${entryId}`);
  },
  move(entryId: number, direction: "up" | "down"): Promise<QueueView> {
    return request("POST", `/queue/${entryId}/move`, { direction });
  },
  /** Moves somebody else's song up one place for one of this guest's votes. */
  vote(entryId: number): Promise<QueueView> {
    return request("POST", `/queue/${entryId}/vote`);
  },
  /** Asks for a song that is not in the library. */
  requestSong(title: string, artist: string, name: string): Promise<QueueView> {
    return request("POST", "/requests", { title, artist, name });
  },
  /**
   * Joins the open song with this phone, or leaves it. Joining again says that one who was
   * put in by themselves is there, or changes their voice in a duet (`part`, 0-based).
   */
  join(lineupId: number, join: boolean, part?: number): Promise<QueueView> {
    return request("POST", "/lineup", { lineup_id: lineupId, join, part });
  },
  /**
   * Live queue updates (Server-Sent Events). The browser reconnects by itself after network
   * errors but gives up on an HTTP error (e.g. the server restarting); then retry here.
   */
  events(onView: (v: QueueView) => void, onState: (connected: boolean) => void): void {
    const es = new EventSource(`/guest/v1/queue/events?device=${encodeURIComponent(deviceId())}`);
    es.addEventListener("queue", (ev) => {
      onState(true);
      onView(JSON.parse((ev as MessageEvent<string>).data) as QueueView);
    });
    es.onerror = () => {
      onState(false);
      if (es.readyState === EventSource.CLOSED) setTimeout(() => guestApi.events(onView, onState), 3000);
    };
  },
};
