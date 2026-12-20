// Host debug page: lists connected phone mics, draws their pitch trails and
// shows latency numbers. "Frame age" = host-clock now minus the frame's
// t_host_ms, i.e. how old a pitch value is when the host gets to use it.

import { ClockSync } from "@ultragecko/pitch/clock.ts";
import { noteName } from "@ultragecko/pitch/notes.ts";
import type { HostToServer, MicInfo, PitchFrame, ServerToHost } from "@ultragecko/pitch/protocol.ts";

const TRAIL_MS = 8000;
const STATS_WINDOW_MS = 5000;
const MIDI_LO = 36; // C2
const MIDI_HI = 84; // C6

/** min/avg/max of values seen in the last `windowMs`. */
class RollingStats {
  private items: { t: number; v: number }[] = [];
  private readonly windowMs: number;
  constructor(windowMs: number) {
    this.windowMs = windowMs;
  }
  add(t: number, v: number): void {
    this.items.push({ t, v });
  }
  summary(now: number): { min: number; avg: number; max: number; count: number } | null {
    while (this.items.length && this.items[0].t < now - this.windowMs) this.items.shift();
    if (!this.items.length) return null;
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const { v } of this.items) {
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
    }
    return { min, avg: sum / this.items.length, max, count: this.items.length };
  }
}

interface MicView {
  info: MicInfo;
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  trail: PitchFrame[];
  age: RollingStats;
  serverAge: RollingStats;
  lastMidi: number | null;
}

const mics = new Map<number, MicView>();
const micsEl = document.getElementById("mics")!;
const emptyEl = document.getElementById("empty")!;
const template = document.getElementById("mic-template") as HTMLTemplateElement;

let ws: WebSocket;
const clock = new ClockSync({
  sendPing: (id, t0) => {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: "ping", id, t0 } satisfies HostToServer));
    return true;
  },
  onSync: ({ rttMs }) => {
    document.getElementById("host-rtt")!.textContent = `${rttMs.toFixed(2)} ms`;
  },
});

function upsertMic(info: MicInfo): void {
  const existing = mics.get(info.mic_id);
  if (existing) {
    existing.info = info;
    return;
  }
  const root = (template.content.firstElementChild as HTMLElement).cloneNode(true) as HTMLElement;
  micsEl.append(root);
  mics.set(info.mic_id, {
    info,
    root,
    canvas: root.querySelector("canvas")!,
    trail: [],
    age: new RollingStats(STATS_WINDOW_MS),
    serverAge: new RollingStats(STATS_WINDOW_MS),
    lastMidi: null,
  });
}

function onMessage(msg: ServerToHost): void {
  switch (msg.type) {
    case "snapshot": {
      const a = document.getElementById("phone-url") as HTMLAnchorElement;
      a.href = a.textContent = msg.phone_url;
      for (const m of mics.values()) m.root.remove();
      mics.clear();
      msg.mics.forEach(upsertMic);
      break;
    }
    case "mic_connected":
      upsertMic(msg.mic);
      break;
    case "mic_disconnected":
      mics.get(msg.mic_id)?.root.remove();
      mics.delete(msg.mic_id);
      break;
    case "mic_sync": {
      const m = mics.get(msg.mic_id);
      if (m) Object.assign(m.info, { rtt_ms: msg.rtt_ms, offset_ms: msg.offset_ms });
      break;
    }
    case "mic_frames": {
      const m = mics.get(msg.mic_id);
      const now = clock.hostNow();
      if (!m) break;
      for (const f of msg.frames) {
        m.trail.push(f);
        if (now !== null) m.age.add(now, now - f.t_host_ms);
        m.serverAge.add(msg.server_rx_ms, msg.server_rx_ms - f.t_host_ms);
        m.lastMidi = f.midi;
      }
      break;
    }
    case "pong":
      clock.onPong(msg);
      break;
  }
}

function connect(): void {
  ws = new WebSocket(`ws://${location.host}/ws/host`);
  const conn = document.getElementById("host-conn")!;
  ws.onopen = () => {
    conn.textContent = "connected";
    clock.start();
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data as string) as ServerToHost);
  ws.onclose = () => {
    conn.textContent = "disconnected, retrying…";
    clock.stop();
    setTimeout(connect, 1000);
  };
}

const fmt = (s: { min: number; avg: number; max: number } | null) =>
  s ? `${s.min.toFixed(0)} / ${s.avg.toFixed(0)} / ${s.max.toFixed(0)} ms` : "–";

function updateNumbers(): void {
  const now = clock.hostNow();
  emptyEl.hidden = mics.size > 0;
  for (const m of mics.values()) {
    const q = (sel: string) => m.root.querySelector(sel)!;
    q(".name").textContent = m.info.name;
    q(".meta").textContent = `#${m.info.mic_id} · ${m.info.remote_addr} · ${m.info.sample_rate} Hz · ${m.info.user_agent}`;
    q(".note").textContent = m.lastMidi === null ? "–" : noteName(m.lastMidi).name;
    q(".rtt").textContent = m.info.rtt_ms === null ? "–" : `${m.info.rtt_ms.toFixed(1)} ms`;
    q(".offset").textContent = m.info.offset_ms === null ? "–" : `${m.info.offset_ms.toFixed(1)} ms`;
    if (now !== null) {
      const age = m.age.summary(now);
      q(".age").textContent = fmt(age);
      q(".fps").textContent = age ? (age.count / (STATS_WINDOW_MS / 1000)).toFixed(0) : "–";
      q(".sage").textContent = fmt(m.serverAge.summary(now));
    }
  }
}

function draw(): void {
  const now = clock.hostNow();
  for (const m of mics.values()) {
    const c = m.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr);
    const h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) Object.assign(c, { width: w, height: h });
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, w, h);
    const y = (midi: number) => h - ((midi - MIDI_LO) / (MIDI_HI - MIDI_LO)) * h;
    // Grid: a line per C.
    g.fillStyle = "#8888";
    g.font = `${11 * dpr}px system-ui`;
    for (let midi = MIDI_LO; midi <= MIDI_HI; midi += 12) {
      g.fillRect(0, y(midi), w, 1);
      g.fillText(noteName(midi).name, 4 * dpr, y(midi) - 3 * dpr);
    }
    if (now === null) continue;
    while (m.trail.length && m.trail[0].t_host_ms < now - TRAIL_MS) m.trail.shift();
    const x = (t: number) => w - ((now - t) / TRAIL_MS) * w;
    for (const f of m.trail) {
      if (f.midi === null) continue;
      const alpha = Math.min(1, 0.3 + f.level * 8);
      g.fillStyle = `rgba(61, 220, 132, ${alpha})`;
      g.fillRect(x(f.t_host_ms) - dpr, y(f.midi) - 1.5 * dpr, 2 * dpr, 3 * dpr);
    }
  }
  requestAnimationFrame(draw);
}

connect();
setInterval(updateNumbers, 250);
requestAnimationFrame(draw);
