// Placeholder covers, shared by the game (song select, queue) and the phone page, so a song
// without a cover looks the same on both: its initials on a colour derived from the song.

/** Deterministic hue (0–359) for placeholder art. */
export function hueOf(s: string): number {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
  return (x >>> 0) % 360;
}

/** First letters of artist and title, leading articles skipped ("The Beatles" → B). */
export function initials(artist: string, title: string): string {
  const word = (s: string) => s.trim().replace(/^(the|die|der|das|la|le|los|les)\s+/i, "").trim();
  const a = word(artist)[0] ?? "";
  const t = word(title)[0] ?? "";
  return (a + t).toUpperCase() || "♪";
}
