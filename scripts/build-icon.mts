/**
 * Builds the app icon, window icon and favicons from the vector sources in assets/icon/.
 *
 *   node scripts/build-icon.mts [name]      (default: ug, the only icon in assets/icon/;
 *                                            another folder there would be another candidate)
 *
 * Each icon in assets/icon/<name>/ is drawn four times, because one drawing cannot be
 * both legible at 16 px and attractive at 512 px (glow turns to mud when small):
 *   16.svg, 24.svg, 32.svg   hand-hinted small sizes: no glow, thick strokes on the pixel grid
 *                            (16.svg is pixel art: one rect per run of pixels)
 *   icon.svg                 the full neon drawing with glow, used from 48 px up
 * They are combined into one favicon.svg that picks the drawing by its rendered width (CSS
 * media queries inside the SVG), and every PNG is rendered from that same file, so the PNGs,
 * the .ico files and the SVG favicon always agree.
 *
 * Output (checked in, rerun when the sources change or to switch candidate):
 *   shell/assets/icon.png, icon.ico, icon-<size>.png    Electron window/app icon
 *   web/app/src/assets/icons/favicon.svg, favicon.ico   game UI favicon
 *   web/mic/src/assets/icons/favicon.svg, favicon.ico,  phone/host pages: favicon,
 *     icon-192.png, apple-touch-icon.png                Android home screen, iOS home screen
 *
 * Renders with the Playwright Chromium (like shell/e2e/hero.mts); set CHROMIUM=/path/to/chrome
 * to use another one.
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(ROOT, "shell", "package.json"));
const { chromium } = require("playwright-core") as typeof import("playwright-core");

const name = process.argv[2] ?? "ug";
const SRC = path.join(ROOT, "assets", "icon", name);
if (!existsSync(SRC)) throw new Error(`no icon sources in ${SRC}`);

// Drawing per rendered width: [file, used up to and including this width].
const TIERS: [string, number][] = [
  ["16", 20],
  ["24", 28],
  ["32", 40],
  ["icon", Infinity],
];

/** One SVG holding every tier; a media query on the SVG's own viewport shows exactly one. */
function combine(): string {
  const parts: string[] = [];
  const css: string[] = [];
  let lo = 0;
  for (const [tier, hi] of TIERS) {
    const src = readFileSync(path.join(SRC, `${tier}.svg`), "utf8");
    const m = /<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/.exec(src);
    if (!m) throw new Error(`${tier}.svg: not an <svg> document`);
    const viewBox = /viewBox="([^"]+)"/.exec(m[1])?.[1];
    const attrs = m[1].replace(/\s*(xmlns|viewBox|width|height)="[^"]*"/g, "");
    // Prefix ids so the tiers' gradients and filters cannot collide.
    const body = m[2]
      .replace(/\bid="([^"]+)"/g, `id="t${tier}-$1"`)
      .replace(/url\(#([^)]+)\)/g, `url(#t${tier}-$1)`)
      .replace(/href="#([^"]+)"/g, `href="#t${tier}-$1"`)
      .trim();
    parts.push(`<svg class="t${tier}" viewBox="${viewBox}" width="512" height="512"${attrs}>\n${body}\n</svg>`);
    // The big drawing shows by default (a renderer without media queries still gets an icon).
    if (hi < Infinity) {
      const range = [lo > 0 ? `(min-width: ${lo + 0.5}px)` : "", `(max-width: ${hi + 0.5}px)`].filter(Boolean).join(" and ");
      css.push(`.t${tier} { display: none }`, `@media ${range} { .ticon { display: none } .t${tier} { display: inline } }`);
    }
    lo = hi;
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">`,
    `<!-- Built by scripts/build-icon.mts from assets/icon/${name}/ - do not edit. -->`,
    `<style>\n${css.join("\n")}\n</style>`,
    ...parts,
    `</svg>`,
    "",
  ].join("\n");
}

/** .ico with PNG-compressed entries (Windows Vista+ and every browser). */
function ico(pngs: Buffer[]): Buffer {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach((png, i) => {
    const w = png.readUInt32BE(16);
    const h = png.readUInt32BE(20);
    const e = 6 + 16 * i;
    head.writeUInt8(w >= 256 ? 0 : w, e);
    head.writeUInt8(h >= 256 ? 0 : h, e + 1);
    head.writeUInt16LE(1, e + 4); // colour planes
    head.writeUInt16LE(32, e + 6); // bits per pixel
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...pngs]);
}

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

const svg = combine();
const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
const page = await browser.newPage({ deviceScaleFactor: 1 });
/** Renders favicon.svg at `size` px; `square` fills the transparent rounded corners (iOS masks its own). */
async function render(size: number, square = false): Promise<Buffer> {
  await page.setViewportSize({ width: size, height: size });
  const bg = square ? "#0e061a" : "transparent";
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  await page.setContent(`<body style="margin:0;background:${bg}"><img id="i" width="${size}" height="${size}" style="display:block" src="${src}"></body>`);
  await page.waitForFunction(() => (document.getElementById("i") as HTMLImageElement).complete);
  return page.screenshot({ omitBackground: !square, clip: { x: 0, y: 0, width: size, height: size } });
}

const png = new Map<number, Buffer>();
for (const s of [16, 24, 32, 48, 64, 128, 192, 256, 512]) png.set(s, await render(s));
const touch = await render(180, true);
await browser.close();

const write = (rel: string, data: string | Buffer) => {
  const file = path.join(ROOT, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
  console.log("wrote", rel);
};
const sizes = (...s: number[]) => s.map((n) => png.get(n)!);

for (const s of [16, 24, 32, 48, 64, 128, 256, 512]) write(`shell/assets/icon-${s}.png`, png.get(s)!);
write("shell/assets/icon.png", png.get(512)!);
write("shell/assets/icon.ico", ico(sizes(16, 24, 32, 48, 64, 128, 256)));
for (const dir of ["web/app/src/assets/icons", "web/mic/src/assets/icons"]) {
  write(`${dir}/favicon.svg`, svg);
  write(`${dir}/favicon.ico`, ico(sizes(16, 32, 48)));
}
write("web/mic/src/assets/icons/icon-192.png", png.get(192)!);
write("web/mic/src/assets/icons/apple-touch-icon.png", touch);
