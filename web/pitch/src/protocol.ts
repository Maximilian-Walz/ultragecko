// Wire types for /ws/mic and /ws/host. Mirrors crates/server/src/protocol.rs
// (the source of truth) and docs/mic-protocol.md.

import type { GeckoAvatar } from "./gecko/svg.ts";

/** Host-clock milliseconds since server start. */
export type HostMs = number;

export interface PitchFrame {
  t_host_ms: HostMs;
  /** Fractional MIDI note (69 = A4), or null when unvoiced. */
  midi: number | null;
  /** Window RMS, linear full scale. */
  level: number;
}

export type MicToServer =
  | { type: "hello"; name: string; user_agent: string; sample_rate: number; device_id?: string; gecko?: GeckoAvatar }
  /** The singer changed their gecko. */
  | { type: "gecko"; gecko: GeckoAvatar }
  | { type: "ping"; id: number; t0: number }
  | { type: "sync"; rtt_ms: number; offset_ms: number }
  | { type: "frames"; frames: PitchFrame[] }
  | { type: "active"; active: boolean };

export interface Pong {
  type: "pong";
  id: number;
  t0: number;
  t1: HostMs;
  t2: HostMs;
}

export type ServerToMic = { type: "welcome"; mic_id: number; host_time_ms: HostMs } | Pong;

export type HostToServer = { type: "ping"; id: number; t0: number };

export interface MicInfo {
  mic_id: number;
  name: string;
  user_agent: string;
  sample_rate: number;
  remote_addr: string;
  /** Stable per-phone id (local storage on the phone); null for older pages. */
  device_id: string | null;
  /** The player's gecko as the phone sent it (check with `parseAvatar`); null: none sent. */
  gecko: GeckoAvatar | null;
  rtt_ms: number | null;
  offset_ms: number | null;
}

export type ServerToHost =
  | { type: "snapshot"; phone_url: string; host_time_ms: HostMs; mics: MicInfo[] }
  | { type: "mic_connected"; mic: MicInfo }
  | { type: "mic_sync"; mic_id: number; rtt_ms: number; offset_ms: number }
  | { type: "mic_frames"; mic_id: number; server_rx_ms: HostMs; frames: PitchFrame[] }
  | { type: "mic_active"; mic_id: number; active: boolean }
  | { type: "mic_disconnected"; mic_id: number }
  | Pong;
