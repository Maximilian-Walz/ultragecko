/**
 * Joining one song, seen from the game: opens the song's line-up on the server (which hands
 * out the places, see docs/queue-api.md), keeps its list of players current while phones and
 * mics come and go, and joins or removes players for the keyboard and mouse. Used by the
 * overlay before a song (join-panel.ts) and the results screen's card for the next one
 * (handoff.ts); the line-up itself outlives a session, so who joined on the results screen
 * is still in when the overlay opens.
 */
import { avatarFromName, geckoColor } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import type { Lineup, LineupPlayer } from "@ultragecko/pitch/queue.ts";
import type { MicManager } from "../mics/manager";
import { MAX_SINGERS, settings } from "../settings";
import type { Singer } from "../sing/players";
import { NOBODY } from "../theme/geckos";
import { h } from "../ui/dom";
import { QueueApiError, type QueueClient } from "./client";

/** Players the server takes (crates/server/src/queue/lineup.rs `MAX_PLAYERS`). */
const MAX_PLAYERS = 64;
const RETRY_MS = 1000;

export interface JoinPlayer {
  key: string;
  /** 1-based; the number key that joins them (1–9). */
  number: number;
  name: string;
  gecko: GeckoAvatar;
  connected: boolean;
  /** 0-based place; null: not in. */
  place: number | null;
  /** In because they queued the song, and has not said yet that they are there. */
  waiting: boolean;
  /** The duet voice chosen on the phone (0-based); null: none. */
  part: number | null;
}

type Mics = Pick<MicManager, "players" | "onChange">;

export class JoinSession {
  /** Players in the order they were first seen, so a number never moves to somebody else. */
  private order: string[] = [];
  private sent = "";
  private closed = false;
  private readonly unsubs: (() => void)[];
  /** Joins (true) and leaves the server has not answered yet, by player. */
  private readonly wanted = new Map<string, boolean>();
  /** The last join or leave; settles when the server has answered. */
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: QueueClient,
    private readonly mics: Mics,
    readonly songId: string,
    private entryId: number | undefined,
    /** The line-up or the players changed (not called while the session is being made). */
    private readonly onChange: () => void,
  ) {
    this.open();
    let made = false;
    this.unsubs = [this.mics.onChange(() => this.sendPlayers()), this.client.subscribe(() => made && this.onChange())];
    made = true;
  }

  private playerList(): LineupPlayer[] {
    return this.mics
      .players()
      .slice(0, MAX_PLAYERS)
      .map((p) => ({ mic_key: p.key, name: p.name, connected: p.connected, ...(p.place === null ? {} : { place: p.place }) }));
  }

  private open(): void {
    const players = this.playerList();
    this.sent = JSON.stringify(players);
    this.client.openLineup(this.songId, this.entryId, players).catch((e: unknown) => {
      if (this.closed) return;
      // Its guest took the song out of the queue meanwhile: it is still about to be sung.
      if (e instanceof QueueApiError && e.status === 404 && this.entryId !== undefined) this.entryId = undefined;
      else console.error("line-up", e);
      window.setTimeout(() => !this.closed && this.open(), RETRY_MS);
    });
  }

  private sendPlayers(): void {
    const players = this.playerList();
    const key = JSON.stringify(players);
    if (key !== this.sent) {
      this.sent = key;
      this.client.lineupPlayers(players).catch(() => {
        if (this.sent === key) this.sent = "";
      });
    }
    // Also for what the server does not need to know: a changed gecko.
    this.onChange();
  }

  /** The song's line-up; null until the server has opened it. */
  get lineup(): Lineup | null {
    const l = this.client.view?.lineup;
    return l && l.song.id === this.songId && (l.entry_id ?? undefined) === this.entryId ? l : null;
  }

  /** Everyone who can join or has joined, by number. */
  players(): JoinPlayer[] {
    const all = new Map(this.mics.players().map((p) => [p.key, p]));
    const places = this.lineup?.places ?? [];
    for (const p of all.values()) if (p.connected && !this.order.includes(p.key)) this.order.push(p.key);
    for (const p of places) if (p?.mic_key && !this.order.includes(p.mic_key)) this.order.push(p.mic_key);
    return this.order.flatMap((key, i) => {
      const p = all.get(key);
      const place = places.findIndex((s) => s?.mic_key === key);
      if (!p && place < 0) return [];
      const name = p?.name ?? places[place]!.name;
      return [{ key, number: i + 1, name, gecko: p?.gecko ?? avatarFromName(name), connected: !!p?.connected, place: place < 0 ? null : place, waiting: !!places[place]?.waiting, part: places[place]?.part ?? null }];
    });
  }

  /** The singers so far, by place. */
  singers(): Singer[] {
    return this.players()
      .flatMap(({ key, name, gecko, place, part }) => (place === null ? [] : [{ slot: place, key, name, gecko, ...settings.strictness(key), part }]))
      .sort((a, b) => a.slot - b.slot);
  }

  /** Who is surely there: without those who were only put in because they queued the song. */
  ready(): string[] {
    return this.players().flatMap((p) => (p.place === null || p.waiting ? [] : [p.key]));
  }

  /**
   * Joins a player, or takes them out: what it did, null when it can not. One who was put in
   * by themselves (`waiting`) is there after the first press.
   */
  toggle(p: JoinPlayer | undefined): "joined" | "left" | null {
    const l = this.lineup;
    if (!l || !p) return null;
    // Pressed again before the answer to the last press: the opposite of that.
    const join = !(this.wanted.get(p.key) ?? (p.place !== null && !p.waiting));
    if (join && (!p.connected || (p.place === null && l.places.every(Boolean)))) return null;
    // Refused after all (a phone took the last place just now): the view shows it.
    this.wanted.set(p.key, join);
    const sent = this.client
      .join(l.id, p.key, join)
      .catch(() => {})
      .then(() => {
        if (this.pending === sent) this.wanted.clear();
      });
    this.pending = sent;
    return join ? "joined" : "left";
  }

  get busy(): boolean {
    return this.wanted.size > 0;
  }

  /** Resolves once the server has answered every join made here. */
  settled(): Promise<void> {
    return this.pending;
  }

  /** Stops following; `close`: nobody can join this song any more, whoever had is out. */
  dispose(close: boolean): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.unsubs) fn();
    if (close) void this.client.closeLineup().catch(() => {});
  }
}

/** The player a number key stands for. */
export function playerOfKey(players: JoinPlayer[], text: string | undefined): JoinPlayer | undefined {
  return players.find((p) => String(p.number) === text);
}

export function isJoinKey(text: string | undefined): boolean {
  return !!text && /^[1-9]$/.test(text);
}

/**
 * The places players can take, no more than there are players: each singer's gecko and
 * name, a sleeping one while the place is free. Until the server has opened the line-up,
 * there are as many places as players.
 */
export function placesRow(lineup: Lineup | null, players: readonly JoinPlayer[]): HTMLElement {
  const slots = lineup ? lineup.slots : Array.from({ length: Math.min(MAX_SINGERS, players.length) }, (_, i) => i);
  return h(
    "div",
    { class: "join-places", style: `--places:${Math.max(1, slots.length)}` },
    slots.map((i) => {
      const p = lineup?.places[i];
      const gecko = players.find((j) => j.place === i)?.gecko;
      return h(
        "div",
        { class: `join-place${p ? " taken" : ""}${p && !p.connected ? " offline" : ""}${p?.waiting ? " waiting" : ""}`, style: gecko && `--player:${geckoColor(gecko)}` },
        gecko ? geckoPicture("idle", gecko) : geckoPicture("asleep", NOBODY),
        h("span", "join-place-name", p ? p.name : "Free"),
      );
    }),
  );
}
