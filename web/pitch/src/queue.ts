// Wire types of the party song queue, shared by the phone page (web/mic, /guest/v1) and
// the game UI (web/app, /api/v1/queue). Mirrors crates/server/src/queue/ (the source of
// truth) and docs/queue-api.md.

export interface QueueConfig {
  /** Guests may add songs. */
  enabled: boolean;
  /** The game starts the next queued song after the results screen (with a countdown). */
  auto_advance: boolean;
  /** Songs one guest may have waiting; 0: depends on the number of phones (`GuestInfo.max`). */
  max_per_guest: number;
}

// Song tags (crates/server/src/api/types.rs `SongTag`, `TagKind`): generated.
import type { SongTag, TagKind, ValueCount } from "./api-types.ts";
import type { GeckoAvatar } from "./gecko/svg.ts";
export type { SongTag, TagKind };

/** The song fields a queue entry keeps. */
export interface QueueSong {
  id: string;
  /** `#TITLE` as written (searchable; may hold markers such as "[DUET]"). */
  title: string;
  /** The title to show: without trailing duet, version, junk and featured-artist markers. */
  display_title?: string;
  artist: string;
  /** The artist line to show: `artist`, plus "feat. X" when the title named featured artists. */
  display_artist?: string;
  year: number | null;
  duet: boolean;
  has_cover: boolean;
  /** Changes when the cover file changes (as of adding the song); for cover URLs (`&v=`). */
  cover_version?: string | null;
  /** The song's tags (as of adding it); empty for most. */
  tags?: SongTag[];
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
  /** Guests who voted it up. */
  votes: number;
  /** The guest viewing it is one of them. */
  voted: boolean;
}

/** A song somebody misses in the library. */
export interface SongRequest {
  id: number;
  title: string;
  /** May be empty. */
  artist: string;
  /** Who asked first. */
  added_by: string;
  /** How many guests asked for it. */
  count: number;
  /** What they added ("duet", "the version from …"), each text once. */
  notes: string[];
  /** The guest viewing it did. */
  mine: boolean;
}

/** What can be wrong with a song, and how it is called. */
export const FLAG_REASONS = [
  ["ends_early", "Ends too early"],
  ["timing", "Lyrics or notes out of time"],
  ["notes", "Wrong notes"],
  ["lyrics", "Wrong lyrics"],
  ["sound", "Bad sound"],
  ["video", "Wrong or missing video"],
] as const;
export type FlagReason = (typeof FLAG_REASONS)[number][0];
/** Longest note of a flag, in characters. */
export const FLAG_NOTE_MAX = 200;

/** A song somebody says something is wrong with. */
export interface SongFlag {
  id: number;
  song: QueueSong;
  /** Oldest first, at least one. */
  reports: FlagReport[];
}

export interface FlagReport {
  /** null: flagged on the computer. */
  name: string | null;
  /** null: something else, or not said. */
  reason: FlagReason | null;
  /** May be empty. */
  note: string;
  /** Where in the song, if known. */
  at_ms: number | null;
  /** Unix seconds. */
  flagged_at: number;
}

export interface QueueLane {
  /** 1-based player number. */
  player: number;
  name: string;
  color: string | null;
  score: number | null;
  /** The singer's gecko (check with `parseAvatar`). */
  gecko: GeckoAvatar | null;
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
  /** Only while the game asks who sings which part of a duet. */
  parts?: DuetParts;
}

/** Who sings which part, asked after the line-up closed and before the song starts. */
export interface DuetParts {
  /** The voices' names, in order. */
  voices: string[];
  /** The viewing phone's voice (0-based); absent when it does not sing. */
  mine?: number;
  /** For the game UI only. */
  singers?: PartOf[];
}

export interface PartOf {
  mic_key: string;
  /** 0-based voice. */
  part: number;
}

/** `GET …/queue` and every `queue` event of `…/queue/events`. */
export interface QueueView {
  revision: number;
  config: QueueConfig;
  now_playing: NowPlaying | null;
  /** Players can join this song now; absent when none is open. */
  lineup?: Lineup;
  /** Waiting songs, next first. */
  entries: QueueEntry[];
  /** Songs guests miss in the library, most wanted first. */
  requests: SongRequest[];
  /** Flagged songs, newest first; only for the game UI. */
  flags?: SongFlag[];
  /** Guests only: their own numbers. */
  you?: GuestInfo;
}

/** Who joined to sing the next song. */
export interface Lineup {
  /** Named when joining, so a late tap never joins the next song. */
  id: number;
  song: QueueSong;
  /** The queue entry it is for; null: a song picked in the game. */
  entry_id: number | null;
  /** Always nine places, in order; null: free. */
  places: (LineupPlace | null)[];
  /** The places (0-based, in order) to show: the taken ones and as many free ones as connected players could take. */
  slots: number[];
  /** Every place is taken, or every connected player has joined. */
  full: boolean;
  /** Guests: the game counts this phone as a connected player. */
  can_join: boolean;
  /** A duet's voices to choose from; empty for a solo song. */
  voices: string[];
}

export interface LineupPlace {
  name: string;
  connected: boolean;
  /** Taken by the viewing guest's phone. */
  mine: boolean;
  /** In because they queued the song; they have not said yet that they are there. */
  waiting: boolean;
  /** The duet voice they chose (0-based). */
  part?: number;
  /** For the game UI only. */
  mic_key?: string;
}

/** A player who may join, as the game reports it (`PUT /api/v1/queue/lineup`). */
export interface LineupPlayer {
  mic_key: string;
  name: string;
  connected: boolean;
  /** Sings every song: joins by itself, in this place (0-based). */
  place?: number;
}

/** A guest's own numbers in a `QueueView`. */
export interface GuestInfo {
  /** Songs this guest has waiting. */
  queued: number;
  /** The per-guest cap now. Also the number of votes everyone has. */
  max: number;
  /** Votes this guest can still give; one comes back once its song was sung. */
  votes_left: number;
  /** 1-based player number whose microphone is this phone (the game's seats); absent when none. */
  player?: number | null;
  /** This phone's microphone is on in the game; absent until the game has said. */
  active?: boolean | null;
}

/** A song as phones see it (`/guest/v1/songs`). */
export interface GuestSong {
  id: string;
  title: string;
  /** The title to show: without trailing duet, version, junk and featured-artist markers. */
  display_title: string;
  artist: string;
  /** The artist line to show: `artist`, plus "feat. X" when the title named featured artists. */
  display_artist: string;
  year: number | null;
  languages: string[];
  genres: string[];
  editions: string[];
  /** Whose library the song came from (`#ULTRAGECKO-ORIGIN`), empty if unknown. */
  origins: string[];
  /** `#TAGS` keywords ("Christmas"); shown in the details, a filter, not chips. */
  keywords: string[];
  duet: boolean;
  playable: boolean;
  needs_conversion: boolean;
  has_cover: boolean;
  /** Changes when the cover file changes; for cover URLs (`&v=`). */
  cover_version: string | null;
  has_video: boolean;
  length_ms: number | null;
  /** The song's tags; empty for most. */
  tags: SongTag[];
}

/** What tag helpers need of a song (SongSummary, QueueSong and GuestSong all have it). */
export interface Tagged {
  title: string;
  display_title?: string | null;
  artist: string;
  display_artist?: string | null;
  tags?: readonly SongTag[] | null;
}

/** The title to show (servers before tags sent only `title`). */
export function shownTitle(s: Tagged): string {
  return s.display_title || s.title;
}

/** The texts of a song's tags, in order ("Duet", "Live"); `skip` leaves out kinds shown elsewhere. */
export function tagTexts(s: Tagged, skip: readonly TagKind[] = []): string[] {
  return (s.tags ?? []).filter((t) => !skip.includes(t.kind)).map((t) => t.text);
}

/** The artist line ("Mona feat. Kip"), or a stand-in when the song has no artist. */
export function artistOf(s: Tagged): string {
  return s.display_artist || s.artist || "Unknown artist";
}

/** One plain line for a song: "Title – Artist · Duet · Live" (no artist: "Title · Duet"). */
export function songLine(s: Tagged): string {
  const artist = s.display_artist || s.artist;
  const head = artist ? `${shownTitle(s)} – ${artist}` : shownTitle(s);
  return [head, ...tagTexts(s)].join(" · ");
}

/** An origin and its number of songs (`/guest/v1/origins`). */
export type OriginCount = ValueCount;

/** A lane as the game reports it (`PUT /api/v1/queue/playing/lanes`). */
export interface LaneReport {
  /** 1-based player number (the place). */
  player: number;
  name: string;
  color: string | null;
  score: number | null;
  gecko: GeckoAvatar;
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
