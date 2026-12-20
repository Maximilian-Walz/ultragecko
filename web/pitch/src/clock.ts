// NTP-style clock sync against the server's host clock.
//
// A round sends several pings a little apart; the sample with the smallest
// round trip is the least disturbed by queuing, so its offset is used.
// Rounds repeat periodically to follow drift and network changes.

import type { Pong } from "./protocol.ts";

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
  /** Latest result, or null before the first round completed. */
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
    this.current = best;
    this.opts.onSync(best);
  }
}
