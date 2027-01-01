/**
 * Canvas 2D renderer for everything that moves on the sing screen: song overview (bottom
 * edge, sing/overview.ts), player lanes (gecko marker with the live mic glow, note highway of
 * the current line as glass tubes, time cursor, sung-pitch light), lyrics with the
 * per-syllable wipe, gap countdowns, and the effects (sing/effects.ts). One canvas,
 * redrawn every frame for a song time.
 *
 * Performance: no blur is ever computed per frame. Glows are sprites rendered once
 * (theme/glow.ts) and copied; text glows are cached sprites; particles are bounded and
 * clipped to the lanes, so nothing ever covers the lyric line.
 *
 * Geometry is computed in CSS pixels from a 1080p reference unit `u`, so the layout scales
 * with the window.
 */
import { geckoImage } from "@ultragecko/pitch/gecko/picture.ts";
import { settings } from "../settings";
import { FONT_SIGN, FONT_TEXT, fontGeneration } from "../theme/fonts";
import { shapeOf, shapePath } from "../theme/geckos";
import { capsule, clearGlowCache, dot, drawCapsule, imageGlow, neonText, withAlpha, type Canvas } from "../theme/glow";
import { LINE_WORDS, lineLevel } from "../theme/ranks";
import { isFree, LANE_SEMITONES, LONG_GAP_MS, LineCursor, type Line, type Note, type SongTimeline, type Track } from "./chart";
import { Effects } from "./effects";
import { SongOverview } from "./overview";
import { dotLanePitch, referenceNote, toleranceOf, trueLanePitch, type DotPlace } from "./pitch-dot";
import type { PlayerState, SungSegment } from "./players";
import { LanePose, type GeckoPose } from "./streak";
import { noteAt } from "./sung-display";

const POPUP_MS = 1500;
/** The lane gecko keeps singing this long after the last voiced frame. */
const SING_HOLD_MS = 140;

export const FONT = FONT_TEXT;

const C = {
  cyan: "#3ff2ff",
  pink: "#ff4fd8",
  lilac: "#c4b0ff",
  gold: "#ffc23d",
  goldBody: "#ffeaa6",
  goldHalo: "#ff9a1a",
  rap: "#b98cff",
  text: "#f7f2ff",
  textDim: "#b6a6dc",
  sung: "#ff5ad9",
  /**
   * Passed freestyle syllables (not graded; italic): a calm cool periwinkle instead of the
   * sung pink or gold, about as bright, so they read as passed but never as scored.
   */
  freeSung: "#a9b8ff",
  /** Lane glass: light and see-through, so the video stays visible (4 players too). */
  panel: "rgba(34, 22, 70, 0.3)",
  panelEdge: "rgba(210, 192, 255, 0.1)",
  glassTop: "rgba(255, 255, 255, 0.08)",
  meterTrack: "rgba(210, 195, 255, 0.07)",
  meterEdge: "rgba(220, 205, 255, 0.26)",
  guide: "rgba(200, 180, 255, 0.055)",
  tube: "rgba(228, 218, 255, 0.62)",
  tubeFill: "rgba(235, 225, 255, 0.07)",
  danger: "#ff5c7a",
  outline: "rgba(9, 3, 22, 0.88)",
};

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface LaneGeom {
  player: PlayerState;
  rect: Rect;
  /** Note area inside the lane (right of the player gutter). */
  notes: Rect;
  /** Gecko box in the gutter. */
  gecko: Rect;
  /** Where the score is drawn (fireflies fly there). */
  scoreAt: { x: number; y: number };
  /** Scrim behind the gutter's gecko and text only (the notes stay over plain glass). */
  scrim: CanvasGradient;
  /** Gutter width (gecko, level pips, name and score). */
  gutter: number;
  /** Mic level: a vertical column of pips right of the gecko (centre x, bottom pip's centre y). */
  meter: { x: number; y: number; r: number; step: number };
  /** Pitch dot: core radius and its glow sprite (radius `dotR * DOT_GLOW`), made once per layout. */
  dotR: number;
  dotGlow: Canvas;
}

/** A sung bar's height in a note's tube (share of the tube's). */
const FILL = 0.62;
/** Notes shorter than their tube is thick get a tube this much thinner. */
const SHORT_TUBE = 0.7;
/** A fill that begins within this of its note's start is drawn from the start. */
const ON_TIME_MS = 90;

/**
 * Height of a lane's note tubes: a bit over a semitone, and not so thick that ordinary
 * syllables would be shorter than that in a narrow lane (four players and more).
 */
function tubeHeight(notes: Rect, u: number): number {
  return Math.max(10 * u, Math.min((notes.h / (LANE_SEMITONES + 1)) * 1.2, notes.w * 0.028));
}

/** A note's tube: exactly as long as the note, so the fill and the next note fit it. */
function tubeOf(n: Note, xOf: (ms: number) => number, yOf: (p: number) => number, barH: number): Rect {
  const x = xOf(n.startMs);
  const w = Math.max(3, xOf(n.endMs) - x);
  const h = w < barH ? barH * SHORT_TUBE : barH;
  return { x, y: yOf(n.lanePitch) - h / 2, w, h };
}

/** The pitch dot's glow radius, in core radii. */
const DOT_GLOW = 2.8;

/** What the pitch dot showed in the last drawn frame, per lane (tests read it; no allocation). */
export interface DotState {
  /** 0: not drawn. */
  alpha: number;
  x: number;
  y: number;
  /** Core radius (CSS px). */
  r: number;
  /** Lane coordinate (as `Note.lanePitch`) of the dot, after clamping. */
  lane: number;
  /** -1/1: clamped to the bottom/top edge, 0: inside the lane. */
  edge: number;
  /** Start (ms) of the note it is folded to, NaN for none. */
  refStartMs: number;
  /** The notes area it must stay in. */
  top: number;
  bottom: number;
}

/** Animated per-lane state (not scoring). */
interface LaneFx {
  shownScore: number;
  scorePulse: number;
  glow: number;
  /** Recent positions of the sung pitch's leading edge (glow trail). */
  trail: { x: number; y: number; t: number }[];
  trailLine: Line | null;
  celebrated: WeakSet<Note>;
  /** Popups already given their burst. */
  burstDone: WeakSet<object>;
  /** performance.now() until which the gecko keeps its mouth open (singing pose). */
  singUntil: number;
  /** The gecko's pose (sing/streak.ts: the streak pose and its hold). */
  pose: LanePose;
}

interface LyricPanel {
  track: number;
  color: string | null;
  rect: Rect;
  shade: CanvasGradient;
  /** What the last frame showed (tests): the current line, its left edge and baseline. */
  line: Line | null;
  x0: number;
  y: number;
  layout: LyricLayout | null;
}

interface LyricLayout {
  font: string;
  /** The same face in italic (freestyle syllables). */
  italic: string;
  size: number;
  /** x offset of each note's syllable, relative to the line's left edge. */
  xs: number[];
  ws: number[];
  width: number;
}

export class SingRenderer {
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private u = 1;
  private dpr = 1;
  private lanes: LaneGeom[] = [];
  private fx: LaneFx[] = [];
  private panels: LyricPanel[] = [];
  private readonly overview: SongOverview;
  private overviewRect: Rect = { x: 0, y: 0, w: 0, h: 0 };
  private lanesBottom = 0;
  private marginX = 0;
  private cursors: LineCursor[];
  private layouts = new WeakMap<Line, Map<number, LyricLayout>>();
  /** fontGeneration() the layouts were measured with. */
  private layoutFonts = fontGeneration();
  private readonly effects = new Effects();
  lastDrawMs = 0;
  /** Song time of the last drawn frame (tests). */
  lastT = 0;
  /** The pitch dots are drawn (setting on, not behind the pause menu); set by the sing screen. */
  showDots = true;
  /** Per lane, what its pitch dot showed in the last frame (tests). */
  readonly dots: DotState[];
  /** Per lane, the gecko pose drawn in the last frame (tests). */
  readonly poses: GeckoPose[];
  private readonly place: DotPlace = { lane: 0, edge: 0, shift: NaN };

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly timeline: SongTimeline,
    private readonly players: PlayerState[],
    songStartMs: number,
    songEndMs: number,
  ) {
    this.ctx = canvas.getContext("2d", { alpha: true })!;
    this.cursors = timeline.tracks.map((t) => new LineCursor(t.lines));
    this.overview = new SongOverview(timeline, players, songStartMs, songEndMs);
    this.poses = players.map(() => "listening");
    this.dots = players.map(() => ({ alpha: 0, x: 0, y: 0, r: 0, lane: 0, edge: 0, refStartMs: NaN, top: 0, bottom: 0 }));
    this.fx = players.map(() => ({
      shownScore: 0,
      scorePulse: 0,
      glow: 0,
      trail: [],
      trailLine: null,
      celebrated: new WeakSet(),
      burstDone: new WeakSet(),
      singUntil: 0,
      pose: new LanePose(),
    }));
    for (const p of players) {
      for (const pose of ["listening", "singing", "streak", "asleep"] as const) geckoImage(pose, p.gecko);
    }
  }

  setEnd(ms: number): void {
    this.overview.setEnd(ms);
  }

  /** A restart: effects and score counters start over. */
  reset(): void {
    this.effects.clear();
    for (const f of this.fx) {
      f.shownScore = 0;
      f.trail = [];
      f.celebrated = new WeakSet();
      f.burstDone = new WeakSet();
      f.singUntil = 0;
      f.pose.reset();
    }
  }

  resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    this.w = rect.width;
    this.h = rect.height;
    this.dpr = dpr;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.u = Math.min(this.h / 1080, this.w / 1920);
    this.layouts = new WeakMap();
    this.effects.scale = dpr;
    clearGlowCache();
    this.layout();
  }

  private layout(): void {
    const { w, h } = this;
    const u = this.h / 1080;
    const marginX = Math.max(24 * u, (w - 1800 * this.u) / 2);
    // Lyrics: one panel per distinct track in use (duets with 2+ players get two).
    const tracks = [...new Set(this.players.map((p) => p.track))].filter((t) => this.timeline.tracks[t]);
    if (tracks.length === 0 && this.timeline.tracks.length) tracks.push(0);
    const panelH = tracks.length > 1 ? 150 * u : 200 * u;
    const lyricsH = panelH * tracks.length;
    // Song overview strip along the bottom edge, below the lyrics.
    this.overview.layout();
    const overviewH = this.overview.height(u);
    this.overviewRect = { x: 0, y: h - overviewH, w, h: overviewH };
    this.marginX = marginX;
    const lyricsTop = h - lyricsH - overviewH;
    this.panels = tracks.map((track, i) => {
      const rect = { x: 0, y: lyricsTop + i * panelH, w, h: panelH };
      const shade = this.ctx.createLinearGradient(0, rect.y, 0, rect.y + rect.h);
      // Stacked panels (duets) continue the first panel's bottom shade without a seam.
      shade.addColorStop(0, i === 0 ? "rgba(9, 4, 22, 0)" : "rgba(9, 4, 22, 0.84)");
      if (i === 0) shade.addColorStop(0.2, "rgba(9, 4, 22, 0.74)");
      shade.addColorStop(1, "rgba(9, 4, 22, 0.86)");
      return {
        track,
        color: tracks.length > 1 ? (this.players.find((p) => p.track === track)?.color ?? null) : null,
        rect,
        shade,
        line: null,
        x0: 0,
        y: 0,
        layout: null,
      };
    });

    const top = 64 * u;
    const bottom = lyricsTop - 26 * u;
    this.lanesBottom = lyricsTop - 6 * u;
    const n = this.players.length;
    // 1–3 players: full-width rows. Four to nine: two columns (P1 P2 / P3 P4 / …), so every
    // lane is twice as tall (finer pitch) and each line is drawn across half the width. Duets: the players of one voice share a row (voice 1 on top).
    const grid = n >= 4;
    const cols = grid ? 2 : 1;
    const rows = Math.ceil(n / cols);
    const gap = (rows > 3 ? 10 : 16) * u;
    const laneH = Math.min(400 * u, (bottom - top - gap * (rows - 1)) / rows);
    const laneW = (w - 2 * marginX - gap * (cols - 1)) / cols;
    const totalH = laneH * rows + gap * (rows - 1);
    const y0 = top + (bottom - top - totalH) / 2;
    const gutter = (grid ? 270 : 300) * this.u;
    const cells = this.players.map((_, i) => i);
    if (grid && new Set(this.players.map((p) => p.track)).size > 1) cells.sort((a, b) => this.players[a].track - this.players[b].track || a - b);
    this.lanes = this.players.map((player, i) => {
      const k = cells.indexOf(i);
      const rect = { x: marginX + (k % cols) * (laneW + gap), y: y0 + Math.floor(k / cols) * (laneH + gap), w: laneW, h: laneH };
      const padY = Math.max(8 * u, laneH * 0.07);
      const notes = {
        x: rect.x + gutter + 24 * this.u,
        y: rect.y + padY,
        w: rect.w - gutter - 48 * this.u,
        h: rect.h - 2 * padY,
      };
      const gh = Math.min(rect.h - 14 * u, 190 * u);
      const gw = Math.min(gh * 0.55, 96 * this.u);
      const gecko = { x: rect.x + 16 * this.u, y: rect.y + (rect.h - gh) / 2, w: gw, h: gh };
      const scrim = this.ctx.createLinearGradient(rect.x, 0, rect.x + gutter + 24 * this.u, 0);
      scrim.addColorStop(0, "rgba(9, 4, 22, 0.5)");
      scrim.addColorStop(0.6, "rgba(9, 4, 22, 0.36)");
      scrim.addColorStop(1, "rgba(9, 4, 22, 0)");
      const r = Math.max(3 * this.u, Math.min(5 * this.u, gh * 0.03));
      const step = r * 2 + Math.max(3 * this.u, r * 0.9);
      const meter = { x: gecko.x + gw + 10 * this.u + r, y: rect.y + rect.h / 2 + 2 * step, r, step };
      const scoreAt = { x: meter.x + r + 90 * this.u, y: rect.y + rect.h / 2 };
      // Pitch dot: small next to a tube (its core a bit over half the tube's height), so the
      // playhead line stays visible above and below it.
      const dotR = Math.max(4, 4.5 * u, Math.min(9 * u, tubeHeight(notes, u) * 0.28));
      const dotGlow = dot(player.color, dotR * DOT_GLOW, this.dpr, false);
      return { player, rect, notes, gecko, scoreAt, scrim, gutter, meter, dotR, dotGlow };
    });
    this.prewarm();
  }

  /**
   * Renders every glow sprite the song can need (popups, hit tubes, count-in, gecko halos)
   * up front, so no frame during singing pays for a blur. Same sizes as the draw code.
   */
  private prewarm(): void {
    const u = this.h / 1080;
    for (const lane of this.lanes) {
      const color = lane.player.color;
      const barH = tubeHeight(lane.notes, u);
      for (const h of [barH, barH * SHORT_TUBE]) {
        capsule(color, h * FILL, this.dpr, 0.85);
        capsule(C.goldBody, h * FILL, this.dpr, 1.1, "rgba(255,255,255,1)", C.goldHalo);
      }
      dot(color, barH * 0.95, this.dpr);
      dot(color, lane.meter.r * 3.2, this.dpr);
      dot(color, lane.meter.r * 2.6, this.dpr);
      const size = Math.min(46 * u, lane.rect.h * 0.24);
      LINE_WORDS.forEach((word, i) => {
        const lv = i + 1;
        neonText(word, FONT_SIGN, size, lv >= 8 ? C.pink : lv >= 6 ? C.cyan : lv >= 4 ? color : C.lilac, this.dpr);
      });
      // The halo is made from the listening pose and used for both (same size and outline).
      const img = geckoImage("listening", lane.player.gecko);
      const warm = () => {
        const g = lane.gecko;
        const k = Math.min(g.w / img.naturalWidth, g.h / img.naturalHeight);
        imageGlow(img, color, img.naturalWidth * k, img.naturalHeight * k, this.dpr);
      };
      if (img.complete && img.naturalWidth) warm();
      else img.addEventListener("load", warm, { once: true });
    }
    this.effects.prewarm([C.gold, C.pink, "#ffffff", C.cyan]);
    for (const panel of this.panels) {
      const big = (panel.rect.h > 170 * u ? 64 : 52) * u;
      capsule(C.cyan, 6 * u, this.dpr, 1);
      for (const d of ["1", "2", "3"]) neonText(d, FONT_SIGN, big * 1.3, C.cyan, this.dpr);
    }
  }

  draw(t: number): void {
    const t0 = performance.now();
    this.lastT = t;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);
    const lineIdx = this.cursors.map((c) => c.at(t));
    const now = performance.now();
    const level = settings.value.effects;
    for (const [i, lane] of this.lanes.entries()) {
      const track = this.timeline.tracks[lane.player.track];
      this.drawLane(lane, this.fx[i], track, track ? lineIdx[lane.player.track] : -1, t, now, level);
      this.drawPopups(lane, this.fx[i], now, level);
    }
    if (this.effects.active) {
      // Effects stay in the lanes: never over the lyrics.
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, this.w, this.lanesBottom);
      ctx.clip();
      ctx.globalCompositeOperation = "lighter";
      this.effects.draw(ctx, now);
      ctx.restore();
    }
    for (const panel of this.panels) {
      const track = this.timeline.tracks[panel.track];
      if (track) this.drawLyrics(panel, track, lineIdx[panel.track], t);
    }
    const o = this.overviewRect;
    this.overview.draw(ctx, o.x, o.y, o.w, o.h, this.marginX, t, this.h / 1080, this.dpr);
    this.lastDrawMs = performance.now() - t0;
  }

  private drawLane(lane: LaneGeom, fx: LaneFx, track: Track | undefined, idx: number, t: number, now: number, level: string): void {
    const ctx = this.ctx;
    const u = this.h / 1080;
    const { rect, notes: area, player } = lane;
    const m = player.mic;

    // Glass panel: light, see-through violet with a faint edge and a highlight along the
    // top like a tank's rim; a darker scrim only behind the gutter's text.
    ctx.fillStyle = C.panel;
    ctx.beginPath();
    ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 16 * u);
    ctx.fill();
    ctx.fillStyle = lane.scrim;
    ctx.fill();
    ctx.strokeStyle = C.panelEdge;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = C.glassTop;
    ctx.fillRect(rect.x + 18 * u, rect.y + 1.5 * u, rect.w - 36 * u, Math.max(1, 1.2 * u));
    // Whose mic hears a voice is shown by the gecko's glow and the level tube in the gutter
    // (from before the first note), not by the panel: the lanes stay calm over the video.
    const target = m.voice ? 1 : m.status === "ok" ? Math.min(0.6, m.level * 0.6) : 0;
    fx.glow = target > fx.glow ? fx.glow + (target - fx.glow) * 0.5 : fx.glow * 0.9 + target * 0.1;
    const semi = area.h / (LANE_SEMITONES + 1);
    ctx.fillStyle = C.guide;
    for (let s = 1; s <= LANE_SEMITONES; s += 2) {
      ctx.fillRect(area.x, Math.round(area.y + area.h - (s + 0.5) * semi), area.w, Math.max(1, u));
    }

    this.drawGutter(lane, fx, track, t, now, level);

    const line = track && idx >= 0 ? track.lines[idx] : undefined;
    if (!line) return;
    const span = Math.max(1, line.endMs - line.startMs);
    const xOf = (ms: number) => area.x + ((ms - line.startMs) / span) * area.w;
    const yOf = (lanePitch: number) => area.y + area.h - (lanePitch - line.low + 0.5) * semi;
    const barH = tubeHeight(area, u);

    for (const n of line.notes) {
      const s = tubeOf(n, xOf, yOf, barH);
      this.drawNote(n, s.x, s.y, s.w, s.h, Math.min(s.w, s.h) / 2, t, player.color, now, level);
    }

    // Sung pitch (sung-display.ts: from the newest frames, coloured by the scorer).
    let head: { x: number; y: number } | null = null;
    for (const s of player.display) {
      const hx = this.drawSung(s, line, xOf, yOf, barH, player.color);
      if (hx && s.endMs >= t - 60) head = hx;
    }
    this.drawTrail(lane, fx, line, head, now, level, barH);
    this.celebrate(lane, fx, line, t, now, level, xOf, yOf);

    // Time cursor: a thin lit tube with a soft halo.
    const waiting = t < line.startMs;
    const cx = Math.min(area.x + area.w, Math.max(area.x, xOf(t)));
    ctx.globalAlpha = waiting ? 0.35 : 1;
    ctx.fillStyle = "rgba(190, 160, 255, 0.16)";
    ctx.fillRect(cx - 5 * u, rect.y + 6 * u, 10 * u, rect.h - 12 * u);
    ctx.fillStyle = "rgba(244, 238, 255, 0.95)";
    ctx.fillRect(cx - 1.25 * u, rect.y + 6 * u, 2.5 * u, rect.h - 12 * u);
    ctx.globalAlpha = 1;

    this.drawPitchDot(lane, track!, line, cx, yOf, t, now, level);
  }

  /**
   * The live pitch dot on the playhead (sing/pitch-dot.ts): the player's colour, at the
   * pitch sung right now, folded to the note the scorer would judge it against.
   */
  private drawPitchDot(lane: LaneGeom, track: Track, line: Line, cx: number, yOf: (p: number) => number, t: number, now: number, level: string): void {
    const i = this.lanes.indexOf(lane);
    const out = this.dots[i];
    out.alpha = 0;
    const live = lane.player.livePitch;
    if (!live) return;
    live.update(now);
    if (!this.showDots || live.alpha <= 0.01) return;
    const ref = referenceNote(track, t);
    const p = settings.value.smoothPitchDot
      ? trueLanePitch(live.value, ref, line, live.shift, this.place)
      : dotLanePitch(live.value, ref, line, toleranceOf(lane.player), live.shift, this.place);
    live.shift = p.shift;
    const ctx = this.ctx;
    const u = this.h / 1080;
    const r = lane.dotR;
    const y = yOf(p.lane);
    // Clamped to the lane's edge: dimmer, with a small arrowhead pointing out of the lane.
    const a = live.alpha * (p.edge ? 0.6 : 1);
    if (level !== "off") {
      const R = r * DOT_GLOW;
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = a * (level === "full" ? 1 : 0.6);
      ctx.drawImage(lane.dotGlow, cx - R, y - R, 2 * R, 2 * R);
      ctx.globalCompositeOperation = "source-over";
    }
    ctx.globalAlpha = a;
    ctx.beginPath();
    ctx.arc(cx, y, r, 0, Math.PI * 2);
    ctx.fillStyle = lane.player.color;
    ctx.fill();
    ctx.strokeStyle = C.outline;
    ctx.lineWidth = Math.max(1, 1.2 * u);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, y, r * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    if (p.edge) {
      // Small and close to the rim, so it stays inside the lane's padding.
      const k = r * 0.6;
      const tip = y - p.edge * (r + k);
      const base = y - p.edge * (r - k * 0.2);
      ctx.beginPath();
      ctx.moveTo(cx, tip);
      ctx.lineTo(cx - k, base);
      ctx.lineTo(cx + k, base);
      ctx.closePath();
      ctx.fillStyle = lane.player.color;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    out.alpha = a;
    out.x = cx;
    out.y = y;
    out.r = r;
    out.lane = p.lane;
    out.edge = p.edge;
    out.refStartMs = ref ? ref.startMs : NaN;
    out.top = lane.notes.y;
    out.bottom = lane.notes.y + lane.notes.h;
  }

  /** A sung bar; returns its leading end (for the glow trail). */
  private drawSung(
    s: SungSegment,
    line: Line,
    xOf: (ms: number) => number,
    yOf: (p: number) => number,
    barH: number,
    color: string,
  ): { x: number; y: number } | null {
    if (s.endMs < line.startMs || s.startMs > line.endMs) return null;
    const ctx = this.ctx;
    const u = this.h / 1080;
    const x = xOf(Math.max(s.startMs, line.startMs));
    const w = Math.max(2, xOf(Math.min(s.endMs, line.endMs)) - x);
    let p = s.lanePitch;
    while (p < line.low - 0.5) p += 12;
    while (p > line.low + LANE_SEMITONES + 0.5) p -= 12;
    const y = yOf(p);
    if (s.hit) {
      // Hit: the tube fills with the singer's light (golden: white-hot core, amber halo).
      const note = line.notes.find((n) => n.startMs <= s.startMs && s.startMs < n.endMs);
      const tube = note && tubeOf(note, xOf, yOf, barH);
      const hh = (tube?.h ?? barH) * FILL;
      let fx = x;
      let fw = w;
      if (note && tube) {
        // The fill is a smaller tube inside the note's, the same distance from it all round.
        // It starts round and full, at the very beginning if the singer was on time (the
        // detector needs a moment to recognise a tone).
        const inset = Math.min((tube.h - hh) / 2, tube.w * (1 - FILL) * 0.5);
        const left = tube.x + inset;
        const right = tube.x + tube.w - inset;
        const end = Math.min(right, x + w);
        fx = s.startMs - note.startMs < ON_TIME_MS ? left : Math.max(left, x);
        fw = Math.max(end - fx, Math.min(hh, right - left));
        fx = Math.min(fx, right - fw);
      }
      const sprite = s.golden
        ? capsule(C.goldBody, hh, this.dpr, 1.1, "rgba(255,255,255,1)", C.goldHalo)
        : capsule(color, hh, this.dpr, 0.85);
      drawCapsule(ctx, sprite, fx, y - hh / 2, fw);
    } else {
      // Miss: a thin hollow outline at the sung pitch (folded to the target's octave).
      const hh = barH * 0.42;
      const fill = s.golden ? C.gold : color;
      ctx.beginPath();
      ctx.roundRect(x, y - hh / 2, w, hh, hh / 2);
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.globalAlpha = 0.8;
      ctx.strokeStyle = fill;
      ctx.lineWidth = Math.max(1, 1.6 * u);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    return { x: x + w, y };
  }

  /** Light at the live sung pitch's leading edge, with a short fading trail (full). */
  private drawTrail(lane: LaneGeom, fx: LaneFx, line: Line, head: { x: number; y: number } | null, now: number, level: string, barH: number): void {
    if (level === "off") return;
    const ctx = this.ctx;
    if (fx.trailLine !== line) {
      fx.trail = [];
      fx.trailLine = line;
    }
    const live = head && lane.player.mic.voice;
    if (live) fx.trail.push({ x: head.x, y: head.y, t: now });
    while (fx.trail.length && now - fx.trail[0].t > 220) fx.trail.shift();
    if (fx.trail.length > 24) fx.trail.splice(0, fx.trail.length - 24);
    if (!fx.trail.length) return;
    const r = barH * 0.95;
    const sprite = dot(lane.player.color, r, this.dpr);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    if (level === "full") {
      for (const p of fx.trail) {
        const k = 1 - (now - p.t) / 220;
        const rr = r * (0.35 + 0.45 * k);
        ctx.globalAlpha = 0.35 * k;
        ctx.drawImage(sprite, p.x - rr, p.y - rr, 2 * rr, 2 * rr);
      }
    }
    if (live) {
      ctx.globalAlpha = 0.9;
      ctx.drawImage(sprite, head.x - r, head.y - r, 2 * r, 2 * r);
    }
    ctx.restore();
  }

  /** Golden notes sung (partly) on pitch: fireflies carry their light to the score. */
  private celebrate(lane: LaneGeom, fx: LaneFx, line: Line, t: number, now: number, level: string, xOf: (ms: number) => number, yOf: (p: number) => number): void {
    if (level === "off") return;
    for (const n of line.notes) {
      if (!n.golden || t < n.endMs || t > n.endMs + 600 || fx.celebrated.has(n)) continue;
      fx.celebrated.add(n);
      let hit = 0;
      for (const s of lane.player.display) if (s.hit && s.golden && s.endMs > n.startMs && s.startMs < n.endMs) hit += Math.min(s.endMs, n.endMs) - Math.max(s.startMs, n.startMs);
      if (hit < (n.endMs - n.startMs) * 0.25) continue;
      const u = this.h / 1080;
      const x0 = xOf(n.startMs);
      const count = level === "full" ? 5 : 2;
      this.effects.fireflies(now, count, x0, yOf(n.lanePitch), Math.max(10, xOf(n.endMs) - x0), lane.scoreAt.x, lane.scoreAt.y, u, C.gold, () => {
        fx.scorePulse = performance.now();
      });
    }
  }

  private drawPopups(lane: LaneGeom, fx: LaneFx, now: number, level: string): void {
    const p = lane.player;
    if (!p.popups.length) return;
    const ctx = this.ctx;
    const u = this.h / 1080;
    const size = Math.min(46 * u, lane.rect.h * 0.24);
    for (const pop of p.popups) {
      const age = (now - pop.born) / POPUP_MS;
      if (age >= 1) continue;
      const lv = lineLevel(pop.rating);
      const color = lv >= 8 ? C.pink : lv >= 6 ? C.cyan : lv >= 4 ? p.color : C.lilac;
      const s = neonText(pop.text, FONT_SIGN, size, color, this.dpr);
      const rise = Math.min(1, age * 4);
      let alpha = age < 0.75 ? Math.min(1, age * 8) : (1 - age) * 4;
      // A neon sign switching on: a short flicker (full effects).
      if (level === "full" && age * POPUP_MS < 160) alpha *= [1, 0.25, 1, 0.5, 1][Math.floor((age * POPUP_MS) / 32)] ?? 1;
      // Right-aligned in the lane's top right corner (sprite: text from pad, baseline at size + pad).
      const left = lane.notes.x + lane.notes.w - (s.w - s.pad);
      const top = lane.rect.y + 8 * u + (1 - rise) * size * 0.5 - s.pad - size * 0.2;
      ctx.globalAlpha = alpha;
      ctx.drawImage(s.img, left, top, s.w, s.h);
      ctx.globalAlpha = 1;
      if (lv >= 7 && level !== "off" && !fx.burstDone.has(pop)) {
        fx.burstDone.add(pop);
        const cx = left + s.w / 2;
        const cy = top + s.pad + size * 0.6;
        if (lv >= 8 && level === "full") this.effects.burst(now, cx, cy, 22, u, [C.pink, "#ffffff", C.cyan, C.pink]);
        else if (lv >= 8 || level === "full") this.effects.ring(now, cx, cy, size * 0.6, size * 2.4, lv >= 8 ? C.pink : C.cyan);
      }
    }
    p.popups = p.popups.filter((pop) => now - pop.born < POPUP_MS);
  }

  private drawNote(n: Note, x: number, y: number, w: number, h: number, r: number, t: number, color: string, now: number, level: string): void {
    const ctx = this.ctx;
    const u = this.h / 1080;
    const past = n.endMs <= t;
    const active = n.startMs <= t && t < n.endMs;
    const rap = n.kind === "rap" || n.kind === "rap_golden";
    const path = () => {
      ctx.beginPath();
      if (rap) {
        // Rap: slanted parallelogram, so it reads as "rhythm only" at a glance.
        const k = h * 0.45;
        ctx.moveTo(x + k, y);
        ctx.lineTo(x + w, y);
        ctx.lineTo(x + w - k, y + h);
        ctx.lineTo(x, y + h);
        ctx.closePath();
      } else ctx.roundRect(x, y, w, h, r);
    };
    path();
    ctx.lineWidth = Math.max(1.2, 1.8 * u);
    if (n.kind === "freestyle") {
      ctx.setLineDash([6 * u, 5 * u]);
      ctx.strokeStyle = past ? "rgba(220,210,255,0.22)" : "rgba(220,210,255,0.55)";
      ctx.stroke();
      ctx.setLineDash([]);
      return;
    }
    if (n.golden) {
      // Golden: an amber double tube with a star at its start (a shape, not only a colour).
      ctx.fillStyle = active ? "rgba(255, 194, 61, 0.3)" : past ? "rgba(255, 194, 61, 0.06)" : "rgba(255, 194, 61, 0.13)";
      ctx.fill();
      ctx.globalAlpha = past ? 0.35 : 0.3;
      ctx.strokeStyle = C.gold;
      ctx.lineWidth = 5 * u;
      ctx.stroke();
      ctx.globalAlpha = past ? 0.5 : 1;
      ctx.lineWidth = Math.max(1.4, 2 * u);
      ctx.stroke();
      ctx.globalAlpha = 1;
      this.highlight(x, y, w, h, r);
      this.star(x + Math.min(r, w / 2), y + h / 2, h * 0.95, past ? 0.45 : 1, now, level);
      return;
    }
    if (rap) {
      ctx.fillStyle = active ? "rgba(185, 140, 255, 0.4)" : past ? "rgba(185, 140, 255, 0.08)" : "rgba(185, 140, 255, 0.18)";
      ctx.fill();
      ctx.strokeStyle = C.rap;
      ctx.globalAlpha = past ? 0.45 : 1;
      ctx.stroke();
      ctx.globalAlpha = 1;
      return;
    }
    // A glass tube: faint fill, a lit outline, a highlight along its top.
    if (active) {
      ctx.fillStyle = withAlpha(color, 0.22);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.95)";
    } else {
      ctx.fillStyle = past ? "rgba(235,225,255,0.03)" : C.tubeFill;
      ctx.fill();
      ctx.strokeStyle = past ? "rgba(228,218,255,0.26)" : C.tube;
    }
    ctx.stroke();
    if (!past) this.highlight(x, y, w, h, r);
  }

  /** The reflection along the top of a glass tube. */
  private highlight(x: number, y: number, w: number, h: number, r: number): void {
    if (w < h * 1.4) return;
    const ctx = this.ctx;
    ctx.fillStyle = "rgba(255,255,255,0.2)";
    ctx.fillRect(x + r * 0.9, y + h * 0.24, w - r * 1.8, Math.max(1, h * 0.09));
  }

  /** A golden note sounds at `t` and the player's newest bar on it is on pitch. */
  private goldenHit(player: PlayerState, track: Track, t: number): boolean {
    const n = noteAt(track, t);
    if (!n?.golden) return false;
    const d = player.display;
    const s = d[d.length - 1];
    return !!s && s.hit && s.golden && s.startMs >= n.startMs && s.endMs >= t - 60;
  }

  /** Four-point star (golden notes); twinkles with full effects. */
  private star(cx: number, cy: number, size: number, alpha: number, now: number, level: string): void {
    const ctx = this.ctx;
    const tw = level === "full" ? 0.82 + 0.18 * Math.sin(now / 160 + cx * 0.05) : 1;
    const R = size * 0.62 * tw;
    const k = R * 0.24;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx, cy);
    if (level === "full") ctx.rotate(Math.sin(now / 900 + cx) * 0.25);
    ctx.beginPath();
    ctx.moveTo(0, -R);
    ctx.quadraticCurveTo(k, -k, R, 0);
    ctx.quadraticCurveTo(k, k, 0, R);
    ctx.quadraticCurveTo(-k, k, -R, 0);
    ctx.quadraticCurveTo(-k, -k, 0, -R);
    ctx.fillStyle = "#fff6dc";
    ctx.strokeStyle = C.goldHalo;
    ctx.lineWidth = Math.max(1, size * 0.08);
    ctx.stroke();
    ctx.fill();
    ctx.restore();
  }

  private drawGutter(lane: LaneGeom, fx: LaneFx, track: Track | undefined, t: number, now: number, level: string): void {
    const ctx = this.ctx;
    const u = this.u;
    const { rect, player, gecko: g } = lane;
    const m = player.mic;
    // The gecko: asleep without a mic or while it stays silent; otherwise listening, and
    // singing (mouth open) while its mic hears a voice, held a moment so consonants and
    // short gaps do not make it flicker; on a run (notes hit in a row, or a golden note
    // being hit) it belts it out (streak, sing/streak.ts). Its glow follows the voice.
    const asleep = m.status === "none" || m.status === "silent" || m.status === "lost";
    if (m.voice) fx.singUntil = now + SING_HOLD_MS;
    const singing = !asleep && now < fx.singUntil;
    const pose = fx.pose.update(now, asleep, singing, player.run, singing && !!track && this.goldenHit(player, track, t));
    this.poses[this.lanes.indexOf(lane)] = pose;
    const img = geckoImage(pose, player.gecko);
    if (img.complete && img.naturalWidth) {
      const k = Math.min(g.w / img.naturalWidth, g.h / img.naturalHeight);
      const iw = img.naturalWidth * k;
      const ih = img.naturalHeight * k;
      const ix = g.x + (g.w - iw) / 2;
      const iy = g.y + (g.h - ih) / 2;
      if (!asleep && fx.glow > 0.05) {
        const base = geckoImage("listening", player.gecko);
        const halo = base.complete && base.naturalWidth ? imageGlow(base, player.color, iw, ih, this.dpr) : null;
        if (halo) {
          const pad = (halo.width / this.dpr - iw) / 2;
          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          ctx.globalAlpha = Math.min(1, fx.glow * 1.1);
          ctx.drawImage(halo, ix - pad, iy - pad, iw + 2 * pad, ih + 2 * pad);
          ctx.restore();
        }
      }
      ctx.globalAlpha = asleep ? 0.55 : 0.72 + 0.28 * Math.max(fx.glow, m.level);
      ctx.drawImage(img, ix, iy, iw, ih);
      ctx.globalAlpha = 1;
    }

    this.drawMeter(lane);
    const small = rect.h < 160 * (this.h / 1080);
    const x = lane.meter.x + lane.meter.r + 14 * u;
    const maxW = rect.x + lane.gutter - x;
    const nameSize = small ? 20 * u : 24 * u;
    const scoreSize = small ? 30 * u : 40 * u;
    const block = nameSize + 8 * u + scoreSize + 26 * u;
    const top = rect.y + (rect.h - block) / 2;
    // Name with the player's shape (players stay apart without colour).
    const sr = nameSize * 0.32;
    ctx.fillStyle = player.color;
    shapePath(ctx, shapeOf(player.slot), x + sr, top + nameSize * 0.62, sr);
    ctx.fill();
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = C.text;
    ctx.font = `700 ${nameSize}px ${FONT}`;
    ctx.fillText(this.fit(player.name, maxW - sr * 2 - 8 * u), x + sr * 2 + 8 * u, top + nameSize);
    // Score: ticks up to the scorer's total.
    if (player.score === null) {
      ctx.fillStyle = C.textDim;
      ctx.font = `700 ${scoreSize}px ${FONT}`;
      ctx.fillText("—", x, top + nameSize + 8 * u + scoreSize);
    } else {
      const target = player.score;
      if (level === "off" || target < fx.shownScore) fx.shownScore = target;
      else fx.shownScore = Math.min(target, fx.shownScore + Math.max(1, (target - fx.shownScore) * 0.12));
      const pulse = level === "off" ? 0 : Math.max(0, 1 - (now - fx.scorePulse) / 450);
      ctx.font = `800 ${scoreSize * (1 + 0.08 * pulse)}px ${FONT}`;
      ctx.fillStyle = pulse > 0 ? mix(C.text, C.gold, pulse) : C.text;
      ctx.fillText(String(Math.round(fx.shownScore)), x, top + nameSize + 8 * u + scoreSize);
    }
    const status = m.status === "none" ? "No mic" : m.status === "lost" ? m.label : m.status === "silent" ? "Mic silent" : null;
    if (status) {
      ctx.font = `600 ${15 * u}px ${FONT}`;
      ctx.fillStyle = m.status === "lost" ? C.danger : C.textDim;
      ctx.fillText(this.fit(status, maxW), x, top + nameSize + 8 * u + scoreSize + 22 * u);
    }
  }

  /**
   * Mic level: five small round pips stacked beside the gecko, lighting bottom-up in the
   * player's colour, every lit one glowing (cached dot sprites). Round and vertical,
   * so it never reads as a note tube.
   */
  private drawMeter(lane: LaneGeom): void {
    const ctx = this.ctx;
    const { x, y, r, step } = lane.meter;
    const m = lane.player.mic;
    const live = m.status === "ok" || m.status === "silent";
    const lit = live ? Math.min(5, m.level * 5.5) : 0;
    const color = lane.player.color;
    for (let i = 0; i < 5; i++) {
      const cy = y - i * step;
      const f = Math.max(0, Math.min(1, lit - i));
      ctx.beginPath();
      ctx.arc(x, cy, r, 0, Math.PI * 2);
      if (f > 0.02) {
        ctx.globalAlpha = (m.status === "silent" ? 0.4 : 1) * (0.35 + 0.65 * f);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.globalAlpha = 1;
      } else {
        ctx.fillStyle = C.meterTrack;
        ctx.fill();
        ctx.strokeStyle = C.meterEdge;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
    // Every lit pip glows (cached sprites, at most five copies); the topmost a little more.
    if (lit > 0.3 && m.status === "ok") {
      const top = Math.min(4, Math.ceil(lit) - 1);
      const small = dot(color, r * 2.6, this.dpr);
      const big = dot(color, r * 3.2, this.dpr);
      for (let i = 0; i <= top; i++) {
        const f = Math.max(0, Math.min(1, lit - i));
        const R = i === top ? r * 3.2 : r * 2.6;
        ctx.globalAlpha = i === top ? 0.45 + 0.55 * f : 0.5 * f;
        ctx.drawImage(i === top ? big : small, x - R, y - i * step - R, 2 * R, 2 * R);
      }
      ctx.globalAlpha = 1;
    }
  }

  private fit(text: string, maxW: number): string {
    if (this.ctx.measureText(text).width <= maxW) return text;
    let s = text;
    while (s.length > 1 && this.ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
    return s + "…";
  }

  private lyricLayout(line: Line, size: number, maxW: number): LyricLayout {
    // A face finished loading since: the cached widths may be the fallback face's.
    if (this.layoutFonts !== fontGeneration()) {
      this.layoutFonts = fontGeneration();
      this.layouts = new WeakMap();
    }
    let byWidth = this.layouts.get(line);
    if (!byWidth) this.layouts.set(line, (byWidth = new Map()));
    const key = Math.round(size * 10) * 100000 + Math.round(maxW);
    const cached = byWidth.get(key);
    if (cached) return cached;
    const ctx = this.ctx;
    let s = size;
    let xs: number[] = [];
    let ws: number[] = [];
    let width = 0;
    for (;;) {
      const font = `700 ${s}px ${FONT}`;
      const italic = `italic ${font}`;
      xs = [];
      ws = [];
      width = 0;
      for (const n of line.notes) {
        ctx.font = isFree(n) ? italic : font;
        const wN = ctx.measureText(n.text).width;
        xs.push(width);
        ws.push(wN);
        width += wN;
      }
      if (width <= maxW || s < size * 0.55) break;
      s *= Math.max(0.55, (maxW / width) * 0.98);
    }
    const out = { font: `700 ${s}px ${FONT}`, italic: `italic 700 ${s}px ${FONT}`, size: s, xs, ws, width };
    byWidth.set(key, out);
    return out;
  }

  /**
   * Draws a line's syllables over a dark outline (readable over any video). Scored
   * syllables are upright; freestyle ones (not graded) italic. Ahead of the playhead both
   * are the same white; as they are sung they wipe left to right, scored ones to pink (gold
   * for golden notes), freestyle ones to a calm periwinkle (never the scoring colours).
   * `t` null: the next line (all dim, nothing sung yet).
   */
  private drawSyllables(line: Line, L: LyricLayout, x0: number, y: number, t: number | null): void {
    const ctx = this.ctx;
    const notes = line.notes;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.lineJoin = "round";
    ctx.strokeStyle = C.outline;
    ctx.lineWidth = Math.max(2, L.size * 0.14);
    ctx.font = L.font;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (!n.text) continue;
      if (line.hasFree) ctx.font = isFree(n) ? L.italic : L.font;
      ctx.strokeText(n.text, x0 + L.xs[i], y);
    }
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (!n.text) continue;
      if (line.hasFree) ctx.font = isFree(n) ? L.italic : L.font;
      const x = x0 + L.xs[i];
      if (t === null) {
        ctx.fillStyle = C.textDim;
        ctx.fillText(n.text, x, y);
        continue;
      }
      const sungColor = isFree(n) ? C.freeSung : n.golden ? C.gold : C.sung;
      if (t >= n.endMs) {
        ctx.fillStyle = sungColor;
        ctx.fillText(n.text, x, y);
      } else if (t <= n.startMs) {
        ctx.fillStyle = C.text;
        ctx.fillText(n.text, x, y);
      } else {
        // The syllable being sung: wipe from left to right over its duration.
        const p = (t - n.startMs) / (n.endMs - n.startMs);
        // Italic letters lean out of their advance box: the wipe covers the overhang too.
        const ext = isFree(n) ? L.size * 0.15 : 0;
        ctx.fillStyle = C.text;
        ctx.fillText(n.text, x, y);
        ctx.save();
        ctx.beginPath();
        ctx.rect(x - ext, y - L.size, (L.ws[i] + 2 * ext) * p, L.size * 1.4);
        ctx.clip();
        ctx.fillStyle = sungColor;
        ctx.fillText(n.text, x, y);
        ctx.restore();
      }
    }
  }

  private drawLyrics(panel: LyricPanel, track: Track, idx: number, t: number): void {
    const ctx = this.ctx;
    const u = this.h / 1080;
    const { rect } = panel;
    ctx.fillStyle = panel.shade;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    if (panel.color) {
      ctx.fillStyle = panel.color;
      ctx.fillRect(rect.x + 40 * u, rect.y + rect.h * 0.3, 6 * u, rect.h * 0.5);
    }
    const line = idx >= 0 ? track.lines[idx] : undefined;
    panel.line = line ?? null;
    if (!line) return;
    const big = (panel.rect.h > 170 * u ? 64 : 52) * u;
    const maxW = rect.w - 160 * u;
    const mainY = rect.y + rect.h * 0.5;
    const L = this.lyricLayout(line, big, maxW);
    const x0 = (rect.w - L.width) / 2;
    panel.x0 = x0;
    panel.y = mainY;
    panel.layout = L;
    this.drawSyllables(line, L, x0, mainY, t);

    // Next line, smaller and dimmer.
    const next = track.lines[idx + 1];
    if (next) {
      const N = this.lyricLayout(next, big * 0.62, maxW);
      this.drawSyllables(next, N, (rect.w - N.width) / 2, mainY + big * 0.35 + N.size * 1.05, null);
    }

    // Long gap before this line: a lit tube that runs out when singing starts.
    const remaining = line.startMs - t;
    if (remaining > 0 && line.gapBeforeMs > LONG_GAP_MS) {
      const window = Math.min(line.gapBeforeMs, 10_000);
      const frac = Math.min(1, remaining / window);
      const full = Math.min(L.width, 520 * u);
      const bw = full * frac;
      const bh = 6 * u;
      const by = mainY - big * 1.08;
      ctx.fillStyle = "rgba(200,180,255,0.14)";
      ctx.beginPath();
      ctx.roundRect((rect.w - full) / 2, by, full, bh, bh / 2);
      ctx.fill();
      if (bw > 1) drawCapsule(ctx, capsule(C.cyan, bh, this.dpr, 1), (rect.w - bw) / 2, by, bw);
      // Last three seconds: a big count-in left of the line.
      if (remaining <= 3000) {
        const digit = Math.ceil(remaining / 1000);
        const f = remaining / 1000 - (digit - 1);
        const size = big * 1.3;
        const s = neonText(String(digit), FONT_SIGN, size, C.cyan, this.dpr);
        ctx.globalAlpha = 0.3 + 0.7 * f;
        // Text right edge 30u left of the line, baseline on the line's baseline.
        ctx.drawImage(s.img, x0 - 30 * u - (s.w - s.pad), mainY + big * 0.08 - (s.pad + size), s.w, s.h);
        ctx.globalAlpha = 1;
      }
    }
  }
}

/** Blend two #rrggbb colours. */
function mix(a: string, b: string, k: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (s: number) => Math.round(((pa >> s) & 255) * (1 - k) + ((pb >> s) & 255) * k);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
