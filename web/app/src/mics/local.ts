/**
 * Local microphones: every audio input device the browser lists, captured with all
 * browser processing off (echo cancellation, noise suppression and auto gain would
 * distort pitch and level), in the *same AudioContext as song playback*. Stereo devices
 * are split into a Left and a Right mic (karaoke receivers carry two wireless mics on
 * L/R); each channel gets its own pitch-detector worklet.
 *
 * Timing: the worklet stamps each frame with the render context time of the block the
 * samples arrived in. Those samples were captured `inputLatency` before that block was
 * rendered, and music rendered at that block is heard `outputLatency` later; so the
 * music the singer heard while singing was rendered at
 * `frameCtx - inputLatency - outputLatency`, which is the reference clock of MicFrame.
 * Both latencies are what the browser reports; the rest is the calibrated mic offset.
 */
import { createPitchNode, stopPitchNode } from "@ultragecko/pitch/detector.ts";
import { hzToMidi } from "@ultragecko/pitch/notes.ts";
import { FRAME_STRIDE, type WorkletMessage } from "@ultragecko/pitch/worklet-types.ts";
import type { MicFrame, MicInfo } from "./types";

type Channel = "mono" | "L" | "R";

interface OpenDevice {
  deviceId: string;
  name: string;
  stream: MediaStream;
  track: MediaStreamTrack;
  source: MediaStreamAudioSourceNode;
  nodes: AudioWorkletNode[];
  channels: Channel[];
  /** Reported input latency (s); 0 when the browser does not report it. */
  inputLatencyS: number;
  sampleRate: number;
  ended: boolean;
}

/**
 * Inputs that are not microphones (PulseAudio/PipeWire loopbacks of the speakers). Listed
 * (the mic setup shows them behind "Show all inputs") but never opened with "all".
 */
export const NOT_A_MIC = /^monitor of /i;

export function localKey(name: string, ch: Channel): string {
  return `local:${name}#${ch}`;
}

function channelLabel(name: string, ch: Channel): string {
  return ch === "mono" ? name : `${name} · ${ch === "L" ? "Left" : "Right"}`;
}

export class LocalMics {
  /** Enumerated inputs: device id -> unique display name. */
  private devices = new Map<string, string>();
  private open = new Map<string, OpenDevice>();
  private opening = new Map<string, Promise<void>>();
  private errors = new Map<string, string>();
  private permission: "unknown" | "granted" | "denied" = "unknown";
  /** After the device list was re-read on a device change (plugged in, unplugged, replugged). */
  onDevicesChanged: (() => void) | null = null;

  constructor(
    private readonly ctx: AudioContext,
    private readonly emit: (key: string, frames: MicFrame[]) => void,
    private readonly onChange: () => void,
  ) {
    navigator.mediaDevices?.addEventListener("devicechange", () => void this.refresh().then(() => this.onDevicesChanged?.()));
  }

  get permissionState(): string {
    return this.permission;
  }

  /** Re-reads the device list (labels need microphone permission, asked for once). */
  async refresh(): Promise<void> {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    let list = await navigator.mediaDevices.enumerateDevices();
    if (list.some((d) => d.kind === "audioinput" && !d.label) && this.permission === "unknown") {
      // Labels are hidden until the page may use a microphone.
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach((t) => t.stop());
        this.permission = "granted";
      } catch {
        this.permission = "denied";
      }
      list = await navigator.mediaDevices.enumerateDevices();
    }
    const names = new Map<string, string>();
    const used = new Map<string, number>();
    for (const d of list) {
      if (d.kind !== "audioinput" || d.deviceId === "communications") continue;
      const base = (d.label || "Microphone").trim();
      const n = (used.get(base) ?? 0) + 1;
      used.set(base, n);
      names.set(d.deviceId, n > 1 ? `${base} (${n})` : base);
    }
    if (names.size) this.permission = "granted";
    this.devices = names;
    for (const [id, dev] of this.open) {
      if (!names.has(id) || dev.ended) this.close(id);
    }
    this.onChange();
  }

  /** Mics of all listed devices; devices not opened yet appear as one entry each. */
  infos(): MicInfo[] {
    const out: MicInfo[] = [];
    for (const [id, name] of this.devices) {
      const dev = this.open.get(id);
      if (dev) {
        const lat = dev.inputLatencyS ? `, input ${Math.round(dev.inputLatencyS * 1000)} ms` : "";
        for (const ch of dev.channels) {
          out.push({
            key: localKey(name, ch),
            kind: "local",
            label: channelLabel(name, ch),
            connected: !dev.ended,
            detail: `${dev.channels.length === 2 ? "stereo" : "mono"} input, ${dev.sampleRate / 1000} kHz${lat}`,
            device: name,
            channel: ch,
            monitor: NOT_A_MIC.test(name),
          });
        }
      } else {
        out.push({
          key: localKey(name, "mono"),
          kind: "local",
          label: name,
          connected: false,
          detail: this.errors.get(id) ?? (this.opening.has(id) ? "opening…" : "not opened"),
          device: name,
          channel: "mono",
          monitor: NOT_A_MIC.test(name),
        });
      }
    }
    return out;
  }

  /** Device ids whose mics include `key` (by device name). */
  private deviceFor(key: string): string | null {
    const m = /^local:(.*)#(mono|L|R)$/.exec(key);
    if (!m) return null;
    for (const [id, name] of this.devices) if (name === m[1]) return id;
    return null;
  }

  /**
   * Opens the devices behind these mic keys, or every device with `"all"` (monitors of the
   * speakers only with `"all+monitors"`).
   */
  async ensureOpen(keys: Iterable<string> | "all" | "all+monitors"): Promise<void> {
    const ids = new Set<string>();
    if (keys === "all" || keys === "all+monitors")
      for (const [id, name] of this.devices) {
        if (keys === "all+monitors" || !NOT_A_MIC.test(name)) ids.add(id);
      }
    else
      for (const k of keys) {
        const id = this.deviceFor(k);
        if (id) ids.add(id);
      }
    await Promise.all([...ids].map((id) => this.openDevice(id)));
  }

  private openDevice(deviceId: string): Promise<void> {
    if (this.open.has(deviceId)) return Promise.resolve();
    let p = this.opening.get(deviceId);
    if (!p) {
      p = this.doOpen(deviceId)
        .catch((e: unknown) => {
          const err = e as { name?: string; message?: string };
          this.errors.set(deviceId, err.name === "NotAllowedError" ? "permission denied" : `can't open: ${err.message ?? e}`);
        })
        .finally(() => {
          this.opening.delete(deviceId);
          this.onChange();
        });
      this.opening.set(deviceId, p);
      this.onChange();
    }
    return p;
  }

  private async doOpen(deviceId: string): Promise<void> {
    const name = this.devices.get(deviceId);
    if (name === undefined) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        // Stereo when the device has it (only possible with all processing off).
        channelCount: { ideal: 2 },
      },
      video: false,
    });
    const track = stream.getAudioTracks()[0];
    const st = track.getSettings() as MediaTrackSettings & { latency?: number };
    const stereo = (st.channelCount ?? 1) >= 2;
    const channels: Channel[] = stereo ? ["L", "R"] : ["mono"];
    const source = this.ctx.createMediaStreamSource(stream);
    const nodes: AudioWorkletNode[] = [];
    const dev: OpenDevice = {
      deviceId,
      name,
      stream,
      track,
      source,
      nodes,
      channels,
      inputLatencyS: typeof st.latency === "number" && Number.isFinite(st.latency) ? st.latency : 0,
      sampleRate: st.sampleRate ?? this.ctx.sampleRate,
      ended: false,
    };
    try {
      if (stereo) {
        const split = this.ctx.createChannelSplitter(2);
        source.connect(split);
        for (let ch = 0; ch < 2; ch++) {
          const node = await createPitchNode(this.ctx);
          nodes.push(node);
          split.connect(node, ch, 0);
        }
      } else {
        const node = await createPitchNode(this.ctx);
        nodes.push(node);
        source.connect(node);
      }
    } catch (e) {
      // No detector: release the capture (the OS would show the mic in use) and the nodes.
      release(dev);
      throw e;
    }
    nodes.forEach((node, i) => {
      const key = localKey(name, channels[i]);
      node.port.onmessage = (ev: MessageEvent<WorkletMessage>) => this.onWorklet(dev, key, ev.data);
    });
    track.addEventListener("ended", () => {
      dev.ended = true;
      this.onChange();
    });
    this.errors.delete(deviceId);
    this.open.set(deviceId, dev);
  }

  private onWorklet(dev: OpenDevice, key: string, msg: WorkletMessage): void {
    if (msg.type === "error") {
      this.errors.set(dev.deviceId, `pitch detector failed: ${msg.message}`);
      this.onChange();
      return;
    }
    if (msg.type !== "frames") return;
    // Render time of the heard music = frame time - input latency - output latency.
    const shift = dev.inputLatencyS + outputLatencyS(this.ctx);
    const f = msg.frames;
    const out: MicFrame[] = [];
    for (let i = 0; i < f.length; i += FRAME_STRIDE) {
      out.push({ refCtx: f[i] - shift, midi: f[i + 1] > 0 ? hzToMidi(f[i + 1]) : null, level: f[i + 3] });
    }
    this.emit(key, out);
  }

  private close(deviceId: string): void {
    const dev = this.open.get(deviceId);
    if (!dev) return;
    this.open.delete(deviceId);
    release(dev);
  }

  /** Resolves once no device is being opened (including opens started while waiting). */
  async settled(): Promise<void> {
    while (this.opening.size) await Promise.all(this.opening.values());
  }

  /**
   * Closes every open device that none of these mic keys uses. Devices still being opened
   * are not affected: wait for settled() first.
   */
  closeExcept(keys: Iterable<string>): void {
    const keep = new Set<string>();
    for (const k of keys) {
      const id = this.deviceFor(k);
      if (id) keep.add(id);
    }
    let closed = false;
    for (const id of [...this.open.keys()]) {
      if (keep.has(id)) continue;
      this.close(id);
      closed = true;
    }
    if (closed) this.onChange();
  }

  /** Reported latencies of an open mic's device (s), for diagnostics. */
  latencies(key: string): { inputS: number; outputS: number } | null {
    const id = this.deviceFor(key);
    const dev = id ? this.open.get(id) : undefined;
    return dev ? { inputS: dev.inputLatencyS, outputS: outputLatencyS(this.ctx) } : null;
  }
}

/** Stops capturing and ends the device's pitch detectors. */
function release(dev: OpenDevice): void {
  dev.track.stop();
  dev.stream.getTracks().forEach((t) => t.stop());
  dev.source.disconnect();
  for (const n of dev.nodes) stopPitchNode(n);
}

/** Render-to-audible latency (s) the browser reports for the context. */
export function outputLatencyS(ctx: AudioContext): number {
  const out = (ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0;
  return (ctx.baseLatency ?? 0) + out;
}
