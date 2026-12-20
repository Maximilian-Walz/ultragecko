// Creates pitch-detector AudioWorklet nodes (crates/pitch-wasm running in
// pitch-worklet.ts). Used by the phone page (web/mic) and by the game UI for
// local microphones (web/app), so both detect pitch with the same code.
//
// Each node analyses the first channel of its input and posts `frames`
// messages (see WorkletMessage): one frame per ~10 ms hop, stamped with the
// analysis window centre in AudioContext time.

import wasmUrl from "./generated/pitch.wasm?url";
import workletUrl from "./pitch-worklet.ts?worker&url";
import type { StopMessage } from "./worklet-types.ts";

let wasmBytes: Promise<ArrayBuffer> | null = null;
const modules = new WeakMap<BaseAudioContext, Promise<void>>();
const sinks = new WeakMap<BaseAudioContext, GainNode>();
/** Nodes created and not yet confirmed ended by their processor (tests check for leaks). */
let live = 0;

/** Pitch-detector processors that are still running (created, not yet stopped). */
export function livePitchNodes(): number {
  return live;
}

/** The detector's wasm bytes (fetched once; worklets cannot fetch themselves). */
export function pitchWasm(): Promise<ArrayBuffer> {
  wasmBytes ??= fetch(wasmUrl).then((r) => {
    if (!r.ok) throw new Error(`pitch.wasm: HTTP ${r.status}`);
    return r.arrayBuffer();
  });
  wasmBytes.catch(() => (wasmBytes = null));
  return wasmBytes;
}

/**
 * A new detector node on `ctx`. Connect a mono source to it; it is already
 * pulled by the context's destination through a muted gain (some browsers only
 * run nodes that are connected to the output).
 */
export async function createPitchNode(ctx: AudioContext): Promise<AudioWorkletNode> {
  let mod = modules.get(ctx);
  if (!mod) {
    mod = ctx.audioWorklet.addModule(workletUrl);
    modules.set(ctx, mod);
    mod.catch(() => modules.delete(ctx));
  }
  const [bytes] = await Promise.all([pitchWasm(), mod]);
  const node = new AudioWorkletNode(ctx, "pitch-detector", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
    // Copy: the bytes are structured-cloned per node anyway, and the cached
    // buffer must stay usable for the next one.
    processorOptions: { wasmBytes: bytes.slice(0) },
  });
  let sink = sinks.get(ctx);
  if (!sink) {
    sink = new GainNode(ctx, { gain: 0 });
    sink.connect(ctx.destination);
    sinks.set(ctx, sink);
  }
  node.connect(sink);
  live++;
  return node;
}

/**
 * Ends a detector node: its processor stops (process() returns false) and frees its wasm,
 * and the node is disconnected. Without this every closed device would keep a processor
 * running for the life of the context. Replaces the node's message handler.
 */
export function stopPitchNode(node: AudioWorkletNode): void {
  let counted = true;
  node.port.onmessage = (ev: MessageEvent<{ type?: string }>) => {
    if (ev.data?.type === "stopped" && counted) {
      counted = false;
      live--;
      node.port.onmessage = null;
    }
  };
  node.port.postMessage({ type: "stop" } satisfies StopMessage);
  node.disconnect();
}
