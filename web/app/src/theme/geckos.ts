/**
 * The four player geckos (art supplied by the user, made transparent by
 * scripts/build-geckos.py) and everything derived from them: player colours, names and a
 * shape per player, so players stay distinguishable without colour (deuteranopia,
 * protanopia: yellow, green and orange differ in brightness and by shape).
 */
import asleepCrested from "../assets/geckos/asleep-crested.webp";
import asleepDay from "../assets/geckos/asleep-day.webp";
import asleepLeopard from "../assets/geckos/asleep-leopard.webp";
import asleepTokay from "../assets/geckos/asleep-tokay.webp";
import disappointedCrested from "../assets/geckos/disappointed-crested.webp";
import disappointedDay from "../assets/geckos/disappointed-day.webp";
import disappointedLeopard from "../assets/geckos/disappointed-leopard.webp";
import disappointedTokay from "../assets/geckos/disappointed-tokay.webp";
import idleCrested from "../assets/geckos/idle-crested.webp";
import idleDay from "../assets/geckos/idle-day.webp";
import idleLeopard from "../assets/geckos/idle-leopard.webp";
import idleTokay from "../assets/geckos/idle-tokay.webp";
import listeningCrested from "../assets/geckos/listening-crested.webp";
import listeningDay from "../assets/geckos/listening-day.webp";
import listeningLeopard from "../assets/geckos/listening-leopard.webp";
import listeningTokay from "../assets/geckos/listening-tokay.webp";
import singingCrested from "../assets/geckos/singing-crested.webp";
import singingDay from "../assets/geckos/singing-day.webp";
import singingLeopard from "../assets/geckos/singing-leopard.webp";
import singingTokay from "../assets/geckos/singing-tokay.webp";
import streakCrested from "../assets/geckos/streak-crested.webp";
import streakDay from "../assets/geckos/streak-day.webp";
import streakLeopard from "../assets/geckos/streak-leopard.webp";
import streakTokay from "../assets/geckos/streak-tokay.webp";
import triumphCrested from "../assets/geckos/triumph-crested.webp";
import triumphDay from "../assets/geckos/triumph-day.webp";
import triumphLeopard from "../assets/geckos/triumph-leopard.webp";
import triumphTokay from "../assets/geckos/triumph-tokay.webp";

/**
 * idle: top-down (menus); asleep: curled up (no mic / silent); triumph: results (winner,
 * top titles); disappointed: sheepish, hand behind the head (results: last place);
 * listening / singing / streak: upright, mouth closed / open / head thrown back with eyes
 * shut (sing screen lanes; same size and placement, so they swap without the figure moving).
 */
export type Pose = "idle" | "asleep" | "triumph" | "disappointed" | "listening" | "singing" | "streak";
export type Shape = "circle" | "diamond" | "triangle" | "square";

export interface PlayerLook {
  gecko: "tokay" | "leopard" | "day" | "crested";
  /** Plain name for texts ("the blue gecko"). */
  name: string;
  /** Lane/accent colour, taken from the gecko. */
  color: string;
  shape: Shape;
  art: Record<Pose, string>;
}

export const PLAYER_LOOKS: PlayerLook[] = [
  { gecko: "tokay", name: "blue gecko", color: "#4a86ff", shape: "circle", art: { idle: idleTokay, asleep: asleepTokay, triumph: triumphTokay, disappointed: disappointedTokay, listening: listeningTokay, singing: singingTokay, streak: streakTokay } },
  { gecko: "leopard", name: "yellow gecko", color: "#ffe04a", shape: "diamond", art: { idle: idleLeopard, asleep: asleepLeopard, triumph: triumphLeopard, disappointed: disappointedLeopard, listening: listeningLeopard, singing: singingLeopard, streak: streakLeopard } },
  { gecko: "day", name: "green gecko", color: "#22d68a", shape: "triangle", art: { idle: idleDay, asleep: asleepDay, triumph: triumphDay, disappointed: disappointedDay, listening: listeningDay, singing: singingDay, streak: streakDay } },
  { gecko: "crested", name: "orange gecko", color: "#ff6b2b", shape: "square", art: { idle: idleCrested, asleep: asleepCrested, triumph: triumphCrested, disappointed: disappointedCrested, listening: listeningCrested, singing: singingCrested, streak: streakCrested } },
];

export function playerLook(slot: number): PlayerLook {
  return PLAYER_LOOKS[((slot % 4) + 4) % 4];
}

const images = new Map<string, HTMLImageElement>();

/** A decoded image for canvas drawing (loads on first use; `complete` once ready). */
export function geckoImage(url: string): HTMLImageElement {
  let img = images.get(url);
  if (!img) {
    img = new Image();
    img.decoding = "async";
    img.src = url;
    images.set(url, img);
  }
  return img;
}

/** Starts loading every sprite (local files, ~2.5 MB in all). */
export function preloadGeckos(): void {
  for (const l of PLAYER_LOOKS) for (const url of Object.values(l.art)) geckoImage(url);
}

/**
 * The first screen (song select) shows no gecko, so start-up leaves the sprites to the
 * covers and loads them all once the first grid is up and the page is idle (the mic setup
 * shows them as plain images). The sing screen does not rely on this: it waits for its own
 * sprites with loadGeckos().
 */
export function preloadGeckosLater(): void {
  const idle = () => (typeof requestIdleCallback === "function" ? requestIdleCallback(preloadGeckos, { timeout: 2000 }) : window.setTimeout(preloadGeckos, 0));
  const started = performance.now();
  const wait = () => {
    if (performance.getEntriesByName("ug:grid").length || performance.now() - started > 3000) idle();
    else window.setTimeout(wait, 100);
  };
  wait();
}

/** Loads and decodes these players' sprites in these poses (resolves also if one fails). */
export async function loadGeckos(slots: Iterable<number>, poses: readonly Pose[]): Promise<void> {
  const imgs = new Set<HTMLImageElement>();
  for (const slot of slots) for (const pose of poses) imgs.add(geckoImage(playerLook(slot).art[pose]));
  await Promise.all([...imgs].map((img) => img.decode().catch(() => {})));
}

/** SVG markup of a player's shape (DOM screens), filled with currentColor. */
export function shapeSvg(shape: Shape): string {
  const path = {
    circle: '<circle cx="8" cy="8" r="6.2"/>',
    diamond: '<path d="M8 1.2 14.8 8 8 14.8 1.2 8Z"/>',
    triangle: '<path d="M8 1.6 15 14.2H1Z"/>',
    square: '<rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1"/>',
  }[shape];
  return `<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">${path}</svg>`;
}

/** Traces a player's shape on a canvas path (centre x, y; radius r). */
export function shapePath(ctx: CanvasRenderingContext2D, shape: Shape, x: number, y: number, r: number): void {
  ctx.beginPath();
  switch (shape) {
    case "circle":
      ctx.arc(x, y, r * 0.85, 0, Math.PI * 2);
      break;
    case "diamond":
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();
      break;
    case "triangle":
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y + r * 0.8);
      ctx.lineTo(x - r, y + r * 0.8);
      ctx.closePath();
      break;
    case "square":
      ctx.rect(x - r * 0.78, y - r * 0.78, r * 1.56, r * 1.56);
      break;
  }
}
