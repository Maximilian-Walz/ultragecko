// Wire types of the party song queue, shared by the phone page (web/mic, /guest/v1) and
// the game UI (web/app, /api/v1/queue). Mirrors crates/server/src/queue/ (the source of
// truth) and docs/queue-api.md.

export interface QueueConfig {
  /** Guests may add songs. */
  enabled: boolean;
  /** The game starts the next queued song after the results screen (with a countdown). */
  auto_advance: boolean;
  /** Songs one guest may have waiting. */
  max_per_guest: number;
}

/** The song fields a queue entry keeps. */
export interface QueueSong {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  duet: boolean;
  has_cover: boolean;
  /** Changes when the cover file changes (as of adding the song); for cover URLs (`&v=`). */
  cover_version?: string | null;
  /** Label telling the song apart from others with the same artist and title; null for most. */
  variant?: string | null;
}

export interface QueueEntry {
  id: number;
  song: QueueSong;
  added_by: string;
  /** Added from the game UI. */
  by_host: boolean;
  /** Unix seconds. */
  added_at: number;
  /** Added by the guest viewing it (always false for the host). */
  mine: boolean;
}

export interface QueueLane {
  /** 1-based player number. */
  player: number;
  name: string;
  color: string | null;
  score: number | null;
  /** Sung with the viewing guest's phone. */
  mine: boolean;
}

export interface NowPlaying {
  /** The queue entry it came from; null when started directly in the game. */
  entry_id: number | null;
  song: QueueSong;
  added_by: string | null;
  /** Came from an entry the game UI added (its `added_by` is just "Host"). */
  by_host: boolean;
  started_at: number;
  mine: boolean;
  lanes: QueueLane[];
}

/** `GET …/queue` and every `queue` event of `…/queue/events`. */
export interface QueueView {
  revision: number;
  config: QueueConfig;
  now_playing: NowPlaying | null;
  /** Waiting songs, next first. */
  entries: QueueEntry[];
  /** Guests only: their own numbers. */
  you?: GuestInfo;
}

/** A guest's own numbers in a `QueueView`. */
export interface GuestInfo {
  /** Songs this guest has waiting. */
  queued: number;
  /** The per-guest cap. */
  max: number;
  /** 1-based player number whose microphone is this phone (the game's seats); absent when none. */
  player?: number | null;
}

/** A song as phones see it (`/guest/v1/songs`). */
export interface GuestSong {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  languages: string[];
  genres: string[];
  editions: string[];
  /** Whose library the song came from (`#ULTRAGECKO-ORIGIN`), empty if unknown. */
  origins: string[];
  duet: boolean;
  playable: boolean;
  needs_conversion: boolean;
  has_cover: boolean;
  /** Changes when the cover file changes; for cover URLs (`&v=`). */
  cover_version: string | null;
  has_video: boolean;
  length_ms: number | null;
  /** Label telling the song apart from others with the same artist and title; null for most. */
  variant: string | null;
}

/**
 * A song's `variant` label (the server sets it only when another listed song has the same
 * artist and title) without the parts already shown next to it, e.g. a "Duet" mark of its
 * own. "" when there is nothing (left) to show.
 */
export function variantText(variant: string | null | undefined, shown: readonly string[] = []): string {
  if (!variant) return "";
  return variant
    .split(" · ")
    .filter((p) => !shown.includes(p))
    .join(" · ");
}

/** An origin and its number of songs (`/guest/v1/origins`). */
export interface OriginCount {
  value: string;
  count: number;
}

/** A lane as the game reports it (`PUT /api/v1/queue/playing/lanes`). */
export interface LaneReport {
  name: string;
  color: string | null;
  score: number | null;
  /** The game's mic key (`phone:<device id>` for phones). */
  mic_key: string | null;
}

/** A player and the microphone they sing with (`PUT /api/v1/queue/seats`). */
export interface SeatReport {
  /** 1-based player number. */
  player: number;
  /** The game's mic key (`phone:<device id>` for phones). */
  mic_key: string;
}
