/**
 * Which gecko a player gets: the choices an avatar is made of (drawn by svg.ts) and a
 * look picked from a name, so everybody has their own gecko without choosing one. The same
 * name always gives the same gecko: changing the lists or `pick` changes everyone's.
 */
import { GECKO_COLORS, type GeckoAvatar, type GeckoColor, type GeckoPattern } from "./svg.ts";

export const COLORS = Object.keys(GECKO_COLORS) as GeckoColor[];
export const PATTERNS: readonly GeckoPattern[] = ["dots", "leopard", "bands", "stripe"];

/** Colours offered for the pattern: neon ones, then dark ones. */
export const PATTERN_COLORS: readonly { name: string; hex: string }[] = [
  { name: "Orange", hex: "#ff6a14" },
  { name: "Yellow", hex: "#ffd23c" },
  { name: "Cream", hex: "#ffe9c8" },
  { name: "Lime", hex: "#a8ff3e" },
  { name: "Mint", hex: "#5affc8" },
  { name: "Sky", hex: "#5ac8ff" },
  { name: "Lilac", hex: "#c79bff" },
  { name: "Pink", hex: "#ff5ac0" },
  { name: "Red", hex: "#e00a0a" },
  { name: "Brown", hex: "#3a1806" },
  { name: "Plum", hex: "#2a0620" },
  { name: "Night", hex: "#0a1030" },
];

/** Smallest difference (see `contrast`) at which a pattern reads well from the sofa. */
export const MIN_CONTRAST = 0.25;

/** One in this many picked geckos has a crest. */
const CREST_ONE_IN = 3;

/** `#rrggbb` in OKLab, where distances match how different two colours look. */
function oklab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459945 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** How well a pattern colour shows on a gecko: against its skin and the glow lighting it. */
export function contrast(color: GeckoColor, patternColor: string): number {
  const p = oklab(patternColor);
  const { body, glow } = GECKO_COLORS[color];
  return Math.min(...[body, glow].map((hex) => Math.hypot(...oklab(hex).map((v, i) => v - p[i]))));
}

/** A look from a source of numbers in [0, 1). */
function pick(next: () => number): GeckoAvatar {
  const one = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  const color = one(COLORS);
  return {
    color,
    pattern: one(PATTERNS),
    patternColor: one(PATTERN_COLORS.filter((p) => contrast(color, p.hex) >= MIN_CONTRAST)).hex,
    crest: next() < 1 / CREST_ONE_IN,
  };
}

/** The gecko for a name; case and spaces around it do not matter. */
export function avatarFromName(name: string): GeckoAvatar {
  // FNV-1a over the name, then mulberry32 for as many numbers as needed.
  let seed = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(name.trim().normalize("NFC").toLowerCase())) seed = Math.imul(seed ^ byte, 0x01000193);
  return pick(() => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  });
}

/** Any gecko, with a pattern that shows. */
export function randomAvatar(): GeckoAvatar {
  return pick(Math.random);
}

/** A stored or received gecko, or null if it is not one of the choices offered. */
export function parseAvatar(raw: unknown): GeckoAvatar | null {
  const { color, pattern, patternColor, crest } = (raw ?? {}) as Partial<Record<keyof GeckoAvatar, unknown>>;
  const c = COLORS.find((x) => x === color);
  const p = PATTERNS.find((x) => x === pattern);
  const pc = PATTERN_COLORS.find((x) => x.hex === patternColor);
  return c && p && pc ? { color: c, pattern: p, patternColor: pc.hex, crest: crest === true } : null;
}

/** The colour that stands for a player with this gecko: lane, bars, cards. */
export function geckoColor(avatar: GeckoAvatar): string {
  return GECKO_COLORS[avatar.color].line;
}

/** "blue gecko", as in "You are the blue gecko". */
export function geckoName(avatar: GeckoAvatar): string {
  return `${avatar.color} gecko`;
}
