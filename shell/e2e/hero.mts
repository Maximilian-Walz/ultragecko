/**
 * README hero image and GitHub social preview, rendered from the game's own pieces: the
 * Tilt Neon wordmark with the game's neon glow (web/app/src/styles/wordmark.css
 * .wm-ultra/.wm-gecko), four singing geckos as the game draws them (web/pitch/src/gecko),
 * glass note tubes in the player colours, on the night-violet
 * background.
 *
 *   node shell/e2e/hero.mts        (or: pnpm --dir shell hero)
 *
 * Writes docs/hero.png (1600x500) and docs/social-preview.png (1280x640). The social
 * preview is uploaded by hand in the GitHub repository settings (Settings > General >
 * Social preview).
 */
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { art as SINGING } from "../../web/pitch/src/gecko/art/singing.ts";
import { GECKO_COLORS, geckoSvg, type GeckoAvatar } from "../../web/pitch/src/gecko/svg.ts";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "../..");
const APP = path.join(ROOT, "web/app");
const font = (pkg: string, file: string) =>
  `data:font/woff2;base64,${readFileSync(path.join(path.dirname(require.resolve(`${pkg}/package.json`, { paths: [APP] })), "files", file)).toString("base64")}`;
const gecko = (a: GeckoAvatar) => `data:image/svg+xml;base64,${Buffer.from(geckoSvg(SINGING, a)).toString("base64")}`;

const LOOKS: GeckoAvatar[] = [
  { color: "blue", pattern: "dots", patternColor: "#ff6a14", crest: false },
  { color: "yellow", pattern: "leopard", patternColor: "#3a1806", crest: false },
  { color: "green", pattern: "stripe", patternColor: "#e00a0a", crest: false },
  { color: "pink", pattern: "bands", patternColor: "#5affc8", crest: true },
];
const GECKOS = LOOKS.map((a) => [a, GECKO_COLORS[a.color].line] as const);

function findChromium(): string {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = path.join(homedir(), ".cache/ms-playwright");
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  for (const d of dirs.reverse()) {
    const exe = path.join(base, d, "chrome-linux64/chrome");
    if (existsSync(exe)) return exe;
  }
  throw new Error("no Chromium found; set CHROMIUM=/path/to/chrome");
}

/** A row of glass note tubes (like the sing screen's lanes) in one player's colour. */
function tubes(color: string, y: number, seed: number, width: number, lit: number): string {
  let x = -40 + ((seed * 37) % 60);
  let out = "";
  let k = 0;
  while (x < width) {
    const w = 60 + ((seed * 13 + k * 29) % 5) * 34;
    const dy = (((seed + k) * 7) % 5) * 9 - 18;
    const on = (k + seed) % 3 !== 0 && x > width * lit;
    out += `<i class="tube${on ? " on" : ""}" style="left:${x}px;top:${y + dy}px;width:${w}px;--c:${color}"></i>`;
    x += w + 18 + ((k * 11 + seed) % 4) * 22;
    k++;
  }
  return out;
}

function page(w: number, h: number, layout: "wide" | "card"): string {
  const wide = layout === "wide";
  const size = wide ? 168 : 150;
  const gh = wide ? 245 : 230;
  const geckoImg = ([g, c]: readonly [GeckoAvatar, string], flip: boolean) =>
    `<img class="gecko" src="${gecko(g)}" style="height:${gh}px;--c:${c};${flip ? "transform:scaleX(-1);" : ""}">`;
  const rows = wide
    ? GECKOS.map(([, c], i) => tubes(c, 70 + i * 105, i + 1, w, 0)).join("")
    : GECKOS.map(([, c], i) => tubes(c, 60 + i * 140, i + 2, w, 0)).join("");
  const sign = `<div class="wordmark" style="font-size:${size}px"><span class="wm-ultra">ultra</span><span class="wm-gecko">gecko</span></div>`;
  const tag = `<p class="tag">${wide ? "Karaoke party game · UltraStar songs · phones as microphones" : "Karaoke party game<br>UltraStar songs · phones as microphones"}</p>`;
  const body = wide
    ? `<div class="side left">${geckoImg(GECKOS[0], false)}${geckoImg(GECKOS[1], false)}</div>
       <div class="centre">${sign}${tag}</div>
       <div class="side right">${geckoImg(GECKOS[2], true)}${geckoImg(GECKOS[3], true)}</div>`
    : `<div class="centre">${sign}${tag}<div class="row">${GECKOS.map((g) => geckoImg(g, false)).join("")}</div></div>`;
  return `<!doctype html><html><head><style>
  @font-face { font-family: "Tilt Neon"; src: url(${font("@fontsource/tilt-neon", "tilt-neon-latin-400-normal.woff2")}) format("woff2"); }
  @font-face { font-family: "Atkinson"; font-weight: 200 800; src: url(${font("@fontsource-variable/atkinson-hyperlegible-next", "atkinson-hyperlegible-next-latin-wght-normal.woff2")}) format("woff2"); }
  :root { --pink: #ff4fd8; --cyan: #3ff2ff; }
  html, body { margin: 0; width: ${w}px; height: ${h}px; overflow: hidden; }
  body {
    position: relative;
    background:
      radial-gradient(${w * 0.5}px ${h * 0.75}px at 50% 46%, rgba(157, 107, 255, 0.28), transparent 70%),
      radial-gradient(${w * 0.35}px ${h * 0.6}px at 12% 100%, rgba(255, 79, 216, 0.16), transparent 70%),
      radial-gradient(${w * 0.35}px ${h * 0.6}px at 88% 0%, rgba(63, 242, 255, 0.13), transparent 70%),
      linear-gradient(180deg, #1a0f33 0%, #0b0616 62%, #07040f 100%);
    font-family: "Atkinson", sans-serif;
  }
  /* Glass edge of the tank: a lit rim along the top and a faint frame. */
  .frame { position: absolute; inset: 14px; border-radius: 26px; border: 1.5px solid rgba(200, 175, 255, 0.16);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.10), inset 0 0 60px rgba(157, 107, 255, 0.10); }
  .tubes { position: absolute; inset: 0; opacity: 0.55; filter: blur(0.3px); }
  .tube { position: absolute; height: 16px; border-radius: 9px; border: 1.5px solid rgba(225, 212, 255, 0.22); background: rgba(150, 120, 230, 0.05); }
  .tube.on { border-color: color-mix(in srgb, var(--c) 70%, white); background: color-mix(in srgb, var(--c) 55%, transparent);
    box-shadow: 0 0 10px var(--c), 0 0 26px color-mix(in srgb, var(--c) 45%, transparent); }
  .shade { position: absolute; inset: 0; background: radial-gradient(${w * 0.36}px ${h * 0.42}px at 50% ${wide ? 50 : 40}%, rgba(11, 6, 22, 0.92), rgba(11, 6, 22, 0.35) 75%, transparent); }
  .stage { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: ${wide ? 36 : 0}px; }
  .side { display: flex; align-items: flex-end; gap: 4px; }
  .centre { display: flex; flex-direction: column; align-items: center; }
  .row { display: flex; gap: 26px; margin-top: 18px; }
  .gecko { filter: drop-shadow(0 0 14px color-mix(in srgb, var(--c) 55%, transparent)) drop-shadow(0 0 40px color-mix(in srgb, var(--c) 30%, transparent)); }
  .wordmark { font-family: "Tilt Neon"; letter-spacing: 0.01em; white-space: nowrap; line-height: 1.1; }
  .wm-ultra { color: #ffd4f6; text-shadow: 0 0 0.04em #fff, 0 0 0.12em var(--pink), 0 0 0.3em var(--pink), 0 0 0.7em rgba(255, 79, 216, 0.55), 0 0 1.4em rgba(255, 79, 216, 0.3); }
  .wm-gecko { color: #d2fdff; text-shadow: 0 0 0.04em #fff, 0 0 0.12em var(--cyan), 0 0 0.3em var(--cyan), 0 0 0.7em rgba(63, 242, 255, 0.55), 0 0 1.4em rgba(63, 242, 255, 0.3); }
  .tag { margin: ${wide ? 10 : 6}px 0 0; font-size: ${wide ? 25 : 28}px; font-weight: 600; white-space: nowrap; letter-spacing: 0.02em; color: #cbbfe9; text-align: center; line-height: 1.35; }
  </style></head><body>
  <div class="tubes">${rows}</div><div class="shade"></div><div class="frame"></div>
  <div class="stage">${body}</div>
  </body></html>`;
}

async function main(): Promise<void> {
  const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
  const tmp = mkdtempSync(path.join(tmpdir(), "ug-hero-"));
  try {
    for (const [name, w, h, layout] of [["hero", 1600, 500, "wide"], ["social-preview", 1280, 640, "card"]] as const) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
      const p = await ctx.newPage();
      await p.setContent(page(w, h, layout));
      await p.evaluate("document.fonts.ready");
      await p.waitForTimeout(300);
      const file = path.join(tmp, `${name}.png`);
      await p.screenshot({ path: file });
      await ctx.close();
      execFileSync("python3", [path.join(ROOT, "scripts/optimize-png.py"), path.join(ROOT, "docs"), file], { stdio: "inherit" });
    }
  } finally {
    await browser.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

void main();
