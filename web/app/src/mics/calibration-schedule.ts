/**
 * The latency calibration's tone sequence. Pure data without imports, so the automated
 * end-to-end test (shell/e2e/sing-e2e.mts, run by Node) can put the very same bursts
 * into its fake-microphone recording.
 *
 * Twelve short tones alternating between E5 and A5, at irregular intervals: alternating
 * pitches and uneven gaps mean a tone heard late can never be mistaken for a later tone
 * of the same pitch (those are at least 1.4 s apart), up to the largest delay searched.
 */
export interface Burst {
  /** Start, ms from the start of the calibration recording. */
  startMs: number;
  durMs: number;
  /** MIDI note. */
  midi: number;
}

export const BURST_MS = 160;
const FIRST_MS = 800;
const GAPS_MS = [930, 780, 1010, 860, 720, 970, 820, 1060, 750, 900, 840];
const PITCHES = [76, 81];

export const BURSTS: Burst[] = (() => {
  const out: Burst[] = [];
  let t = FIRST_MS;
  for (let i = 0; i <= GAPS_MS.length; i++) {
    out.push({ startMs: t, durMs: BURST_MS, midi: PITCHES[i % 2] });
    t += GAPS_MS[i] ?? 0;
  }
  return out;
})();

/** Search window for a burst's echo in mic frames, relative to its start. */
export const SEARCH_BEFORE_MS = 150;
export const SEARCH_AFTER_MS = 850;
/** Length of the calibration recording (last burst + the largest delay searched). */
export const CALIBRATION_MS = BURSTS[BURSTS.length - 1].startMs + BURST_MS + SEARCH_AFTER_MS + 200;

/** One burst's samples (a tone with a few harmonics, 8 ms fades), for any sample rate. */
export function burstSample(b: Burst, tSec: number): number {
  const f = 440 * 2 ** ((b.midi - 69) / 12);
  const d = b.durMs / 1000;
  if (tSec < 0 || tSec >= d) return 0;
  const fade = Math.min(1, tSec / 0.008, (d - tSec) / 0.008);
  const w = 2 * Math.PI * f * tSec;
  return fade * (0.5 * Math.sin(w) + 0.2 * Math.sin(2 * w) + 0.1 * Math.sin(3 * w));
}
