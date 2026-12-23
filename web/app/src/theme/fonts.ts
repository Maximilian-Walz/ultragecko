/**
 * Bundled, openly licensed fonts (SIL OFL; the game runs offline, no CDN):
 *  - Tilt Neon: the neon-sign face (wordmark, end titles, rating popups, count-in).
 *  - Atkinson Hyperlegible Next: all running text, lyrics and numbers (built for
 *    legibility; distinct letterforms read from a sofa at 3 m).
 */
import "@fontsource/tilt-neon/latin-400.css";
import "@fontsource/tilt-neon/latin-ext-400.css";
import "@fontsource-variable/atkinson-hyperlegible-next/wght.css";
// Italic: freestyle syllables in the sing screen's lyrics (the UltraStar convention).
import "@fontsource-variable/atkinson-hyperlegible-next/wght-italic.css";

const FALLBACK = '"Noto Sans", "DejaVu Sans", system-ui, sans-serif';
export const FONT_TEXT = `"Atkinson Hyperlegible Next Variable", ${FALLBACK}`;
export const FONT_SIGN = `"Tilt Neon", ${FONT_TEXT}`;

let ready: Promise<void> | null = null;

/** Loads the faces canvas drawing needs (canvas text never waits for webfonts by itself). */
export function loadFonts(): Promise<void> {
  ready ??= Promise.all([
    document.fonts.load(`400 40px "Tilt Neon"`),
    document.fonts.load(`700 40px "Atkinson Hyperlegible Next Variable"`),
    document.fonts.load(`600 40px "Atkinson Hyperlegible Next Variable"`),
    document.fonts.load(`italic 700 40px "Atkinson Hyperlegible Next Variable"`),
  ])
    .then(() => undefined)
    .catch(() => undefined);
  return ready;
}

let generation = 0;
let watching = false;

/**
 * Bumped whenever the page finishes loading font faces. The fonts' subsets load on first
 * use (a lyric with a letter outside latin pulls in latin-ext only when it is measured),
 * so text measured before such a load was measured in the fallback face: canvas code that
 * caches measurements compares this to drop them.
 */
export function fontGeneration(): number {
  if (!watching) {
    watching = true;
    document.fonts.addEventListener("loadingdone", () => generation++);
  }
  return generation;
}
