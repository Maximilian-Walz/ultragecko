/**
 * Pure helpers of the AudioEngine's quick start (see audio-engine.ts, "Starting before the
 * whole file is decoded"): sizing the head, frame-exact scheduling times and the check that
 * the head is a sample-exact prefix of the whole decode.
 */

/** The head is meant to cover this much song beyond the start position... */
export const HEAD_AHEAD_MS = 20_000;
/** ...and has to cover at least this much, else the start waits for the whole file. */
export const HEAD_MIN_AHEAD_MS = 8_000;
/** Smallest head worth decoding (bytes). */
export const HEAD_MIN_BYTES = 64 * 1024;
/** A head larger than this share of the file is not worth it: decode the whole file. */
export const HEAD_MAX_SHARE = 0.6;
/**
 * The end of a head is not trusted: the cut frame is incomplete, and resampling to the
 * context rate needs samples beyond it (measured: the last 0–16 frames differ).
 */
export const HEAD_TAIL_GUARD_S = 0.25;

/**
 * Formats the server sniffs (crates/server/src/library/probe.rs) whose decoded prefix was
 * verified sample-exact against the whole decode (shell/e2e/audio-head-e2e.mts). An MP4
 * with its index at the end cannot decode a prefix at all; that head decode fails and the
 * start waits for the whole file, as do formats not listed.
 */
export const HEAD_CODECS: ReadonlySet<string> = new Set(["mp3", "mp4", "webm", "ogg", "flac", "wav", "aac"]);

/**
 * Bytes to decode first for a start at `fromMs`, or 0 for "decode the whole file". The
 * size is estimated from the file size and a rough song length (the chart's end): the
 * decoded head says afterwards how far it really reaches.
 */
export function headBytes(totalBytes: number, fromMs: number, roughLengthMs: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  const want = Math.max(0, fromMs) + HEAD_AHEAD_MS;
  const length = Math.max(roughLengthMs || 0, want + 1);
  const bytes = Math.max(HEAD_MIN_BYTES, Math.ceil((totalBytes * want) / length));
  return bytes > totalBytes * HEAD_MAX_SHARE ? 0 : bytes;
}

/**
 * Size (bytes) of an ID3v2 tag at the start of `b` (header, body and footer), else 0. An
 * MP3's tag can hold cover art of several hundred KiB; the head is sized from what follows.
 */
export function id3v2Size(b: Uint8Array): number {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  if ((b[6] | b[7] | b[8] | b[9]) & 0x80) return 0; // not syncsafe: not a tag
  const body = (b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9];
  const footer = b[5] & 0x10 ? 10 : 0;
  return 10 + body + footer;
}

/**
 * The first frame `k` at or after time `t` (s) for which `k / sampleRate` converts back to
 * exactly `k`: the browser turns a time into frames with `time * sampleRate`, so a start,
 * stop or offset given this way lands on that frame with no sub-sample part (no
 * interpolation, and a stop and a start at the same time meet without a gap or overlap).
 */
export function exactFrame(t: number, sampleRate: number): number {
  let k = Math.max(0, Math.ceil(t * sampleRate - 1e-7));
  while ((k / sampleRate) * sampleRate !== k) k++;
  return k;
}

/** Same, for a frame count rounded to the nearest frame. */
export function exactNearestFrame(t: number, sampleRate: number): number {
  return exactFrame(Math.max(0, Math.round(t * sampleRate)) / sampleRate, sampleRate);
}

export interface PcmLike {
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly length: number;
  getChannelData(channel: number): Float32Array;
}

/**
 * Whether the first `frames` frames of `head` equal those of `full`, bit for bit, in every
 * channel. Returns the first differing frame, or -1 when they match.
 */
export function firstDifference(head: PcmLike, full: PcmLike, frames: number): number {
  if (head.numberOfChannels !== full.numberOfChannels || head.sampleRate !== full.sampleRate) return 0;
  const n = Math.min(frames, head.length, full.length);
  if (n < frames) return n;
  let first = -1;
  for (let c = 0; c < head.numberOfChannels; c++) {
    const a = head.getChannelData(c);
    const b = full.getChannelData(c);
    const end = first < 0 ? n : first;
    for (let i = 0; i < end; i++) {
      // Object.is: also tells -0 from 0 and compares NaN, so "equal" means identical samples.
      if (a[i] !== b[i] || (a[i] === 0 && !Object.is(a[i], b[i]))) {
        first = i;
        break;
      }
    }
  }
  return first;
}
