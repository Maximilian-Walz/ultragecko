// Messages from the pitch AudioWorklet to the main thread.

export type WorkletMessage =
  | { type: "ready"; sampleRate: number; windowLen: number; hopLen: number }
  | {
      type: "frames";
      /** AudioContext time (s) at the end of the block that produced these frames. */
      ctxNow: number;
      /** FRAME_STRIDE (4) values per frame: [t_ctx_s, hz (0 = unvoiced), clarity, rms]. */
      frames: Float64Array;
    }
  | { type: "error"; message: string }
  /** Answer to a StopMessage: the processor has ended (process() returned false). */
  | { type: "stopped" };

/** Main thread -> worklet: end the processor (it frees its wasm instance). */
export interface StopMessage {
  type: "stop";
}

export const FRAME_STRIDE = 4;
