/**
 * What the players' geckos (`@ultragecko/pitch/gecko/`) need on the game's screens. A player's
 * gecko and with it their colour is their own, so two players can look the same: names and a
 * shape per place keep them apart, also for people who do not see the colours.
 */
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";

const SHAPES = ["circle", "diamond", "triangle", "square", "hexagon", "plus", "down", "heart", "ring"] as const;
export type Shape = (typeof SHAPES)[number];

/** The shape of a 0-based place. */
export function shapeOf(slot: number): Shape {
  return SHAPES[((slot % SHAPES.length) + SHAPES.length) % SHAPES.length];
}

/** Sleeps in a free place, in the quiet violet of the menus. */
export const NOBODY: GeckoAvatar = { color: "violet", pattern: "dots", patternColor: "#c79bff", crest: false };

/** SVG markup of a player's shape (DOM screens), filled with currentColor. */
export function shapeSvg(shape: Shape): string {
  const path = {
    circle: '<circle cx="8" cy="8" r="6.2"/>',
    diamond: '<path d="M8 1.2 14.8 8 8 14.8 1.2 8Z"/>',
    triangle: '<path d="M8 1.6 15 14.2H1Z"/>',
    square: '<rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1"/>',
    hexagon: '<path d="M8 1 14.1 4.5V11.5L8 15 1.9 11.5V4.5Z"/>',
    plus: '<path d="M5.7 1.6h4.6v4.1h4.1v4.6h-4.1v4.1H5.7v-4.1H1.6V5.7h4.1Z"/>',
    down: '<path d="M8 14.4 15 1.8H1Z"/>',
    heart: '<path d="M8 14.4C3 10.6 1.2 8.2 1.2 5.5 1.2 3.3 2.8 1.8 4.7 1.8 6.1 1.8 7.3 2.6 8 3.9 8.7 2.6 9.9 1.8 11.3 1.8c1.9 0 3.5 1.5 3.5 3.7 0 2.7-1.8 5.1-6.8 8.9Z"/>',
    ring: '<path fill-rule="evenodd" d="M8 1.2a6.8 6.8 0 1 0 0 13.6A6.8 6.8 0 1 0 8 1.2Zm0 3.9a2.9 2.9 0 1 1 0 5.8 2.9 2.9 0 1 1 0-5.8Z"/>',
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
    case "hexagon":
      for (let i = 0; i < 6; i++) ctx.lineTo(x + r * Math.sin((i * Math.PI) / 3), y - r * Math.cos((i * Math.PI) / 3));
      ctx.closePath();
      break;
    case "plus": {
      const [a, b] = [r * 0.33, r * 0.95];
      for (const [px, py] of [[-a, -b], [a, -b], [a, -a], [b, -a], [b, a], [a, a], [a, b], [-a, b], [-a, a], [-b, a], [-b, -a], [-a, -a]]) ctx.lineTo(x + px, y + py);
      ctx.closePath();
      break;
    }
    case "down":
      ctx.moveTo(x, y + r);
      ctx.lineTo(x - r, y - r * 0.8);
      ctx.lineTo(x + r, y - r * 0.8);
      ctx.closePath();
      break;
    case "heart":
      ctx.moveTo(x, y + r * 0.9);
      ctx.bezierCurveTo(x - r * 1.5, y - r * 0.15, x - r * 0.75, y - r * 1.25, x, y - r * 0.4);
      ctx.bezierCurveTo(x + r * 0.75, y - r * 1.25, x + r * 1.5, y - r * 0.15, x, y + r * 0.9);
      ctx.closePath();
      break;
    case "ring":
      ctx.arc(x, y, r * 0.95, 0, Math.PI * 2);
      // The other way round, so the middle stays empty.
      ctx.moveTo(x + r * 0.42, y);
      ctx.arc(x, y, r * 0.42, 0, Math.PI * 2, true);
      break;
  }
}
