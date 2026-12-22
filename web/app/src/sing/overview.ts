/**
 * Song overview along the bottom edge of the sing screen: the song's sung lines as blocks
 * on a timeline (pauses are the gaps between them), a playhead, elapsed and remaining time.
 *
 *  - One row per voice in use (duets: one per voice, in lane order).
 *  - Inside a row, one thin lane per scored player (lane order). A finished line is drawn
 *    in that player's own colour: how well it was sung is its brightness and fill height
 *    (dim and low: weak; bright and full: great). No separate colour scale, so it reads
 *    without a legend next to the player colours, golden notes and pink lyrics.
 *  - Lines to come, the current line and lines nobody was scored on stay neutral.
 *  - Freestyle stretches (not graded) are hollow: a dashed outline in the neutral colour,
 *    never filled and never in a player's colour (so they cannot read as a missed or weak
 *    line), as the lanes draw freestyle notes as dotted, unfilled tubes. A line's grade
 *    fills only its scored stretches.
 *
 * Neutral colours come from CSS custom properties (`--overview-*` in style.css), read on
 * resize, so restyling the app restyles the overview.
 *
 * Playhead: a thin bright line with a dark edge across all lanes, always on top.
 */
import { withAlpha } from "../theme/glow";
import { formatTime } from "../ui/dom";
import type { Line, SongTimeline } from "./chart";
import type { LineGrade, PlayerState } from "./players";

export interface OverviewTheme {
  track: string;
  block: string;
  blockCurrent: string;
  blockDone: string;
  /** Outline of freestyle stretches (to come; past and current ones are drawn dimmer / brighter). */
  free: string;
  playhead: string;
  text: string;
  shade: string;
  font: string;
}

const FALLBACK: OverviewTheme = {
  track: "rgba(200,180,255,0.16)",
  block: "rgba(200,180,255,0.26)",
  blockCurrent: "rgba(225,212,255,0.5)",
  blockDone: "rgba(160,140,210,0.45)",
  free: "rgba(220,210,255,0.6)",
  playhead: "#ffffff",
  text: "#c4b8e4",
  shade: "rgba(9,4,22,0.86)",
  font: "system-ui, sans-serif",
};

export function readOverviewTheme(): OverviewTheme {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, d: string) => cs.getPropertyValue(name).trim() || d;
  return {
    track: v("--overview-track", FALLBACK.track),
    block: v("--overview-block", FALLBACK.block),
    blockCurrent: v("--overview-block-current", FALLBACK.blockCurrent),
    blockDone: v("--overview-block-done", FALLBACK.blockDone),
    free: v("--overview-free", FALLBACK.free),
    playhead: v("--overview-playhead", FALLBACK.playhead),
    text: v("--overview-text", FALLBACK.text),
    shade: v("--overview-shade", FALLBACK.shade),
    font: v("--font", FALLBACK.font),
  };
}

/** Quality step of a line by its share of beats hit (0..1): 0 <35 %, 1 <65 %, 2 <90 %, 3 ≥90 %. */
export function qualityStep(perfection: number): 0 | 1 | 2 | 3 {
  const p = perfection;
  return p >= 0.9 ? 3 : p >= 0.65 ? 2 : p >= 0.35 ? 1 : 0;
}

/** Quality step of a sung line. */
export function gradeIndex(g: LineGrade): 0 | 1 | 2 | 3 {
  return qualityStep(g.perfection);
}

/** Fill height (share of the lane) per quality step: low → full (also the results strip). */
export const STEP_FILL = [0.3, 0.55, 0.8, 1] as const;
const STEP_ALPHA = [0.32, 0.55, 0.82, 1] as const;

/**
 * A player's inks for sung lines: `base` washes the line's slot, `steps[i]` fills it for
 * quality step i (dim → bright; great lines get a touch of white, the lit core of the
 * player's tube). `color`: the player's colour, #rrggbb. Shared with the results strip.
 */
export function lineInks(color: string): LaneInk {
  return {
    base: withAlpha(color, 0.14),
    steps: [withAlpha(color, STEP_ALPHA[0]), withAlpha(color, STEP_ALPHA[1]), withAlpha(color, STEP_ALPHA[2]), mixWhite(color, 0.35)],
  };
}

interface Row {
  track: number;
  /** Players (indices into `players`) with a lane each; empty: nobody is scored. */
  stripes: number[];
}

/** Per player: the colours of a finished line by quality step (made once per layout). */
export interface LaneInk {
  base: string;
  steps: [string, string, string, string];
}

export class SongOverview {
  theme: OverviewTheme = FALLBACK;
  private rows: Row[] = [];
  private inks: LaneInk[] = [];
  /** Where the last frame drew the bar (CSS px; tests): left, width, top, height, song span. */
  barX = 0;
  barW = 0;
  barY = 0;
  barH = 0;

  constructor(
    private readonly timeline: SongTimeline,
    private readonly players: PlayerState[],
    private readonly startMs: number,
    private endMs: number,
  ) {}

  setEnd(ms: number): void {
    this.endMs = ms;
  }

  /** Recomputes rows (voices in use) and colours; call on resize. */
  layout(): void {
    this.theme = readOverviewTheme();
    const tracks = [...new Set(this.players.map((p) => p.track))].filter((t) => this.timeline.tracks[t]);
    if (tracks.length === 0 && this.timeline.tracks.length) tracks.push(0);
    this.rows = tracks.map((track) => ({
      track,
      // Players with a mic are scored: one lane each.
      stripes: this.players.flatMap((p, i) => (p.track === track && p.micKey ? [i] : [])),
    }));
    this.inks = this.players.map((p) => lineInks(p.color));
  }

  private laneH(u: number, n: number): number {
    return n <= 1 ? 12 * u : n === 2 ? 8 * u : 6 * u;
  }

  private rowH(u: number, row: Row): number {
    const n = Math.max(1, row.stripes.length);
    return n * this.laneH(u, n) + (n - 1) * 2 * u;
  }

  /** Height (CSS px) of the bar itself, without margins. */
  barHeight(u: number): number {
    if (this.rows.length === 0) return 12 * u;
    return this.rows.reduce((s, r) => s + this.rowH(u, r), 0) + (this.rows.length - 1) * 5 * u;
  }

  /** Height of the whole strip (bar plus margins) for the layout. */
  height(u: number): number {
    return this.barHeight(u) + 30 * u;
  }

  /**
   * One scored stretch of a line (the whole line when it has no freestyle) in every lane of
   * the row: neutral, or the player's grade of the line (faint wash, filled from the bottom).
   */
  private drawStretch(
    ctx: CanvasRenderingContext2D,
    line: Line,
    fromMs: number,
    toMs: number,
    ry: number,
    row: Row,
    n: number,
    lh: number,
    radius: number,
    neutral: string,
    xOf: (ms: number) => number,
    u: number,
  ): void {
    const x1 = xOf(fromMs);
    // 1 px of air between neighbouring lines; very short lines stay visible.
    const bwid = Math.max(1.5, xOf(toMs) - x1 - 1);
    const r = Math.min(radius, bwid / 2);
    for (let s = 0; s < n; s++) {
      const pi = row.stripes[s];
      const ly = ry + s * (lh + 2 * u);
      const grade = pi === undefined ? undefined : this.players[pi]?.lineResults.get(line.chartIndex);
      const ink = pi === undefined ? undefined : this.inks[pi];
      if (!grade || !ink) {
        ctx.fillStyle = neutral;
        ctx.beginPath();
        ctx.roundRect(x1, ly, bwid, lh, r);
        ctx.fill();
        continue;
      }
      // The lane's slot in a faint wash of the player's colour, filled from the bottom.
      const step = gradeIndex(grade);
      ctx.fillStyle = ink.base;
      ctx.beginPath();
      ctx.roundRect(x1, ly, bwid, lh, r);
      ctx.fill();
      const fh = Math.max(u, lh * STEP_FILL[step]);
      ctx.fillStyle = ink.steps[step];
      ctx.beginPath();
      ctx.roundRect(x1, ly + lh - fh, bwid, fh, Math.min(r, fh / 2));
      ctx.fill();
    }
  }

  /**
   * Draws into the strip `[x, x + w] × [y, y + h]` (h from `height()`); `marginX` is the
   * horizontal content margin of the screen.
   */
  draw(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, marginX: number, t: number, u: number, _dpr = 1): void {
    const th = this.theme;
    // Dark band continuing the lyrics panel, so the bar reads on bright videos too.
    ctx.fillStyle = th.shade;
    ctx.fillRect(x, y, w, h);

    const span = Math.max(1, this.endMs - this.startMs);
    const fontSize = 17 * u;
    const labelW = 64 * u;
    const bx = x + marginX + labelW;
    const bw = Math.max(10, w - 2 * marginX - 2 * labelW);
    const barH = this.barHeight(u);
    const by = y + (h - barH) / 2;
    const xOf = (ms: number) => bx + (Math.min(span, Math.max(0, ms - this.startMs)) / span) * bw;
    this.barX = bx;
    this.barW = bw;
    this.barY = by;
    this.barH = barH;

    // Timeline: a thin track through the middle, so pauses read as gaps on a line.
    ctx.fillStyle = th.track;
    ctx.fillRect(bx, by + barH / 2 - u, bw, 2 * u);

    let ry = by;
    for (const row of this.rows) {
      const track = this.timeline.tracks[row.track];
      const n = Math.max(1, row.stripes.length);
      const lh = this.laneH(u, n);
      const radius = Math.min(lh / 2, 2 * u);
      for (const line of track?.lines ?? []) {
        if (line.endMs < this.startMs) continue;
        const neutral = t >= line.endMs ? th.blockDone : t >= line.startMs ? th.blockCurrent : th.block;
        if (!line.hasFree) {
          this.drawStretch(ctx, line, line.startMs, line.endMs, ry, row, n, lh, radius, neutral, xOf, u);
          continue;
        }
        for (const st of line.stretches) {
          if (!st.free) this.drawStretch(ctx, line, st.startMs, st.endMs, ry, row, n, lh, radius, neutral, xOf, u);
        }
        // Freestyle: hollow dashed outlines, after the scored stretches (one dash pattern).
        ctx.setLineDash([2.5 * u, 2 * u]);
        ctx.lineWidth = Math.max(1, 1.25 * u);
        for (const st of line.stretches) {
          if (!st.free) continue;
          const x1 = xOf(st.startMs);
          const bwid = Math.max(1.5, xOf(st.endMs) - x1 - 1);
          ctx.strokeStyle = th.free;
          ctx.globalAlpha = t >= st.endMs ? 0.6 : t >= st.startMs ? 1 : 0.8;
          for (let s = 0; s < n; s++) {
            const ly = ry + s * (lh + 2 * u);
            const inset = ctx.lineWidth / 2;
            ctx.beginPath();
            ctx.roundRect(x1 + inset, ly + inset, Math.max(0.5, bwid - 2 * inset), lh - 2 * inset, Math.min(radius, bwid / 2));
            // Hollow: the band's dark inside (hides the timeline track), then the dashes.
            ctx.fillStyle = th.shade;
            ctx.fill();
            ctx.stroke();
          }
        }
        ctx.globalAlpha = 1;
        ctx.setLineDash([]);
      }
      ry += this.rowH(u, row) + 5 * u;
    }

    // Playhead: a thin white line with a dark edge, drawn last so nothing covers it.
    const px = xOf(t);
    const top = by - 5 * u;
    ctx.fillStyle = "rgba(9, 4, 22, 0.9)";
    ctx.beginPath();
    ctx.roundRect(px - 2.75 * u, top - u, 5.5 * u, barH + 12 * u, 2.75 * u);
    ctx.fill();
    ctx.fillStyle = th.playhead;
    ctx.beginPath();
    ctx.roundRect(px - 1.25 * u, top, 2.5 * u, barH + 10 * u, 1.25 * u);
    ctx.fill();

    // Elapsed / remaining.
    ctx.font = `600 ${fontSize}px ${th.font}`;
    ctx.fillStyle = th.text;
    ctx.textBaseline = "middle";
    const my = by + barH / 2;
    ctx.textAlign = "right";
    ctx.fillText(formatTime(t - this.startMs), bx - 14 * u, my);
    ctx.textAlign = "left";
    ctx.fillText(`−${formatTime(this.endMs - t)}`, bx + bw + 14 * u, my);
    ctx.textBaseline = "alphabetic";
  }
}

/** `#rrggbb` blended towards white. */
function mixWhite(color: string, k: number): string {
  const n = parseInt(color.slice(1), 16);
  const ch = (sh: number) => Math.round(((n >> sh) & 255) * (1 - k) + 255 * k);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
