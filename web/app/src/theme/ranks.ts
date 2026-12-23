/**
 * The game's words for how well someone sang (chosen by the user; keep them exact):
 * line rating popups, end titles by final score, the "Hibernating" special case and the
 * optional sublines under every title (positive, at most suspiciously so; never negative).
 */

import type { Pose } from "./geckos";

/** Line popups, level 1 (worst) to 8 (best). */
export const LINE_WORDS = [
  "Points for courage",
  "Love the confidence",
  "Great energy",
  "That's the spirit",
  "Look at you go",
  "Now we're singing",
  "Show-off",
  "Unreal",
] as const;

/** Popup level 1..8 of the scorer's line rating 0..8 (0 and 1 both give level 1). */
export function lineLevel(rating: number): number {
  return Math.max(1, Math.min(8, Math.round(rating)));
}

export function lineWord(rating: number): string {
  return LINE_WORDS[lineLevel(rating) - 1];
}

/** End titles, worst to best, with the score each starts at (UltraStar Deluxe's eight ranks). */
export const END_TITLES: readonly { title: string; from: number }[] = [
  { title: "Terrarium decor", from: 0 },
  { title: "Hatchling", from: 2010 },
  { title: "Tail dropper", from: 4010 },
  { title: "Night crawler", from: 5010 },
  { title: "Wall climber", from: 6010 },
  { title: "Ceiling walker", from: 7510 },
  { title: "Neon legend", from: 8510 },
  { title: "Ultragecko", from: 9010 },
];

/** Rank 1..8 of a final score. */
export function endRank(score: number): number {
  let r = 1;
  END_TITLES.forEach((t, i) => {
    if (score >= t.from) r = i + 1;
  });
  return r;
}

export function endTitle(score: number): string {
  return END_TITLES[endRank(score) - 1].title;
}

export const HIBERNATING = "Hibernating";

/**
 * "Nobody sang on that mic": the final score is below HIBERNATE_MAX_SCORE and voiced pitch
 * was heard in less than HIBERNATE_MAX_VOICED of the mic frames that fell inside the
 * player's notes (no frames at all, e.g. a disconnected mic, counts as 0). Both must hold,
 * so a quiet singer who still scores never gets it.
 */
export const HIBERNATE_MAX_SCORE = 300;
export const HIBERNATE_MAX_VOICED = 0.05;

export function isHibernating(score: number, voicedShare: number | null): boolean {
  return score < HIBERNATE_MAX_SCORE && (voicedShare ?? 0) < HIBERNATE_MAX_VOICED;
}

/** Ranks from here up (Neon legend, Ultragecko: the top two) get the triumph pose on the results. */
export const TRIUMPH_RANK = 7;

/**
 * A scored player's pose on the results: asleep when hibernating; triumph for the winner and
 * the top two titles; last place (see `lastPlace`) is disappointed unless its title is one of
 * the top two; idle otherwise.
 */
export function resultPose(rank: number, hibernating: boolean, winner: boolean, last: boolean): Pose {
  if (hibernating) return "asleep";
  if (last && rank < TRIUMPH_RANK) return "disappointed";
  return winner || rank >= TRIUMPH_RANK ? "triumph" : "idle";
}

/**
 * Results: who is in last place (the disappointed pose), by index into `totals` (null: not
 * scored, never last). Only with two or more scored players; all players tied for the
 * lowest total are last, unless everyone is tied (then nobody).
 */
export function lastPlace(totals: readonly (number | null)[]): boolean[] {
  const scored = totals.filter((t): t is number => t !== null);
  const low = Math.min(...scored);
  const none = scored.length < 2 || scored.every((t) => t === low);
  return totals.map((t) => !none && t === low);
}

/** The three lowest ranks share this pool (one is picked per result). */
const LOW_SUBLINES = [
  "We know you can do it once you start trying.",
  "The important thing is you had fun.",
  "Loud is also a quality.",
  "Nobody can say you held back.",
] as const;

/**
 * Sublines under the end titles (setting "Encouraging lines"), by rank: 0 Hibernating,
 * 1–8 Terrarium decor … Ultragecko. Tone: positive, at most so positive it is almost a
 * hidden insult; never negative. Several lines for a rank: one is picked per result.
 */
export const SUBLINES: Readonly<Record<number, readonly string[]>> = {
  0: ["A bold artistic silence."],
  1: LOW_SUBLINES,
  2: LOW_SUBLINES,
  3: LOW_SUBLINES,
  4: ["Respectable. The neighbours agree."],
  5: ["You have clearly done this in the shower."],
  6: ["Somebody has been practising."],
  7: ["The original artist is getting nervous."],
  8: ["Please leave some points for the others."],
};

/** Subline for a result (rank 0–8), stable for that result (same song, player and score). */
export function subline(rank: number, seed: string): string | null {
  const lines = SUBLINES[Math.max(0, Math.min(8, rank))];
  if (!lines?.length) return null;
  let x = 2166136261;
  for (let i = 0; i < seed.length; i++) x = Math.imul(x ^ seed.charCodeAt(i), 16777619);
  return lines[(x >>> 0) % lines.length];
}
