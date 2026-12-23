/**
 * Song select's virtualised cover grid and the movement of its focus. Only the rows in
 * view (plus a margin) exist in the DOM; the list fetches song pages on demand.
 *
 * Scrolling is animated here, per animation frame (`tick`), not with the browser's smooth
 * scrolling: a `scrollTo({behavior: "smooth"})` issued while one is still running restarts
 * Chromium's animation from its slow start, so with key repeat (30 calls/s) the view
 * barely moved and the cursor ran far off screen until the key was released. Every frame
 * the view is also clamped so the focused tile is fully visible. Holding ↑/↓ scrolls
 * continuously (at the keyboard's repeat rate, accelerating after a second) with the focused
 * row kept in the middle; covers of tiles that fly by are only loaded once the view stops.
 * A random pick (`startShuffle`) hops the highlight over tiles in view, then travels there.
 */
import { api, type SongSummary } from "../api";
import { shownTitle } from "@ultragecko/pitch/queue.ts";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { placeholder, tileArtist } from "./song-art";
import type { SelectState } from "./state";

/** Single key press: scroll animation length (ms). */
const STEP_SCROLL_MS = 180;
/** Holding ↑/↓: full repeat-rate speed for this long, then accelerate... */
const HOLD_ACCEL_AFTER_MS = 1200;
/** ...over this long... */
const HOLD_ACCEL_RAMP_MS = 2000;
/** ...up to this factor. */
const HOLD_ACCEL_MAX = 2.5;
/** A hold without a repeat event for this long has ended (missed keyup, window blur). */
const HOLD_TIMEOUT_MS = 180;
/** Random song: focus hops over tiles in view, then the view travels to the pick. */
const SHUFFLE_HOP_MS = 320;
const SHUFFLE_HOP_EVERY_MS = 55;
const SHUFFLE_TRAVEL_MS = 380;

const easeOut = (p: number) => 1 - (1 - p) ** 3;
const easeInOut = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Holding ↑ or ↓: the focus moves continuously; `x` is the (fractional) row. */
interface Hold {
  dir: 1 | -1;
  x: number;
  col: number;
  t0: number;
  lastFrame: number;
  lastRepeat: number;
  /** Smoothed key-repeat interval (ms): one row per repeat before accelerating. */
  interval: number;
  /** View offset when the hold started; blended out so the start has no jump. */
  offset0: number | null;
}

interface Shuffle {
  target: number;
  t0: number;
  nextHop: number;
  hop: HTMLElement | null;
  from: number | null;
  to: number;
}

/** What the grid tells the screen. */
export interface GridHost {
  /** The selected song changed (moved, landed, entered). */
  focusChanged(): void;
  /** The zone changed here (a click into the grid, a shuffle that did not land). */
  zoneChanged(): void;
  /** A click on the selected tile. */
  confirm(): void;
  /** A held ↑/↓ was released. */
  holdEnded(): void;
  /** Tiles were drawn (the song count follows the list). */
  rendered(): void;
}

export class SongGrid {
  private scroller = h("div", "grid-scroller");
  private inner = h("div", "grid-inner");
  /** Shown over the grid instead of songs ("No songs match …"). */
  readonly message = h("div", "grid-message");
  readonly el = h("div", "grid-wrap", this.scroller, this.message);

  // Grid geometry (px), recomputed on resize.
  cols = 5;
  private tileW = 0;
  tileH = 0;
  gap = 0;
  private tiles = new Map<number, HTMLElement>();
  private renderQueued = false;
  // Scrolling (see the header comment).
  private scrollAnim: { from: number; to: number; t0: number; dur: number } | null = null;
  private hold: Hold | null = null;
  private shuffle: Shuffle | null = null;
  private ticking = false;
  private resizeObs = new ResizeObserver(() => this.measure());

  constructor(
    private readonly state: SelectState,
    private readonly host: GridHost,
  ) {
    this.scroller.append(this.inner);
    this.scroller.addEventListener("scroll", () => this.queueRender(), { passive: true });
    // Wheel or scrollbar: the user scrolls; stop animating against them.
    const userScroll = () => {
      this.scrollAnim = null;
    };
    this.scroller.addEventListener("wheel", userScroll, { passive: true });
    this.scroller.addEventListener("pointerdown", userScroll, { passive: true });
  }

  /** A held key is moving the focus. */
  get holding(): boolean {
    return this.hold !== null;
  }

  /** A random pick is on its way. */
  get shuffling(): boolean {
    return this.shuffle !== null;
  }

  /** Follows the grid's size (while shown). */
  observe(): void {
    this.resizeObs.observe(this.scroller);
  }

  disconnect(): void {
    this.resizeObs.disconnect();
  }

  /** Stops every movement at once (no landing, no catching up). */
  stopMotion(): void {
    this.hold = null;
    this.scrollAnim = null;
    this.endShuffle(false);
  }

  /** Drops every tile (a new list). */
  clearTiles(): void {
    for (const el of this.tiles.values()) el.remove();
    this.tiles.clear();
  }

  toTop(): void {
    this.scroller.scrollTop = 0;
  }

  // --- layout & rendering -----------------------------------------------------------------

  measure(): void {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const width = this.inner.clientWidth;
    this.gap = 1.5 * rem;
    const minTile = 11.5 * rem;
    this.cols = Math.max(1, Math.floor((width + this.gap) / (minTile + this.gap)));
    this.tileW = (width - this.gap * (this.cols - 1)) / this.cols;
    this.tileH = this.tileW + 4.4 * rem;
    const rows = Math.ceil((this.state.list?.total ?? 0) / this.cols);
    this.inner.style.height = `${rows * (this.tileH + this.gap)}px`;
    for (const el of this.tiles.values()) el.remove();
    this.tiles.clear();
    this.render();
  }

  queueRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  render(): void {
    const list = this.state.list;
    if (!list || !this.tileW) return;
    const rowH = this.tileH + this.gap;
    const top = this.scroller.scrollTop;
    const firstRow = Math.max(0, Math.floor(top / rowH) - 2);
    const lastRow = Math.ceil((top + this.scroller.clientHeight) / rowH) + 2;
    const from = firstRow * this.cols;
    const to = Math.min(list.total, (lastRow + 1) * this.cols);
    list.ensure(from, to);
    for (const [i, el] of this.tiles) {
      if (i < from || i >= to) {
        el.remove();
        this.tiles.delete(i);
      }
    }
    for (let i = from; i < to; i++) {
      const song = list.get(i);
      let el = this.tiles.get(i);
      if (el && el.dataset.id !== (song?.id ?? "")) {
        el.remove();
        el = undefined;
      }
      if (!el) {
        el = this.buildTile(i, song);
        const row = Math.floor(i / this.cols);
        const col = i % this.cols;
        el.style.transform = `translate(${col * (this.tileW + this.gap)}px, ${row * rowH}px)`;
        el.style.width = `${this.tileW}px`;
        this.inner.append(el);
        this.tiles.set(i, el);
      }
      el.classList.toggle("focused", i === this.state.focusIndex && this.state.zone === "grid" && !this.shuffle);
    }
    this.host.rendered();
  }

  private buildTile(i: number, s: SongSummary | undefined): HTMLElement {
    const art = h("div", "tile-art");
    art.style.height = `${this.tileW}px`;
    if (!s) {
      art.classList.add("loading");
      return h("div", { class: "tile", "data-id": "", "data-i": i }, art);
    }
    art.append(placeholder(s));
    if (s.has_cover) {
      const img = h("img", { loading: "lazy", decoding: "async", alt: "", draggable: "false" });
      img.addEventListener("load", () => art.classList.add("has-img"));
      img.addEventListener("error", () => img.remove());
      // Tiles flying by while a key is held or a random song is picked: no cover requests;
      // loaded when the view stops (loadPendingCovers).
      const url = api.coverUrl(s, this.tileW);
      if (this.hold || this.shuffle) img.dataset.src = url;
      else img.src = url;
      art.append(img);
    }
    if (!s.playable) {
      art.append(h("div", "tile-blocked", h("span", {}, s.needs_conversion ? "Needs conversion" : "Can't play")));
      art.classList.add("unplayable");
    }
    const tile = h(
      "div",
      { class: "tile", "data-id": s.id, "data-i": i, "data-sfx": "focus" },
      art,
      h("p", "tile-title", shownTitle(s)),
      tileArtist(s),
    );
    tile.addEventListener("click", () => {
      this.endShuffle(false);
      if (this.state.focusIndex === i && this.state.zone === "grid") this.host.confirm();
      else {
        this.state.zone = "grid";
        this.setFocus(i);
        this.host.zoneChanged();
      }
    });
    return tile;
  }

  /** The selected song cannot be sung: its tile shakes. */
  shakeFocused(): void {
    const tile = this.tiles.get(this.state.focusIndex);
    tile?.classList.remove("shake");
    void tile?.offsetWidth;
    tile?.classList.add("shake");
  }

  /**
   * A refreshed list was swapped in with the selection moved from `oldIndex` to `index`:
   * the view shifts by as many rows, so the selected tile stays where it was on screen.
   */
  keepRowInPlace(total: number, oldIndex: number, index: number): void {
    if (!this.tileW) return;
    // The new height first (the old one may be too short for the new scroll position).
    const rows = Math.ceil(total / this.cols);
    this.inner.style.height = `${rows * this.rowH()}px`;
    const shift = (Math.floor(index / this.cols) - Math.floor(oldIndex / this.cols)) * this.rowH();
    if (shift) {
      this.scroller.scrollTop += shift;
      if (this.scrollAnim) {
        this.scrollAnim.from += shift;
        this.scrollAnim.to += shift;
      }
    }
  }

  // --- focus & navigation -----------------------------------------------------------------

  setFocus(i: number, animate = true): void {
    const total = this.state.list?.total ?? 0;
    if (total === 0) return;
    const next = Math.max(0, Math.min(total - 1, i));
    if (next === this.state.focusIndex) return;
    this.state.focusIndex = next;
    this.scrollToFocus(animate);
    this.host.focusChanged();
  }

  /**
   * From the toolbar into the list: back to the selected song, or (none) onto the first one.
   * Refused when the list is empty (nothing to go to).
   */
  enter(): void {
    const list = this.state.list;
    const total = list?.loaded ? list.total : 0;
    if (this.state.focusIndex < 0) {
      if (total === 0) {
        if (list?.loaded) refuse();
        return;
      }
      this.state.focusIndex = 0;
      this.scrollToFocus(true);
    }
    this.state.zone = "grid";
    this.host.focusChanged();
  }

  /** Whole rows in view (Page Up/Down). */
  visibleRows(): number {
    return Math.max(1, Math.floor(this.scroller.clientHeight / (this.tileH + this.gap)));
  }

  // --- scrolling --------------------------------------------------------------------------

  private rowH(): number {
    return this.tileH + this.gap;
  }

  /** Top of the tile at `index` in scroll coordinates (the scroller has padding). */
  private rowY(index: number): number {
    return this.inner.offsetTop + Math.floor(index / this.cols) * this.rowH();
  }

  private maxTop(): number {
    return Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
  }

  /** Smallest move from `base` that shows the focused row with a little context. */
  private restTop(base: number, index = this.state.focusIndex): number {
    if (index < 0) return base;
    const view = this.scroller.clientHeight;
    const y = this.rowY(index);
    const m = Math.min(this.rowH() * 0.3, Math.max(0, (view - this.tileH) / 2));
    let t = base;
    if (y - m < t) t = y - m;
    else if (y + this.tileH + m > t + view) t = y + this.tileH + m - view;
    return clamp(t, 0, this.maxTop());
  }

  /**
   * The focused tile must always be fully visible, whatever is animating (with room for
   * its focus ring when the view is tall enough).
   */
  private clampToFocus(top: number): number {
    if (this.state.focusIndex < 0) return clamp(top, 0, this.maxTop());
    const view = this.scroller.clientHeight;
    const y = this.rowY(this.state.focusIndex);
    const ring = Math.min(this.inner.offsetTop, Math.max(0, (view - this.tileH) / 2));
    const lo = y + this.tileH + ring - view;
    const hi = y - ring;
    return clamp(lo > hi ? y : clamp(top, lo, hi), 0, this.maxTop());
  }

  scrollToFocus(animate: boolean): void {
    if (!this.tileW) return;
    const base = this.scrollAnim ? this.scrollAnim.to : this.scroller.scrollTop;
    const to = this.restTop(base);
    if (!animate) {
      this.scrollAnim = null;
      this.scroller.scrollTop = to;
      return;
    }
    if (Math.abs(to - this.scroller.scrollTop) < 0.5) {
      this.scrollAnim = null;
      return;
    }
    this.scrollAnim = { from: this.scroller.scrollTop, to, t0: performance.now(), dur: STEP_SCROLL_MS };
    this.startTicking();
  }

  private startTicking(): void {
    if (this.ticking) return;
    this.ticking = true;
    requestAnimationFrame(this.tick);
  }

  /** One animation frame: advance hold/shuffle/scroll, keep the focus in view, render. */
  private tick = (now: number): void => {
    this.ticking = false;
    if (!this.state.mounted || !this.tileW) return;
    const cur = this.scroller.scrollTop;
    let top = cur;
    let clampFocus = true;
    if (this.shuffle) {
      top = this.shuffleStep(now, cur);
      clampFocus = false; // the focus lands with the view
    } else if (this.hold) {
      top = this.holdStep(now, cur);
    } else if (this.scrollAnim) {
      const a = this.scrollAnim;
      const p = clamp((now - a.t0) / a.dur, 0, 1);
      top = a.from + (a.to - a.from) * easeOut(p);
      if (p >= 1) this.scrollAnim = null;
    }
    if (clampFocus) top = this.clampToFocus(top);
    if (Math.abs(top - cur) > 0.01) this.scroller.scrollTop = top;
    this.render();
    if (this.hold || this.shuffle || this.scrollAnim) this.startTicking();
  };

  /** A key-repeat event of ↑/↓: starts or continues a hold. */
  holdRepeat(dir: 1 | -1): void {
    const now = performance.now();
    const h0 = this.hold;
    if (h0 && h0.dir === dir) {
      const iv = now - h0.lastRepeat;
      if (iv > 5 && iv < 200) h0.interval = h0.interval * 0.8 + iv * 0.2;
      h0.lastRepeat = now;
      return;
    }
    this.endShuffle(true);
    this.scrollAnim = null;
    this.hold = {
      dir,
      x: Math.floor(this.state.focusIndex / this.cols),
      col: this.state.focusIndex % this.cols,
      t0: now,
      lastFrame: 0,
      lastRepeat: now,
      interval: 33,
      offset0: null,
    };
    this.startTicking();
  }

  private holdStep(now: number, cur: number): number {
    const hd = this.hold!;
    if (performance.now() - hd.lastRepeat > Math.max(HOLD_TIMEOUT_MS, hd.interval * 4)) {
      this.endHold();
      return this.scrollAnim ? cur : this.restTop(cur);
    }
    const total = this.state.list?.total ?? 0;
    const lastRow = Math.max(0, Math.floor((total - 1) / this.cols));
    const dt = hd.lastFrame ? Math.min(50, now - hd.lastFrame) : 0;
    hd.lastFrame = now;
    // One row per key repeat (the keyboard's rate), then faster the longer it is held.
    const held = now - hd.t0;
    const accel = 1 + (HOLD_ACCEL_MAX - 1) * clamp((held - HOLD_ACCEL_AFTER_MS) / HOLD_ACCEL_RAMP_MS, 0, 1);
    hd.x = clamp(hd.x + (hd.dir * accel * dt) / hd.interval, 0, lastRow);
    const row = hd.dir > 0 ? Math.floor(hd.x + 1e-6) : Math.ceil(hd.x - 1e-6);
    const idx = Math.min(total - 1, row * this.cols + hd.col);
    if (idx !== this.state.focusIndex && idx >= 0) {
      this.state.focusIndex = idx;
      this.host.focusChanged();
    }
    // The view follows x continuously with the focused row centred (it is within one row
    // of x: behind it going down, ahead of it going up).
    const rowH = this.rowH();
    const view = this.scroller.clientHeight;
    const c = (view / rowH - this.tileH / rowH) / 2 + (hd.dir > 0 ? 0.5 : -0.5);
    let top = this.inner.offsetTop + (hd.x - c) * rowH;
    if (hd.offset0 === null) hd.offset0 = cur - top;
    const k = clamp(1 - held / 250, 0, 1);
    top += hd.offset0 * k * k * (3 - 2 * k);
    return clamp(top, 0, this.maxTop());
  }

  endHold(): void {
    if (!this.hold) return;
    this.hold = null;
    this.host.holdEnded();
    this.loadPendingCovers();
    this.scrollToFocus(true);
  }

  private loadPendingCovers(): void {
    this.inner.querySelectorAll<HTMLImageElement>("img[data-src]").forEach((img) => {
      img.src = img.dataset.src!;
      delete img.dataset.src;
    });
  }

  // --- random song ------------------------------------------------------------------------

  /** Starts the shuffle motion towards the picked song at `target`. */
  startShuffle(target: number): void {
    this.shuffle = { target, t0: performance.now(), nextHop: 0, hop: null, from: null, to: 0 };
    this.startTicking();
  }

  /** Shuffle motion: the highlight hops over tiles in view, then the view travels to the pick. */
  private shuffleStep(now: number, cur: number): number {
    const sh = this.shuffle!;
    const e = now - sh.t0;
    if (e < SHUFFLE_HOP_MS) {
      if (now >= sh.nextHop) {
        const view = this.scroller.clientHeight;
        const inView = [...this.tiles.entries()].filter(([i, el]) => {
          const y = this.rowY(i) - cur;
          return el !== sh.hop && y > -this.tileH * 0.5 && y < view - this.tileH * 0.5;
        });
        const next = inView[Math.floor(Math.random() * inView.length)]?.[1] ?? null;
        sh.hop?.classList.remove("shuffle-hop");
        next?.classList.add("shuffle-hop");
        sh.hop = next;
        sh.nextHop = now + SHUFFLE_HOP_EVERY_MS;
      }
      return cur;
    }
    if (sh.from === null) {
      sh.hop?.classList.remove("shuffle-hop");
      sh.hop = null;
      sh.from = cur;
      // Land with the pick in the middle of the view.
      const view = this.scroller.clientHeight;
      const y = this.rowY(sh.target);
      sh.to = clamp(y - (view - this.tileH) / 2, 0, this.maxTop());
    }
    const p = clamp((e - SHUFFLE_HOP_MS) / SHUFFLE_TRAVEL_MS, 0, 1);
    const top = sh.from + (sh.to - sh.from) * easeInOut(p);
    if (p >= 1) {
      this.scroller.scrollTop = top;
      this.endShuffle(true);
    }
    return top;
  }

  /** Ends the shuffle; `land`: focus the picked song now. */
  endShuffle(land: boolean): void {
    const sh = this.shuffle;
    if (!sh) return;
    this.shuffle = null;
    sh.hop?.classList.remove("shuffle-hop");
    if (!land || !this.state.list) {
      // A shuffle started from the search field (nothing selected) that does not land:
      // back to the toolbar rather than a grid without a selected song.
      if (this.state.focusIndex < 0 && this.state.zone === "grid") {
        this.state.zone = "toolbar";
        this.host.zoneChanged();
      }
      return;
    }
    this.state.focusIndex = Math.min(sh.target, this.state.list.total - 1);
    this.scrollAnim = null;
    this.render();
    this.loadPendingCovers();
    const tile = this.tiles.get(this.state.focusIndex);
    tile?.classList.remove("landed");
    void tile?.offsetWidth;
    tile?.classList.add("landed");
    this.host.focusChanged();
  }
}
