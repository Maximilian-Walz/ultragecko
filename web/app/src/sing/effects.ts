/**
 * Particle effects of the sing screen (setting "Effects": off / subtle / full): fireflies
 * that carry a golden note's points to the score, a spark burst for the best line rating,
 * and a light ring. Everything is drawn from pre-rendered glow sprites (theme/glow.ts),
 * bounded in number, and clipped to the lanes: nothing ever covers the lyrics.
 */
import { dot } from "../theme/glow";

interface Firefly {
  kind: "firefly";
  born: number;
  dur: number;
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  r: number;
  color: string;
  wobble: number;
  onArrive?: () => void;
  arrived: boolean;
}

interface Spark {
  kind: "spark";
  born: number;
  dur: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  color: string;
}

interface Ring {
  kind: "ring";
  born: number;
  dur: number;
  x: number;
  y: number;
  r0: number;
  r1: number;
  color: string;
}

type Particle = Firefly | Spark | Ring;

const MAX = 240;
/** One sprite size per colour (scaled when drawn): a random radius would render a new blur. */
const SPRITE_R = 12;
const easeInOut = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);

export class Effects {
  private items: Particle[] = [];
  /** Device-pixel scale for sprites. */
  scale = 1;

  /** Renders the sprites for these colours ahead of time. */
  prewarm(colors: string[]): void {
    for (const c of colors) dot(c, SPRITE_R, this.scale);
  }

  get active(): boolean {
    return this.items.length > 0;
  }

  clear(): void {
    this.items = [];
  }

  /** Fireflies drifting from (x0, y0) to (x1, y1), staggered; `onArrive` once the first lands. */
  fireflies(now: number, n: number, x0: number, y0: number, w: number, x1: number, y1: number, u: number, color: string, onArrive?: () => void): void {
    for (let i = 0; i < n && this.items.length < MAX; i++) {
      const sx = x0 + (w * (i + 0.5)) / n;
      this.items.push({
        kind: "firefly",
        born: now + i * 70,
        dur: 850 + Math.random() * 250,
        x0: sx,
        y0: y0,
        cx: (sx + x1) / 2 + (Math.random() - 0.5) * 60 * u,
        cy: Math.min(y0, y1) - (40 + Math.random() * 50) * u,
        x1,
        y1,
        r: (8 + Math.random() * 3) * u,
        color,
        wobble: Math.random() * Math.PI * 2,
        onArrive: i === 0 ? onArrive : undefined,
        arrived: false,
      });
    }
  }

  /** Sparks flying out from (x, y). */
  burst(now: number, x: number, y: number, n: number, u: number, colors: string[]): void {
    for (let i = 0; i < n && this.items.length < MAX; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.4;
      const v = (160 + Math.random() * 260) * u;
      this.items.push({
        kind: "spark",
        born: now,
        dur: 550 + Math.random() * 350,
        x,
        y,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v * 0.7,
        r: (5 + Math.random() * 4) * u,
        color: colors[i % colors.length],
      });
    }
  }

  ring(now: number, x: number, y: number, r0: number, r1: number, color: string): void {
    if (this.items.length < MAX) this.items.push({ kind: "ring", born: now, dur: 600, x, y, r0, r1, color });
  }

  /** Draws and ages everything (call inside a clip that excludes the lyrics). */
  draw(ctx: CanvasRenderingContext2D, now: number): void {
    if (!this.items.length) return;
    const keep: Particle[] = [];
    for (const p of this.items) {
      const age = now - p.born;
      if (age < 0) {
        keep.push(p);
        continue;
      }
      const k = age / p.dur;
      if (k >= 1) {
        if (p.kind === "firefly" && !p.arrived) p.onArrive?.();
        continue;
      }
      keep.push(p);
      switch (p.kind) {
        case "firefly": {
          const e = easeInOut(k);
          const a = 1 - e;
          const x = a * a * p.x0 + 2 * a * e * p.cx + e * e * p.x1 + Math.sin(p.wobble + age / 90) * 3 * (1 - e);
          const y = a * a * p.y0 + 2 * a * e * p.cy + e * e * p.y1;
          const r = p.r * (1 - 0.45 * e) * (0.85 + 0.15 * Math.sin(p.wobble + age / 60));
          ctx.globalAlpha = Math.min(1, k * 6) * (k > 0.85 ? (1 - k) / 0.15 : 1);
          ctx.drawImage(dot(p.color, SPRITE_R, this.scale), x - r, y - r, 2 * r, 2 * r);
          if (k > 0.85 && !p.arrived) {
            p.arrived = true;
            p.onArrive?.();
          }
          break;
        }
        case "spark": {
          const t = age / 1000;
          const drag = 1 - k * 0.6;
          const x = p.x + p.vx * t * drag;
          const y = p.y + p.vy * t * drag + 120 * t * t * (p.r / 6);
          const r = p.r * (1 - k * 0.7);
          ctx.globalAlpha = 1 - k * k;
          ctx.drawImage(dot(p.color, SPRITE_R, this.scale), x - r, y - r, 2 * r, 2 * r);
          break;
        }
        case "ring": {
          const r = p.r0 + (p.r1 - p.r0) * (1 - (1 - k) ** 3);
          ctx.globalAlpha = (1 - k) * 0.8;
          ctx.strokeStyle = p.color;
          ctx.lineWidth = Math.max(1, (p.r1 - p.r0) * 0.06 * (1 - k));
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
      }
    }
    ctx.globalAlpha = 1;
    this.items = keep;
  }
}
