/**
 * Phone microphones: the server's `/ws/host` feed (docs/mic-protocol.md).
 *
 * Phones detect pitch themselves and send frames stamped with their capture time in
 * server ("host") clock ms, in batches about every 20 ms. This side keeps its own NTP
 * style clock sync with the server, so a frame's host time converts to this page's
 * performance.now() clock, and from there to the reference clock (the render time of
 * the music audible at that moment; AudioContext.getOutputTimestamp relates the two).
 *
 * Phones are identified by the `device_id` their page keeps in local storage (falling
 * back to the name), not by the per-connection `mic_id`: a phone that drops off the
 * Wi-Fi and reconnects mid-song gets a new mic_id but keeps its key, so it stays
 * assigned to its player and keeps its latency offset.
 *
 * Disconnected phones are forgotten after FORGET_AFTER_MS unless a player uses them (their
 * latency offset stays in the settings), and at most MAX_PHONES are kept, so a guest that
 * reconnects with ever new device ids cannot grow the list without bound.
 */
import { ClockSync } from "@ultragecko/pitch/clock.ts";
import { parseAvatar } from "@ultragecko/pitch/gecko/avatar.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import type { HostToServer, MicInfo as WireMic, ServerToHost } from "@ultragecko/pitch/protocol.ts";
import { audibleCtxAtPerf } from "../playback/clock";
import type { MicFrame, MicInfo, PhoneLink } from "./types";

/** A disconnected phone no player uses is forgotten after this long. */
export const FORGET_AFTER_MS = 10 * 60_000;
/** Phones kept at most (connected ones are never dropped for this). */
export const MAX_PHONES = 24;
/** Name length shown (the server relays what the phone sent). */
const NAME_MAX = 40;

/** Messages (about 50 a second) a phone's connection is judged by, and how long they count. */
const LINK_MESSAGES = 256;
const LINK_WINDOW_MS = 5000;

/** Delays of a phone's latest messages (see PhoneLink). */
export class LinkMeter {
  private readonly at = new Float64Array(LINK_MESSAGES).fill(-Infinity);
  private readonly delay = new Float64Array(LINK_MESSAGES);
  private i = 0;
  private cached: PhoneLink | null = null;
  private cachedAt = -Infinity;

  /** A message arrived at `now`; `delayMs`: the age of its newest frame. */
  add(delayMs: number, now: number): void {
    this.at[this.i] = now;
    this.delay[this.i] = Math.max(0, delayMs);
    this.i = (this.i + 1) % LINK_MESSAGES;
  }

  /** Measured anew at most twice a second; null without enough messages. */
  link(now: number): PhoneLink | null {
    if (now - this.cachedAt < 500) return this.cached;
    this.cachedAt = now;
    const d = [...this.delay].filter((_, k) => now - this.at[k] < LINK_WINDOW_MS).sort((a, b) => a - b);
    if (d.length < 20) return (this.cached = null);
    const delayMs = d[d.length >> 1];
    const worstMs = d[Math.floor(d.length * 0.98)];
    // From 250 ms on the dot disappears in between (pitch-dot.ts); frames over 500 ms late are not scored.
    return (this.cached = { delayMs, worstMs, quality: worstMs < 150 ? "good" : worstMs < 300 ? "fair" : "poor" });
  }
}

interface Phone {
  key: string;
  micId: number | null;
  info: WireMic;
  connected: boolean;
  /** performance.now() when it disconnected (null: connected). */
  goneAt: number | null;
  meter: LinkMeter;
}

/**
 * The phones to forget: disconnected for `forgetAfterMs` and not in `keep`; then, while
 * more than `max` remain, the longest-disconnected ones not in `keep`.
 */
export function phonesToForget(
  phones: { key: string; goneAt: number | null }[],
  keep: ReadonlySet<string>,
  now: number,
  forgetAfterMs = FORGET_AFTER_MS,
  max = MAX_PHONES,
): string[] {
  const out = new Set<string>();
  const gone = phones.filter((p) => p.goneAt !== null && !keep.has(p.key)).sort((a, b) => a.goneAt! - b.goneAt!);
  for (const p of gone) if (now - p.goneAt! >= forgetAfterMs) out.add(p.key);
  let left = phones.length - out.size;
  for (const p of gone) {
    if (left <= max) break;
    if (!out.has(p.key)) {
      out.add(p.key);
      left--;
    }
  }
  return [...out];
}

export function phoneKey(m: Pick<WireMic, "device_id" | "name">): string {
  return m.device_id ? `phone:${m.device_id}` : `phone-name:${m.name}`;
}

export class PhoneHub {
  phoneUrl = "";
  /** Host-clock sync state, for diagnostics. */
  readonly clock: ClockSync;
  private ws: WebSocket | null = null;
  private retryMs = 500;
  private phones = new Map<string, Phone>();
  private byMicId = new Map<number, string>();
  connected = false;
  /** Called with the keys of forgotten phones (their live state can go too). */
  onForget: ((keys: string[]) => void) | null = null;
  /** Called when a singer switched their phone's microphone on or off on the phone. */
  onActive: ((key: string, name: string, active: boolean) => void) | null = null;
  /** Called when a phone connected or changed its gecko. */
  onGecko: ((key: string, gecko: GeckoAvatar) => void) | null = null;
  /** Called when a phone's sync detail (RTT) changed; that alone is no `onChange`. */
  onDetail: (() => void) | null = null;

  constructor(
    private readonly ctx: AudioContext,
    private readonly emit: (key: string, frames: MicFrame[]) => void,
    private readonly onChange: () => void,
    /** Mic keys players use: never forgotten. */
    private readonly inUse: () => ReadonlySet<string>,
  ) {
    this.clock = new ClockSync({
      sendPing: (id, t0) => this.send({ type: "ping", id, t0 }),
      // Re-sync often: the offset is used for every frame of every phone.
      resyncIntervalMs: 3000,
    });
  }

  start(): void {
    if (this.ws) return;
    this.connect();
    window.setInterval(() => this.prune(), 60_000);
  }

  /** Forgets long-gone phones no player uses (see the header comment). */
  prune(now = performance.now()): void {
    const keys = phonesToForget([...this.phones.values()], this.inUse(), now);
    if (!keys.length) return;
    for (const k of keys) this.phones.delete(k);
    this.onForget?.(keys);
    this.onChange();
  }

  private connect(): void {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/host`);
    this.ws = ws;
    ws.onopen = () => {
      this.retryMs = 500;
      this.connected = true;
      this.clock.start();
      this.onChange();
    };
    ws.onmessage = (ev) => {
      let msg: ServerToHost;
      try {
        msg = JSON.parse(ev.data as string) as ServerToHost;
      } catch {
        return;
      }
      this.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.clock.stop();
      for (const p of this.phones.values()) this.markGone(p);
      this.byMicId.clear();
      this.onChange();
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 5000);
    };
  }

  private send(msg: HostToServer): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private upsert(m: WireMic): void {
    const key = phoneKey(m);
    const old = this.phones.get(key);
    if (old?.micId !== null && old?.micId !== undefined && old.micId !== m.mic_id) this.byMicId.delete(old.micId);
    const info = { ...m, name: String(m.name ?? "").slice(0, NAME_MAX), gecko: parseAvatar(m.gecko) };
    this.phones.set(key, { key, micId: m.mic_id, info, connected: true, goneAt: null, meter: old?.meter ?? new LinkMeter() });
    this.byMicId.set(m.mic_id, key);
    if (this.phones.size > MAX_PHONES) this.prune();
    if (info.gecko) this.onGecko?.(key, info.gecko);
  }

  private markGone(p: Phone): void {
    if (p.connected) p.goneAt = performance.now();
    p.connected = false;
  }

  private onMessage(msg: ServerToHost): void {
    switch (msg.type) {
      case "pong":
        this.clock.onPong(msg);
        return;
      case "snapshot":
        this.phoneUrl = msg.phone_url;
        for (const m of msg.mics) this.upsert(m);
        break;
      case "mic_connected":
        this.upsert(msg.mic);
        break;
      case "mic_sync": {
        const p = this.phones.get(this.byMicId.get(msg.mic_id) ?? "");
        if (p) {
          Object.assign(p.info, { rtt_ms: msg.rtt_ms, offset_ms: msg.offset_ms });
          this.onDetail?.();
        }
        return;
      }
      case "mic_active": {
        const p = this.phones.get(this.byMicId.get(msg.mic_id) ?? "");
        if (p) this.onActive?.(p.key, p.info.name, msg.active === true);
        break;
      }
      case "mic_disconnected": {
        const key = this.byMicId.get(msg.mic_id);
        this.byMicId.delete(msg.mic_id);
        const p = key ? this.phones.get(key) : undefined;
        if (p && p.micId === msg.mic_id) {
          this.markGone(p);
          p.micId = null;
        }
        break;
      }
      case "mic_frames": {
        const key = this.byMicId.get(msg.mic_id);
        const sync = this.clock.current;
        if (!key || !sync) return; // frames can't be placed in time before the first sync
        const out: MicFrame[] = [];
        let newest = -Infinity;
        for (const f of msg.frames) {
          if (!Number.isFinite(f.t_host_ms)) continue;
          const perf = f.t_host_ms - sync.offsetMs;
          newest = Math.max(newest, perf);
          // Relayed as the phone sent them: keep pitch and level in range.
          const midi = typeof f.midi === "number" && f.midi > 0 && f.midi < 140 ? f.midi : null;
          const level = Number.isFinite(f.level) ? Math.max(0, Math.min(1, f.level)) : 0;
          out.push({ refCtx: audibleCtxAtPerf(this.ctx, perf), midi, level });
        }
        const now = performance.now();
        if (out.length) this.phones.get(key)?.meter.add(now - newest, now);
        this.emit(key, out);
        return;
      }
    }
    this.onChange();
  }

  /** How fast a phone's frames arrive (null: none lately). */
  link(key: string): PhoneLink | null {
    const p = this.phones.get(key);
    return p?.connected ? p.meter.link(performance.now()) : null;
  }

  infos(): MicInfo[] {
    return [...this.phones.values()].map((p) => ({
      key: p.key,
      kind: "phone" as const,
      label: p.info.name || "Phone",
      connected: p.connected,
      gecko: p.info.gecko ?? undefined,
      detail: p.connected
        ? `phone, ${p.info.remote_addr.replace(/:\d+$/, "")}${p.info.rtt_ms !== null ? `, RTT ${p.info.rtt_ms.toFixed(0)} ms` : ""}`
        : "phone disconnected",
    }));
  }
}
