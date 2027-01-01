/**
 * Host side of the party song queue (`/api/v1/queue`, docs/queue-api.md): live state over
 * Server-Sent Events plus the host's commands. The server owns the queue (it survives a
 * reload of this UI and a server restart); this keeps the latest view.
 */
import type { FlagReason, LaneReport, LineupPlayer, PartOf, QueueConfig, QueueEntry, QueueView, SeatReport } from "@ultragecko/pitch/queue.ts";

export class QueueApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T | null> {
  const res = await fetch(`/api/v1/queue${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    // Commands run one after another (serial()): a hung request must not block the rest.
    signal: AbortSignal.timeout(10_000),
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
    throw new QueueApiError(res.status, code, message);
  }
  return res.status === 204 ? null : ((await res.json()) as T);
}

type Listener = (v: QueueView) => void;

export class QueueClient {
  view: QueueView | null = null;
  connected = false;
  private es: EventSource | null = null;
  private listeners = new Set<Listener>();
  /** The host's commands, one at a time in the order they were issued (see serial()). */
  private chain: Promise<unknown> = Promise.resolve();

  /**
   * Runs `fn` after every command issued before it has settled: requests reach the server
   * in order (a quit right after a start can not overtake it), and their views apply in order.
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  start(): void {
    if (this.es) return;
    const es = new EventSource("/api/v1/queue/events");
    this.es = es;
    es.addEventListener("queue", (ev) => {
      this.connected = true;
      this.set(JSON.parse((ev as MessageEvent<string>).data) as QueueView);
    });
    es.onerror = () => {
      this.connected = false;
      // The browser retries network errors itself but gives up on HTTP errors.
      if (es.readyState === EventSource.CLOSED && this.es === es) {
        this.es = null;
        setTimeout(() => this.start(), 2000);
      }
    };
  }

  private set(v: QueueView): void {
    if (this.view && v.revision < this.view.revision) return;
    this.view = v;
    for (const fn of this.listeners) fn(v);
  }

  /** Calls `fn` with every new view (and now, if one is known). */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    if (this.view) fn(this.view);
    return () => this.listeners.delete(fn);
  }

  get entries(): QueueEntry[] {
    return this.view?.entries ?? [];
  }

  /** The song that would play next. */
  next(): QueueEntry | null {
    return this.entries[0] ?? null;
  }

  /** A command whose response is the new view. */
  private apply(method: string, path: string, body?: unknown): Promise<void> {
    return this.serial(async () => {
      const v = await call<QueueView>(method, path, body);
      if (v) this.set(v);
    });
  }

  add(songId: string): Promise<QueueEntry> {
    return this.serial(() => call<QueueEntry>("POST", "", { song_id: songId })).then((e) => e!);
  }
  remove(entryId: number): Promise<void> {
    return this.apply("DELETE", `/${entryId}`);
  }
  move(entryId: number, to: number): Promise<void> {
    return this.apply("POST", `/${entryId}/move`, { to });
  }
  clear(): Promise<void> {
    return this.apply("DELETE", "");
  }
  /** A song started: with `entryId` it leaves the queue and is "now playing". */
  playing(songId: string, entryId?: number): Promise<void> {
    return this.serial(() => call("POST", "/playing", { song_id: songId, entry_id: entryId ?? null })).then(() => {});
  }
  /** The song ended (finished, skipped or quit). `requeue`: put a queued song back in front. */
  stopped(requeue = false): Promise<void> {
    return this.apply("DELETE", `/playing${requeue ? "?requeue=true" : ""}`);
  }
  lanes(lanes: LaneReport[]): Promise<void> {
    return call("PUT", "/playing/lanes", { lanes }).then(() => {});
  }
  /** The players and their microphones, so phones know which player they are. */
  /** `inactive`: mic keys of the phones that are switched off. */
  seats(seats: SeatReport[], inactive: string[]): Promise<void> {
    return call("PUT", "/seats", { seats, inactive }).then(() => {});
  }
  /** Lets `players` join the song; who joined it already (on the results screen) stays in. */
  openLineup(songId: string, entryId: number | undefined, players: LineupPlayer[]): Promise<void> {
    return this.apply("PUT", "/lineup", { song_id: songId, entry_id: entryId ?? null, players });
  }
  lineupPlayers(players: LineupPlayer[]): Promise<void> {
    return this.apply("PUT", "/lineup/players", { players });
  }
  /** Asks who sings which part of the duet that is starting; phones can change theirs. */
  openParts(voices: string[], singers: PartOf[]): Promise<void> {
    return this.apply("PUT", "/playing/parts", { voices, singers });
  }
  setPart(micKey: string, part: number): Promise<void> {
    return this.apply("POST", "/playing/parts", { mic_key: micKey, part });
  }
  closeParts(): Promise<void> {
    return this.apply("DELETE", "/playing/parts");
  }
  closeLineup(): Promise<void> {
    return this.apply("DELETE", "/lineup");
  }
  join(lineupId: number, micKey: string, join: boolean): Promise<void> {
    return this.apply("POST", "/lineup/singers", { lineup_id: lineupId, mic_key: micKey, join });
  }
  /** Drops the song requests the library has by now. */
  checkRequests(): Promise<void> {
    return this.apply("POST", "/requests/check");
  }
  /** Ticks off a song request. */
  requestDone(id: number): Promise<void> {
    return this.apply("DELETE", `/requests/${id}`);
  }
  /** Notes that something is wrong with a song; `atMs`: where in it. */
  flag(songId: string, reason: FlagReason | null, note: string, atMs: number | null): Promise<void> {
    return this.apply("POST", "/flags", { song_id: songId, reason, note, at_ms: atMs === null ? null : Math.max(0, Math.round(atMs)) });
  }
  /** Ticks off a flagged song. */
  flagDone(id: number): Promise<void> {
    return this.apply("DELETE", `/flags/${id}`);
  }
  /** Where the file of a flagged song is on this computer. */
  flagFile(id: number): Promise<string> {
    return call<{ path: string }>("GET", `/flags/${id}/file`).then((r) => r!.path);
  }
  config(cfg: QueueConfig): Promise<void> {
    return call("PUT", "/config", cfg).then(() => {});
  }
}
