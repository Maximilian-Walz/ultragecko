// Phone microphone page: captures audio, detects pitch on the phone (wasm in
// an AudioWorklet) and streams timestamped pitch frames to the host.

import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import { ClockSync } from "@ultragecko/pitch/clock.ts";
import { createPitchNode, pitchWasm } from "@ultragecko/pitch/detector.ts";
import { hzToMidi, noteName } from "@ultragecko/pitch/notes.ts";
import type { MicToServer, PitchFrame, ServerToMic } from "@ultragecko/pitch/protocol.ts";
import { FRAME_STRIDE, type WorkletMessage } from "@ultragecko/pitch/worklet-types.ts";
import { deviceId, guestGecko, guestName, onGeckoChange, onNameChange, setGuestName } from "./identity.ts";
import { onWake } from "./wake.ts";

/** About two frames a message: what the game hears of a voice is never older than it must be. */
const SEND_INTERVAL_MS = 20;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  setup: $("setup"),
  live: $("live"),
  singingAs: $("singing-as"),
  name: $<HTMLInputElement>("name"),
  start: $<HTMLButtonElement>("start"),
  resume: $<HTMLButtonElement>("resume"),
  note: $("note"),
  cents: $("cents"),
  level: $("level"),
  conn: $("conn"),
  micid: $("micid"),
  rtt: $("rtt"),
  rate: $("rate"),
  error: $("error"),
  active: $<HTMLButtonElement>("active"),
};

/** The connection state, for styling (lit when connected). */
function setConn(state: "on" | "off", text: string): void {
  ui.conn.textContent = text;
  ui.conn.dataset.state = state;
}

/** Connected: the status and the gecko card light up like a neon sign (CSS animation). */
function flickerOn(): void {
  for (const el of [ui.conn, document.getElementById("seat")]) {
    if (!el) continue;
    el.classList.remove("flicker");
    void el.offsetWidth; // restart the animation
    el.classList.add("flicker");
  }
}

function showError(msg: string): void {
  ui.error.textContent = msg;
  ui.error.hidden = false;
}

// The name is shared with the Songs and Queue tabs (asked once, wherever first needed).
ui.name.value = guestName();
onNameChange((n) => {
  if (!ui.setup.hidden) ui.name.value = n;
});
// Fetch early; worklets cannot fetch, so the bytes go in via processorOptions.
pitchWasm().catch((e: unknown) => showError(String(e)));

/**
 * Maps AudioContext time to performance.now(). Each worklet message carries
 * the context time at the end of its block; it arrives a little later, never
 * earlier, so the minimum of (arrival - ctxNow) over a sliding window is the
 * best estimate of the offset. Microphone input latency (capture -> worklet)
 * is not observable from the web platform and is not compensated.
 */
class CtxClock {
  private buckets: { start: number; min: number }[] = [];
  observe(ctxNowS: number): void {
    const now = performance.now();
    const sample = now - ctxNowS * 1000;
    const last = this.buckets[this.buckets.length - 1];
    if (last && now - last.start < 1000) {
      last.min = Math.min(last.min, sample);
    } else {
      this.buckets.push({ start: now, min: sample });
      if (this.buckets.length > 5) this.buckets.shift();
    }
  }
  toPerf(ctxS: number): number | null {
    if (this.buckets.length === 0) return null;
    return ctxS * 1000 + Math.min(...this.buckets.map((b) => b.min));
  }
}

/** Reconnect delays: after a drop, and after the host refused or closed us (it is full). */
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 5000;
const REFUSED_RETRY_MS = 30_000;
/** As after a refusal, but it may as well be the Wi-Fi: not as long. */
const UNREACHABLE_RETRY_MS = 10_000;
/** An attempt that has not opened after this long is given up. */
const OPEN_TIMEOUT_MS = 6000;
/**
 * Nothing heard for this long: the connection is dead, whatever the browser says (the host
 * answers pings every 5 s). Back from sleep, one missed round is enough.
 */
const SILENT_MS = 12_000;
const SILENT_AWAKE_MS = 6000;
/** Connection attempts in a row that never opened before it counts as refused. */
const REFUSED_AFTER = 3;

class MicSocket {
  private ws: WebSocket | null = null;
  private retryMs = RETRY_MIN_MS;
  /** Attempts in a row that never opened (the host answers 503 before the upgrade when full). */
  private failedOpens = 0;
  private retryTimer = 0;
  private openTimer = 0;
  /** When the host was last heard (Date.now). */
  private heard = 0;
  readonly clock = new ClockSync({
    sendPing: (id, t0) => this.send({ type: "ping", id, t0 }),
    onSync: ({ rttMs, offsetMs }) => {
      ui.rtt.textContent = `${rttMs.toFixed(1)} ms`;
      this.send({ type: "sync", rtt_ms: rttMs, offset_ms: offsetMs });
    },
  });

  private readonly hello: () => MicToServer;
  private readonly onOpen: () => void;
  constructor(hello: () => MicToServer, onOpen: () => void) {
    this.hello = hello;
    this.onOpen = onOpen;
    window.setInterval(() => this.check(SILENT_MS), 2000);
    onWake(() => {
      this.retryMs = RETRY_MIN_MS;
      this.failedOpens = 0;
      if (this.ws?.readyState === WebSocket.OPEN) this.check(SILENT_AWAKE_MS);
      else this.connect();
    });
  }

  private check(silentMs: number): void {
    if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.heard > silentMs) this.connect();
  }

  /** Test hook: drops the connection as if the network went away (it reconnects). */
  drop(): void {
    this.ws?.close();
  }

  /** Connects, in place of the connection or attempt there is. */
  connect(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.openTimer);
    const old = this.ws;
    this.ws = null;
    this.clock.stop();
    // Not waited for: closing a dead connection can take a minute.
    old?.close();
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/mic`);
    this.ws = ws;
    setConn("off", "connecting…");
    let opened = false;
    this.openTimer = window.setTimeout(() => ws.close(), OPEN_TIMEOUT_MS);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      clearTimeout(this.openTimer);
      opened = true;
      this.heard = Date.now();
      this.retryMs = RETRY_MIN_MS;
      this.failedOpens = 0;
      ui.error.hidden = true;
      setConn("on", "connected");
      flickerOn();
      this.send(this.hello());
      this.clock.start();
      this.onOpen();
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.heard = Date.now();
      const msg = JSON.parse(ev.data as string) as ServerToMic;
      if (msg.type === "pong") this.clock.onPong(msg);
      else if (msg.type === "welcome") ui.micid.textContent = String(msg.mic_id);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      clearTimeout(this.openTimer);
      this.clock.stop();
      let delay = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
      if (!opened) this.failedOpens++;
      if (ev.code === 1008) {
        // Policy close: the host has too many phones, or this one sent too much.
        showError(/phones|microphones/i.test(ev.reason) ? "The host has too many phones connected." : "Disconnected by the host.");
        delay = REFUSED_RETRY_MS;
      } else if (this.failedOpens >= REFUSED_AFTER) {
        // Refused before the upgrade (HTTP 503 when full; the browser only reports a failure).
        showError("Can't connect to the host: it may have too many phones connected, or it is not running.");
        delay = UNREACHABLE_RETRY_MS;
      }
      setConn("off", `disconnected, retrying in ${(delay / 1000).toFixed(1)} s`);
      this.retryTimer = window.setTimeout(() => this.connect(), delay);
    };
  }

  send(msg: MicToServer): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }
}

async function requestWakeLock(): Promise<void> {
  try {
    await navigator.wakeLock?.request("screen");
  } catch {
    // Not supported or denied (e.g. low battery); singing still works.
  }
}

/** A microphone that is on but delivers nothing for this long has to be opened again. */
const NO_SOUND_MS = 3000;
/** How often that is tried by itself; a tap on "Tap to turn the microphone on again" always does. */
const REVIVE_EVERY_MS = 10_000;

/** What switching the microphone on and off needs, once it was started. */
interface Capture {
  open(): Promise<void>;
  close(): void;
  send(msg: MicToServer): boolean;
}
let capture: Capture | null = null;

/** The microphone is on: this phone is a player. Off: it records and sends nothing. */
let active = false;
/** What the game said last (its setting, also changed there); null: nothing yet. */
let gameSays: boolean | null = null;
/** Switched here, and the game has not confirmed it yet. */
let asked: boolean | null = null;
let askTimer = 0;
/** How long the game may take to confirm; then its setting counts again. */
const CONFIRM_MS = 3000;
const activeListeners = new Set<() => void>();

/** Switches the capture. Off always works; on can fail (permission): then it stays off. */
async function apply(on: boolean): Promise<void> {
  if (!capture || on === active) return;
  active = on;
  showActive();
  if (!on) {
    capture.close();
    return;
  }
  try {
    await capture.open();
  } catch (e) {
    active = false;
    showActive();
    ask(false);
    throw e;
  }
}

/** Tells the game what was switched here; without a connection it hears it on reconnecting. */
function ask(on: boolean): void {
  asked = on;
  tell();
}

function tell(): void {
  if (asked === null || !capture?.send({ type: "active", active: asked })) return;
  clearTimeout(askTimer);
  askTimer = window.setTimeout(() => {
    asked = null;
    follow();
  }, CONFIRM_MS);
}

function follow(): void {
  if (asked !== null || gameSays === null) return;
  apply(gameSays).catch((e: unknown) => showError(startError(e)));
}

/** The game's setting for this phone (`you.active` of the queue view); undefined: not known. */
export function gameActive(on: boolean | null | undefined): void {
  if (on === null || on === undefined) return;
  gameSays = on;
  if (asked === on) {
    asked = null;
    clearTimeout(askTimer);
  }
  follow();
}

export function micActive(): boolean {
  return active;
}

/** Calls back whenever the microphone was started, or switched on or off. */
export function onMicActive(fn: () => void): void {
  activeListeners.add(fn);
}

/** The switch: turns this phone's microphone on or off, here and in the game. Call it inside a tap handler. */
export async function setMicActive(on: boolean): Promise<void> {
  ui.error.hidden = true;
  const done = apply(on);
  ask(on);
  try {
    await done;
  } catch (e) {
    const text = startError(e);
    showError(text);
    throw new Error(text);
  }
}

function showActive(): void {
  ui.active.hidden = !capture;
  ui.active.setAttribute("aria-checked", String(active));
  ui.live.hidden = !capture || !active;
  for (const fn of activeListeners) fn();
}

ui.active.onclick = () => {
  setMicActive(!active).catch(() => {}); // shown already
};

async function start(): Promise<void> {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone access needs a secure page. Open this page via the https:// link or QR code.");
  }
  // Create and resume the context inside the tap handler, before any await:
  // iOS Safari only lets a user gesture unlock audio synchronously.
  const ctx = new AudioContext({ latencyHint: "interactive" });
  void ctx.resume().catch(() => {});

  let node: AudioWorkletNode | null = null;
  let ctxClock = new CtxClock();
  let pending: PitchFrame[] = [];
  let latest: { midi: number | null; level: number } | null = null;
  let input: { stream: MediaStream; source: MediaStreamAudioSourceNode } | null = null;
  /** Bumped by every open and close: an open that was overtaken gives its stream back. */
  let turn = 0;
  /** When the detector last delivered (Date.now). */
  let heardAt = Date.now();
  let revivedAt = 0;
  /** The microphone is being opened right now: not there yet, but not broken either. */
  let opening = false;

  const close = () => {
    turn++;
    opening = false;
    input?.source.disconnect();
    // The phone's "microphone in use" sign goes off.
    input?.stream.getTracks().forEach((t) => t.stop());
    input = null;
    pending = [];
    latest = null;
    void ctx.suspend().catch(() => {});
  };
  const open = async () => {
    opening = true;
    const mine = ++turn;
    try {
      await capturing(mine);
    } finally {
      if (mine === turn) opening = false;
    }
  };
  const capturing = async (mine: number) => {
    const running = ctx.resume();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    });
    try {
      await running.catch(() => {});
      node ??= await createPitchNode(ctx);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      throw e;
    }
    if (mine !== turn) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    // The context's time stood still while it was suspended: its offset is measured anew.
    ctxClock = new CtxClock();
    const source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    input = { stream, source };
    heardAt = Date.now();
  };
  /**
   * On, but nothing arrives: phones take the microphone away while they sleep, for a call or
   * for another app (the track ends or is muted, the audio context stops).
   */
  const broken = () => {
    const track = input?.stream.getAudioTracks()[0];
    return active && !opening && (!track || track.readyState !== "live" || track.muted || ctx.state !== "running" || Date.now() - heardAt > NO_SOUND_MS);
  };
  /** Opens the microphone again (`tapped`: in a tap handler, where the browser allows more). */
  const revive = async (tapped: boolean) => {
    if (!active || opening || (!tapped && Date.now() - revivedAt < REVIVE_EVERY_MS)) return;
    revivedAt = Date.now();
    close();
    try {
      await open();
    } catch (e) {
      // By itself it may need the tap: the button stays.
      if (tapped) showError(startError(e));
    }
    showResume();
  };

  // A failed start (permission denied, no detector) must release what it opened: each retry
  // tap would otherwise keep another capture and AudioContext (Android limits them).
  try {
    await open();
  } catch (e) {
    void ctx.close().catch(() => {});
    throw e;
  }
  ui.rate.textContent = `${(ctx.sampleRate / 1000).toFixed(1)} kHz`;

  const name = ui.name.value.trim() || guestName() || "Singer";
  setGuestName(name);
  ui.singingAs.textContent = `Singing as ${name}`;
  const socket = new MicSocket(() => ({
    type: "hello",
    name,
    user_agent: navigator.userAgent,
    sample_rate: ctx.sampleRate,
    device_id: deviceId(),
    gecko: guestGecko(),
  }), tell);
  // Not connected right now: the next hello has it.
  onGeckoChange((gecko) => socket.send({ type: "gecko", gecko }));
  socket.connect();
  exposeForAutomation("ugMic", { drop: () => socket.drop() });

  node!.port.onmessage = (ev: MessageEvent<WorkletMessage>) => {
    const msg = ev.data;
    if (msg.type === "error") {
      showError(`Pitch detector failed: ${msg.message}`);
    } else if (msg.type === "frames" && input) {
      heardAt = Date.now();
      ctxClock.observe(msg.ctxNow);
      const f = msg.frames;
      for (let i = 0; i < f.length; i += FRAME_STRIDE) {
        const midi = f[i + 1] > 0 ? hzToMidi(f[i + 1]) : null;
        latest = { midi, level: f[i + 3] };
        const perf = ctxClock.toPerf(f[i]);
        const tHost = perf === null ? null : socket.clock.toHost(perf);
        if (tHost !== null) pending.push({ t_host_ms: tHost, midi, level: f[i + 3] });
      }
    }
  };

  setInterval(() => {
    if (pending.length === 0) return;
    // Frames produced while disconnected are stale; drop them.
    socket.send({ type: "frames", frames: pending });
    pending = [];
  }, SEND_INTERVAL_MS);

  const showResume = () => {
    ui.resume.hidden = !broken();
  };
  ctx.onstatechange = () => {
    // Its time stood still meanwhile (as in `open`).
    if (ctx.state === "running") ctxClock = new CtxClock();
    showResume();
  };
  ui.resume.onclick = () => {
    ui.error.hidden = true;
    void revive(true);
  };
  window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    showResume();
    if (broken()) void revive(false);
  }, 2000);

  void requestWakeLock();
  onWake(() => {
    if (!active) return;
    void requestWakeLock();
    revivedAt = 0;
    // Often that is all it takes; the check above sees to the rest.
    heardAt = Date.now();
    if (ctx.state !== "running") void ctx.resume().catch(() => {});
  });

  ui.setup.hidden = true;
  capture = { open, close, send: (msg) => socket.send(msg) };
  active = true;
  // Starting it means singing: a phone switched off earlier is on again.
  ask(true);
  showActive();
  showResume();

  const render = () => {
    if (latest) {
      if (latest.midi === null) {
        ui.note.textContent = "–";
        ui.cents.innerHTML = "&nbsp;";
      } else {
        const { name: n, cents } = noteName(latest.midi);
        ui.note.textContent = n;
        ui.cents.textContent = `${cents >= 0 ? "+" : ""}${cents} cents`;
      }
      const db = 20 * Math.log10(Math.max(latest.level, 1e-6));
      ui.level.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    }
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}

let started: Promise<void> | null = null;

/** The microphone was started (then `micActive` says whether it is on; the connection may come and go). */
export function micStarted(): boolean {
  return started !== null;
}

function startError(e: unknown): string {
  const err = e as { name?: string; message?: string };
  return err.name === "NotAllowedError"
    ? "Microphone permission was denied. Allow it in the browser's site settings and try again."
    : `Could not start: ${err.message ?? String(e)}`;
}

/**
 * Starts the microphone unless it is on; call it inside a tap handler (see `start`). A
 * failure is shown on the Microphone tab and rejects with the same text.
 */
export function startMic(): Promise<void> {
  if (started) return started;
  ui.start.disabled = true;
  ui.error.hidden = true;
  started = start().catch((e: unknown) => {
    started = null;
    ui.start.disabled = false;
    const text = startError(e);
    showError(text);
    throw new Error(text);
  });
  return started;
}

ui.start.onclick = () => {
  startMic().catch(() => {}); // shown already
};
