/**
 * Skipping instrumental parts on the sing screen (Enter): the intro, a long break mid-song
 * and the outro. Pure, so the tests can check the timing without a song playing.
 */

/** Offer a skip when more than this much music without notes lies ahead. */
export const SKIP_MIN_MS = 10_000;
/** Skipping an intro or a break lands this long before the next note. */
export const SKIP_LEAD_MS = 3_000;
/**
 * The outro is offered this long after the last note ends: the last line is decided
 * (mic frames arrive up to ~0.5 s late) and its popup (1.5 s) has played.
 */
export const OUTRO_DELAY_MS = 2_500;

export type SkipOffer =
  /** Jump to `toMs` (SKIP_LEAD_MS before the next note); "intro" before the first note. */
  | { kind: "intro" | "break"; toMs: number }
  /** End the song now, as if it had played to its end. */
  | { kind: "outro" };

/**
 * When the outro skip starts: OUTRO_DELAY_MS after the last note of the song (`lastNoteMs`,
 * every voice), if more than SKIP_MIN_MS of the song are left from there; else null.
 * `endMs`: where the song ends (#END or the audio's end); not finite while unknown (the
 * audio still decoding, no #END): then there is no outro skip (yet).
 */
export function outroStartMs(lastNoteMs: number, endMs: number): number | null {
  if (!Number.isFinite(endMs) || !Number.isFinite(lastNoteMs)) return null;
  const from = lastNoteMs + OUTRO_DELAY_MS;
  return endMs - from > SKIP_MIN_MS ? from : null;
}

/**
 * What Enter skips at song time `t`, or null. `spans`: sorted, merged [start, end] of the
 * notes in use (intro and breaks); `firstNoteMs` tells the intro from a break.
 */
export function skipOffer(t: number, spans: readonly (readonly [number, number])[], firstNoteMs: number, lastNoteMs: number, endMs: number): SkipOffer | null {
  if (!spans.length) return null;
  const next = spans.find((s) => s[1] > t);
  if (next) {
    if (next[0] <= t || next[0] - t <= SKIP_MIN_MS) return null; // inside a note, or close to one
    return { kind: t < firstNoteMs ? "intro" : "break", toMs: next[0] - SKIP_LEAD_MS };
  }
  const outro = outroStartMs(lastNoteMs, endMs);
  return outro !== null && t >= outro && endMs - t > SKIP_MIN_MS ? { kind: "outro" } : null;
}
