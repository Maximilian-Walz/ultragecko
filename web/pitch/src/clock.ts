// NTP-style clock sync against the server's host clock.
//
// A round sends several pings a little apart; the sample with the smallest
// round trip is the least disturbed by queuing, so its offset is used.
// Rounds repeat periodically to follow drift and network changes. The offset used is the
// average of the last rounds, weighted towards short round trips: one round alone is off by
// up to half its round trip, and jumping to every new one moved a phone's frames by several
// ms every few seconds. A round that cannot agree with the average (further off than both
// round trips allow: a clock that stopped while the phone slept) starts the average anew.

import type { Pong } from "./protocol.ts";

/** Rounds averaged (5 s apart on phones: about half a minute, drift stays below 2 ms). */
const ROUNDS = 6;

export interface SyncResult {
  rttMs: number;
  /** host clock - local clock, ms. */
  offsetMs: number;
}

export interface ClockSyncOptions {
  /** Sends a ping message; returns false if it could not be sent. */
  sendPing: (id: number, t0: number) => boolean;
  /** Local clock, ms (performance.now by default). */
  now?: () => number;
  samplesPerRound?: number;
  sampleSpacingMs?: number;
  resyncIntervalMs?: number;
  onSync?: (result: SyncResult) => void;
}

export class ClockSync {
  private readonly opts: Required<ClockSyncOptions>;
  private nextId = 1;
  private round: { ids: Set<number>; samples: SyncResult[] } | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private interval: ReturnType<typeof setInterval> | null = null;
  /** The best sample of each of the last rounds. */
  private recent: SyncResult[] = [];
  /** Latest round trip with the averaged offset, or null before the first round completed. */
  current: SyncResult | null = null;

  constructor(opts: ClockSyncOptions) {
    this.opts = {
      now: () => performance.now(),
      samplesPerRound: 8,
      sampleSpacingMs: 40,
      resyncIntervalMs: 5000,
      onSync: () => {},
      ...opts,
    };
  }

  /** Starts an immediate round and periodic re-syncs. */
  start(): void {
    this.stop();
    this.startRound();
    this.interval = setInterval(() => this.startRound(), this.opts.resyncIntervalMs);
  }

  /** Stops syncing and forgets the offset (the server may have restarted). */
  stop(): void {
    this.current = null;
    this.recent = [];
    if (this.interval !== null) clearInterval(this.interval);
    this.interval = null;
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.round = null;
  }

  /** Host-clock time for a local timestamp (null before the first sync). */
  toHost(localMs: number): number | null {
    return this.current ? localMs + this.current.offsetMs : null;
  }

  hostNow(): number | null {
    return this.toHost(this.opts.now());
  }

  /** Feed every pong received. */
  onPong(pong: Pong): void {
    const t3 = this.opts.now();
    const round = this.round;
    if (!round || !round.ids.delete(pong.id)) return;
    const rttMs = t3 - pong.t0 - (pong.t2 - pong.t1);
    const offsetMs = (pong.t1 - pong.t0 + (pong.t2 - t3)) / 2;
    round.samples.push({ rttMs, offsetMs });
    if (round.samples.length === this.opts.samplesPerRound) this.finishRound();
  }

  private startRound(): void {
    if (this.round) this.finishRound();
    this.timers.forEach(clearTimeout);
    this.timers = [];
    const round = { ids: new Set<number>(), samples: [] as SyncResult[] };
    this.round = round;
    for (let i = 0; i < this.opts.samplesPerRound; i++) {
      this.timers.push(
        setTimeout(() => {
          if (this.round !== round) return;
          const id = this.nextId++;
          if (this.opts.sendPing(id, this.opts.now())) round.ids.add(id);
        }, i * this.opts.sampleSpacingMs),
      );
    }
    // Lost pongs: close the round with whatever arrived.
    this.timers.push(
      setTimeout(() => {
        if (this.round === round) this.finishRound();
      }, this.opts.samplesPerRound * this.opts.sampleSpacingMs + 2000),
    );
  }

  private finishRound(): void {
    const round = this.round;
    this.round = null;
    if (!round || round.samples.length === 0) return;
    const best = round.samples.reduce((a, b) => (b.rttMs < a.rttMs ? b : a));
    this.recent = combineRounds(this.recent, best);
    this.current = { rttMs: best.rttMs, offsetMs: averageOffset(this.recent) };
    this.opts.onSync(this.current);
  }
}

/** The rounds to average once `next` arrived: the last ones, or only `next` after a clock jump. */
export function combineRounds(recent: SyncResult[], next: SyncResult): SyncResult[] {
  // A sample's true offset is within half its round trip.
  const fits = recent.every((r) => Math.abs(r.offsetMs - next.offsetMs) <= (r.rttMs + next.rttMs) / 2 + 5);
  return fits ? [...recent, next].slice(-ROUNDS) : [next];
}

/** Average offset, weighted by 1 / round trip² (the error grows with the round trip). */
export function averageOffset(rounds: SyncResult[]): number {
  const base = rounds[0].offsetMs;
  let sum = 0;
  let weights = 0;
  for (const r of rounds) {
    const w = 1 / Math.max(r.rttMs, 2) ** 2;
    sum += w * (r.offsetMs - base);
    weights += w;
  }
  return base + sum / weights;
}
