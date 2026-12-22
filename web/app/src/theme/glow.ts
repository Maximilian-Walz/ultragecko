/**
 * Pre-rendered glow sprites for canvas drawing. Blur (shadowBlur, filter) is expensive, so
 * it never runs per frame: each glow is drawn once into an offscreen canvas and then only
 * copied (drawImage) while singing.
 *
 *  - capsule(): a glowing horizontal tube of a given height and colour, drawn at any width
 *    by slicing (left cap, stretched middle column, right cap).
 *  - dot(): a soft radial light (sparks, fireflies, the sung-pitch head).
 *  - neonText(): a line of text as a lit neon sign (rating popups, count-in digits).
 *  - imageGlow(): a blurred, colour-tinted halo of an image (the lane gecko's voice glow).
 */

export type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function canvas(w: number, h: number): Canvas {
  const W = Math.max(1, Math.ceil(w));
  const H = Math.max(1, Math.ceil(h));
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(W, H);
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  return c;
}

const ctx2d = (c: Canvas) => c.getContext("2d") as Ctx2D;

export interface CapsuleSprite {
  img: Canvas;
  /** Device-pixel scale the sprite was made at. */
  scale: number;
  /** Glow margin around the tube (CSS px). */
  pad: number;
  /** Tube height (CSS px). */
  h: number;
}

/** Bounded cache: sizes change on resize, so old entries are dropped. */
class Cache<T> {
  private map = new Map<string, T>();
  constructor(private readonly max: number) {}
  get(key: string, make: () => T): T {
    let v = this.map.get(key);
    if (v === undefined) {
      v = make();
      this.map.set(key, v);
      if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    }
    return v;
  }
  clear(): void {
    this.map.clear();
  }
}

const capsules = new Cache<CapsuleSprite>(64);
const dots = new Cache<Canvas>(48);
const texts = new Cache<{ img: Canvas; w: number; h: number; scale: number }>(96);
const halos = new WeakMap<HTMLImageElement, Map<string, Canvas>>();

export function clearGlowCache(): void {
  capsules.clear();
  dots.clear();
  texts.clear();
}

/**
 * A lit tube `h` CSS px high: body in `color`, halo in `halo`, a bright core line.
 * `glow`: halo size relative to h.
 *
 * The sprite is long enough that its middle column is a pure "straight tube" column: the
 * caps (3-slice, see drawCapsule) end `capIn` inside the tube, far enough from the round
 * ends that the halo there no longer feels them, so cap and stretched middle meet without
 * a step in brightness.
 */
export function capsule(color: string, h: number, scale: number, glow = 0.9, core = "rgba(255,255,255,0.85)", halo = color): CapsuleSprite {
  const key = `${color}|${h.toFixed(2)}|${scale}|${glow}|${core}|${halo}`;
  return capsules.get(key, () => {
    const pad = Math.ceil(h * glow + 2);
    const w = 2 * capInset(h, pad) + 4;
    const c = canvas((w + 2 * pad) * scale, (h + 2 * pad) * scale);
    const g = ctx2d(c);
    g.scale(scale, scale);
    const body = (alpha: number, blur: number) => {
      g.save();
      g.globalAlpha = alpha;
      g.shadowColor = halo;
      g.shadowBlur = blur * scale;
      g.fillStyle = color;
      g.beginPath();
      g.roundRect(pad, pad, w, h, h / 2);
      g.fill();
      g.restore();
    };
    body(0.9, h * glow);
    body(1, h * 0.35);
    // Bright core along the middle: the lit gas.
    g.fillStyle = core;
    const ch = Math.max(1, h * 0.28);
    g.beginPath();
    g.roundRect(pad + h * 0.3, pad + (h - ch) / 2, w - h * 0.6, ch, ch / 2);
    g.fill();
    return { img: c, scale, pad, h };
  });
}

/** How far a capsule's end slice reaches into the tube (CSS px). */
function capInset(h: number, pad: number): number {
  return h / 2 + 1.5 * pad;
}

/**
 * Draws a capsule sprite as a tube from x to x + w at top y (CSS px). Every slice edge is
 * snapped to device pixels (the sprite is made at the canvas's device scale), the caps are
 * copied 1:1 and the slices abut exactly, so no seam shows between caps and body at any
 * window size or device scale. Shorter than both caps: a left and a right half.
 */
export function drawCapsule(ctx: CanvasRenderingContext2D, s: CapsuleSprite, x: number, y: number, w: number): void {
  const { pad, h, scale: k } = s;
  const img = s.img;
  const Ws = img.width;
  const Hs = img.height;
  const X0 = Math.round((x - pad) * k);
  const X1 = Math.max(X0 + 2, Math.round((x + w + pad) * k));
  const Y0 = Math.round((y - pad) * k);
  const yc = Y0 / k;
  const hc = Hs / k;
  const Wd = X1 - X0;
  const cap = Math.min(Math.floor(Ws / 2), Math.round((pad + capInset(h, pad)) * k));
  if (Wd >= 2 * cap) {
    ctx.drawImage(img, 0, 0, cap, Hs, X0 / k, yc, cap / k, hc);
    if (Wd > 2 * cap) ctx.drawImage(img, Math.floor(Ws / 2), 0, 1, Hs, (X0 + cap) / k, yc, (Wd - 2 * cap) / k, hc);
    ctx.drawImage(img, Ws - cap, 0, cap, Hs, (X1 - cap) / k, yc, cap / k, hc);
    return;
  }
  if (w >= h) {
    // Two halves copied 1:1 from the sprite's two ends; they meet in the tube's middle,
    // where both halves show the same straight-tube column.
    const l = Math.floor(Wd / 2);
    const r = Wd - l;
    ctx.drawImage(img, 0, 0, l, Hs, X0 / k, yc, l / k, hc);
    ctx.drawImage(img, Ws - r, 0, r, Hs, (X0 + l) / k, yc, r / k, hc);
    return;
  }
  // Shorter than its own height: squeeze the two round ends together.
  const capW = Math.round((pad + h / 2) * k);
  const l = Math.floor(Wd / 2);
  ctx.drawImage(img, 0, 0, capW, Hs, X0 / k, yc, l / k, hc);
  ctx.drawImage(img, Ws - capW, 0, capW, Hs, (X0 + l) / k, yc, (Wd - l) / k, hc);
}

/** A soft radial light of radius r (CSS px); draw centred. */
export function dot(color: string, r: number, scale: number, core = true): Canvas {
  const key = `${color}|${r.toFixed(1)}|${scale}|${core}`;
  return dots.get(key, () => {
    const R = r * scale;
    const c = canvas(2 * R, 2 * R);
    const g = ctx2d(c);
    const grad = g.createRadialGradient(R, R, 0, R, R, R);
    if (core) {
      grad.addColorStop(0, "rgba(255,255,255,1)");
      grad.addColorStop(0.12, "rgba(255,255,255,0.95)");
      grad.addColorStop(0.22, color);
    } else grad.addColorStop(0, color);
    grad.addColorStop(0.5, withAlpha(color, 0.35));
    grad.addColorStop(1, withAlpha(color, 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, 2 * R, 2 * R);
    return c;
  });
}

/**
 * Text as a lit neon sign: coloured halo, coloured tube, whitish core. Returns the sprite
 * and its CSS size; the text's left edge is at `pad` and its baseline at `h - pad`.
 */
export function neonText(text: string, font: string, size: number, color: string, scale: number): { img: Canvas; w: number; h: number; scale: number; pad: number } {
  const pad = Math.ceil(size * 0.5);
  const key = `${text}|${font}|${size.toFixed(1)}|${color}|${scale}`;
  const s = texts.get(key, () => {
    const probe = ctx2d(canvas(4, 4));
    probe.font = `${size}px ${font}`;
    const tw = probe.measureText(text).width;
    const w = tw + 2 * pad;
    const h = size * 1.25 + 2 * pad;
    const c = canvas(w * scale, h * scale);
    const g = ctx2d(c);
    g.scale(scale, scale);
    g.font = `${size}px ${font}`;
    g.textBaseline = "alphabetic";
    const by = h - pad - size * 0.25;
    g.shadowColor = color;
    g.fillStyle = color;
    g.shadowBlur = size * 0.45 * scale;
    g.fillText(text, pad, by);
    g.shadowBlur = size * 0.18 * scale;
    g.fillText(text, pad, by);
    g.shadowBlur = 0;
    // Dark outline under the core keeps it readable over bright video.
    g.globalCompositeOperation = "source-over";
    g.lineJoin = "round";
    g.strokeStyle = "rgba(10,4,22,0.55)";
    g.lineWidth = Math.max(1, size * 0.06);
    g.strokeText(text, pad, by);
    g.fillStyle = color;
    g.fillText(text, pad, by);
    g.fillStyle = "rgba(255,255,255,0.55)";
    g.fillText(text, pad, by);
    return { img: c, w, h, scale };
  });
  return { ...s, pad };
}

/** A blurred halo of an image's shape in `color` (for drawing behind it with "lighter"). */
export function imageGlow(img: HTMLImageElement, color: string, w: number, h: number, scale: number): Canvas | null {
  if (!img.complete || !img.naturalWidth) return null;
  let byKey = halos.get(img);
  if (!byKey) halos.set(img, (byKey = new Map()));
  const key = `${color}|${Math.round(w)}|${Math.round(h)}|${scale}`;
  let c = byKey.get(key);
  if (!c) {
    const pad = Math.ceil(Math.max(w, h) * 0.18);
    c = canvas((w + 2 * pad) * scale, (h + 2 * pad) * scale);
    const g = ctx2d(c);
    g.scale(scale, scale);
    g.filter = `blur(${(pad * 0.45).toFixed(1)}px)`;
    g.drawImage(img, pad, pad, w, h);
    g.filter = "none";
    g.globalCompositeOperation = "source-in";
    g.fillStyle = color;
    g.fillRect(0, 0, w + 2 * pad, h + 2 * pad);
    if (byKey.size > 8) byKey.clear();
    byKey.set(key, c);
  }
  return c;
}

/** `#rrggbb` (or `rgb(…)`) with an alpha. */
export function withAlpha(color: string, a: number): string {
  if (color.startsWith("#") && color.length === 7) {
    const n = parseInt(color.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(color);
  if (m) {
    const [r, g, b] = m[1].split(",").map((s) => s.trim());
    return `rgba(${r},${g},${b},${a})`;
  }
  return color;
}
