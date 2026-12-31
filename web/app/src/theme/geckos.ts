/**
 * What the players' geckos (`@ultragecko/pitch/gecko/`) need on the game's screens. A player's
 * gecko and with it their colour is their own, so two players can look the same: names and a
 * shape per place keep them apart, also for people who do not see the colours.
 */
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";

export type Shape = "circle" | "diamond" | "triangle" | "square";
const SHAPES: readonly Shape[] = ["circle", "diamond", "triangle", "square"];

/** The shape of a 0-based place. */
export function shapeOf(slot: number): Shape {
  return SHAPES[((slot % 4) + 4) % 4];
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
