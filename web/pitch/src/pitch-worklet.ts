// AudioWorklet processor running the Rust pitch detector (crates/pitch-wasm).
//
// Worklet scopes have no fetch/TextDecoder, so the main thread passes the
// wasm bytes in processorOptions and we instantiate them here. The module has
// no imports and only exchanges numbers and memory pointers.
//
// Messages posted to the main thread (see WorkletMessage):
// - ready: detector parameters
// - frames: Float64Array of FRAME_STRIDE values per frame
//   [t_ctx_s, frequency_hz (0 = unvoiced), clarity, rms]; t_ctx_s is the
//   window centre in AudioContext time, plus ctxNow = context time at the end
//   of the block that produced them (for mapping to performance.now()).
// - error
// - stopped: answer to a "stop" message (StopMessage); process() then returns
//   false, so the processor ends and its wasm instance can be collected

import { anchorStream } from "./stream-clock.ts";
import type { StopMessage, WorkletMessage } from "./worklet-types.ts";

// Minimal declarations for the AudioWorkletGlobalScope.
declare const sampleRate: number;
declare const currentTime: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

interface PitchExports {
  memory: WebAssembly.Memory;
  init(sampleRate: number): number;
  input_ptr(): number;
  input_capacity(): number;
  frames_ptr(): number;
  frame_stride(): number;
  window_len(): number;
  hop_len(): number;
  process(len: number): number;
}

class PitchProcessor extends AudioWorkletProcessor {
  private wasm: PitchExports | null = null;
  private input: Float32Array | null = null;
  private frames: Float64Array | null = null;
  private stride = 4;
  /** Context time of the first sample fed to the detector. */
  private streamStart: number | null = null;
  /** Samples fed to the detector so far. */
  private fed = 0;
  private failed = false;
  private stopped = false;

  constructor(options: { processorOptions: { wasmBytes: ArrayBuffer } }) {
    super();
    this.port.onmessage = (ev: MessageEvent<StopMessage>) => {
      if (ev.data?.type !== "stop" || this.stopped) return;
      this.stopped = true;
      this.wasm = null;
      this.input = null;
      this.frames = null;
      this.post({ type: "stopped" });
    };
    WebAssembly.instantiate(options.processorOptions.wasmBytes, {})
      .then(({ instance }) => {
        if (this.stopped) return;
        const wasm = instance.exports as unknown as PitchExports;
        if (wasm.init(sampleRate) !== 0) throw new Error(`unsupported sample rate ${sampleRate}`);
        // init() did all allocations, so these views stay valid.
        this.stride = wasm.frame_stride();
        this.input = new Float32Array(wasm.memory.buffer, wasm.input_ptr(), wasm.input_capacity());
        const maxFrames = Math.ceil(wasm.input_capacity() / wasm.hop_len()) + 1;
        this.frames = new Float64Array(wasm.memory.buffer, wasm.frames_ptr(), maxFrames * this.stride);
        this.wasm = wasm;
        this.post({
          type: "ready",
          sampleRate,
          windowLen: wasm.window_len(),
          hopLen: wasm.hop_len(),
        });
      })
      .catch((e: unknown) => {
        this.failed = true;
        this.post({ type: "error", message: String(e) });
      });
  }

  private post(msg: WorkletMessage, transfer: Transferable[] = []): void {
    this.port.postMessage(msg, transfer);
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    const channel = inputs[0]?.[0];
    const wasm = this.wasm;
    if (!wasm || !this.input || !this.frames || !channel) return !this.failed;

    // Sample n of the stream is at streamStart + n / sampleRate; re-anchored after an
    // input gap (see stream-clock.ts).
    this.streamStart = anchorStream(this.streamStart, this.fed, currentTime, sampleRate);
    this.fed += channel.length;
    this.input.set(channel);
    const count = wasm.process(channel.length);
    if (count > 0) {
      const out = this.frames.slice(0, count * this.stride);
      for (let i = 0; i < out.length; i += this.stride) out[i] += this.streamStart;
      this.post(
        { type: "frames", ctxNow: currentTime + channel.length / sampleRate, frames: out },
        [out.buffer],
      );
    }
    return true;
  }
}

registerProcessor("pitch-detector", PitchProcessor);
