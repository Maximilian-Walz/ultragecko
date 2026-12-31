// Phone microphone page: captures audio, detects pitch on the phone (wasm in
// an AudioWorklet) and streams timestamped pitch frames to the host.

import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import { ClockSync } from "@ultragecko/pitch/clock.ts";
import { createPitchNode, pitchWasm } from "@ultragecko/pitch/detector.ts";
import { hzToMidi, noteName } from "@ultragecko/pitch/notes.ts";
import type { MicToServer, PitchFrame, ServerToMic } from "@ultragecko/pitch/protocol.ts";
import { FRAME_STRIDE, type WorkletMessage } from "@ultragecko/pitch/worklet-types.ts";
import { deviceId, guestName, onNameChange, setGuestName } from "./identity.ts";

const SEND_INTERVAL_MS = 50;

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
/** Connection attempts in a row that never opened before it counts as refused. */
const REFUSED_AFTER = 3;

class MicSocket {
  private ws: WebSocket | null = null;
  private retryMs = RETRY_MIN_MS;
  /** Attempts in a row that never opened (the host answers 503 before the upgrade when full). */
  private failedOpens = 0;
  readonly clock = new ClockSync({
    sendPing: (id, t0) => this.send({ type: "ping", id, t0 }),
    onSync: ({ rttMs, offsetMs }) => {
      ui.rtt.textContent = `${rttMs.toFixed(1)} ms`;
      this.send({ type: "sync", rtt_ms: rttMs, offset_ms: offsetMs });
    },
  });

  private readonly hello: () => MicToServer;
  constructor(hello: () => MicToServer) {
    this.hello = hello;
  }

  /** Test hook: drops the connection as if the network went away (it reconnects). */
  drop(): void {
    this.ws?.close();
  }

  connect(): void {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/mic`);
    this.ws = ws;
    setConn("off", "connecting…");
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.retryMs = RETRY_MIN_MS;
      this.failedOpens = 0;
      ui.error.hidden = true;
      setConn("on", "connected");
      flickerOn();
      this.send(this.hello());
      this.clock.start();
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string) as ServerToMic;
      if (msg.type === "pong") this.clock.onPong(msg);
      else if (msg.type === "welcome") ui.micid.textContent = String(msg.mic_id);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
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
        delay = REFUSED_RETRY_MS;
      }
      setConn("off", `disconnected, retrying in ${(delay / 1000).toFixed(1)} s`);
      setTimeout(() => this.connect(), delay);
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

async function start(): Promise<void> {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone access needs a secure page. Open this page via the https:// link or QR code.");
  }
  // Create and resume the context inside the tap handler, before any await:
  // iOS Safari only lets a user gesture unlock audio synchronously.
  const ctx = new AudioContext({ latencyHint: "interactive" });
  const resumed = ctx.resume();

  // A failed start (permission denied, no detector) must release what it opened: each retry
  // tap would otherwise keep another capture and AudioContext (Android limits them).
  let stream: MediaStream | null = null;
  let node: AudioWorkletNode;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    });
    await resumed.catch(() => {});
    ui.rate.textContent = `${ctx.sampleRate} Hz`;
    node = await createPitchNode(ctx);
    ctx.createMediaStreamSource(stream).connect(node);
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    void ctx.close().catch(() => {});
    throw e;
  }

  const name = ui.name.value.trim() || guestName() || "Singer";
  setGuestName(name);
  ui.singingAs.textContent = `Singing as ${name}`;
  const socket = new MicSocket(() => ({
    type: "hello",
    name,
    user_agent: navigator.userAgent,
    sample_rate: ctx.sampleRate,
    device_id: deviceId(),
  }));
  socket.connect();
  exposeForAutomation("ugMic", { drop: () => socket.drop() });

  const ctxClock = new CtxClock();
  let pending: PitchFrame[] = [];
  let latest: { midi: number | null; level: number } | null = null;

  node.port.onmessage = (ev: MessageEvent<WorkletMessage>) => {
    const msg = ev.data;
    if (msg.type === "error") {
      showError(`Pitch detector failed: ${msg.message}`);
    } else if (msg.type === "frames") {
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
    ui.resume.hidden = ctx.state === "running";
  };
  ctx.onstatechange = showResume;
  showResume();
  ui.resume.onclick = () => void ctx.resume();

  void requestWakeLock();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void requestWakeLock();
      if (ctx.state !== "running") void ctx.resume().catch(() => {});
    }
  });

  ui.setup.hidden = true;
  ui.live.hidden = false;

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

/** The microphone was started (it then stays on; the connection may still come and go). */
export function micStarted(): boolean {
  return started !== null;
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
    const err = e as { name?: string; message?: string };
    const text =
      err.name === "NotAllowedError"
        ? "Microphone permission was denied. Allow it in the browser's site settings and try again."
        : `Could not start: ${err.message ?? String(e)}`;
    showError(text);
    throw new Error(text);
  });
  return started;
}

ui.start.onclick = () => {
  startMic().catch(() => {}); // shown already
};
