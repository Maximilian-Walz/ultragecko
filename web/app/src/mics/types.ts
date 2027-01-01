/**
 * Microphones as the game sees them: local input channels (one per channel of a sound
 * card, so a stereo karaoke receiver with two wireless mics on L/R is two mics) and
 * phones connected through the server. See docs/mic-timing.md for the clock model.
 */

import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import type { Strictness } from "../settings";

export type MicKind = "local" | "phone";

/**
 * One pitch frame, stamped on the *reference clock*: the render time (AudioContext
 * seconds, the clock the song is scheduled on) of the music that was audible when the
 * sound was captured. A frame sung exactly in time with the song therefore maps to the
 * song position by plain playback arithmetic (`AudioEngine.songMsAtCtx`). Each source
 * converts its own timestamps to this clock; what neither the browser nor the protocol
 * reports (speaker/TV delay, acoustic path, unreported device buffering) remains and is
 * the per-mic latency offset found by calibration.
 */
export interface MicFrame {
  refCtx: number;
  /** Fractional MIDI note, or null when unvoiced. */
  midi: number | null;
  /** RMS of the analysis window, linear full scale. */
  level: number;
}

/** A phone's connection, measured from its frames of the last seconds. */
export interface PhoneLink {
  /** Typical delay (ms) from a sound at the phone to its frame here. */
  delayMs: number;
  /** The delay of its slowest frames (ms): stalls on the Wi-Fi. */
  worstMs: number;
  quality: "good" | "fair" | "poor";
}

export interface MicInfo {
  /** Stable key: `local:<device name>#<mono|L|R>` or `phone:<device id>`. */
  key: string;
  kind: MicKind;
  /** Display name, e.g. "USB Audio Device · Left" or the phone's name. */
  label: string;
  connected: boolean;
  /** Short status detail (sample rate, clock sync RTT, error). */
  detail: string;
  /** Local inputs: the device's display name (one device can give a Left and a Right mic). */
  device?: string;
  /** Local inputs: which channel of the device this mic is. */
  channel?: "mono" | "L" | "R";
  /** Local inputs that are not microphones (PulseAudio/PipeWire "Monitor of …" loopbacks). */
  monitor?: boolean;
  /** Phones: the gecko chosen there. */
  gecko?: GeckoAvatar;
}

/** A player: a microphone somebody sings with (settings.ts `MicSettings.player`). */
export interface Player extends Strictness {
  /** The mic's key. */
  key: string;
  kind: MicKind;
  /** The name given in the mic setup, or the phone's. */
  name: string;
  /** How the player looks everywhere in the game; `geckoColor` of it is their colour. */
  gecko: GeckoAvatar;
  connected: boolean;
  /** Sings every song, in this place (0-based); null: joins songs. */
  place: number | null;
}

/** Live state for meters and indicators. */
export interface MicLive {
  /** Smoothed RMS level. */
  level: number;
  /** Latest voiced pitch and when (performance.now()) it was seen. */
  midi: number | null;
  /** performance.now() of the latest frame (0 = never). */
  lastFrameAt: number;
  /** performance.now() of the latest frame above the silence threshold. */
  lastSoundAt: number;
}

export type FrameListener = (frames: MicFrame[]) => void;

/** Level (RMS) below which a mic counts as silent (about -46 dBFS). */
export const SILENCE_LEVEL = 0.005;
