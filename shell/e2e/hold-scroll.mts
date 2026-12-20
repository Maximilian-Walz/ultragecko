/**
 * Holding an arrow key in song select: sends real key-repeat events (keydown with
 * `repeat: true`, 500 ms initial delay then 30 Hz, like a typical OS keyboard) and checks
 * after every painted frame that the focused tile lies inside the grid's viewport.
 * Shared by smoke.mts (real library) and scale.mts (generated 5000-song library).
 */
import type { Page } from "playwright-core";

export interface HoldResult {
  key: string;
  heldMs: number;
  frames: number;
  /** Frames where the focused tile was (partly) outside the viewport or not in the DOM. */
  outside: number;
  /** Largest distance (px) of the focused tile outside the viewport. */
  worstPx: number;
  focusFrom: number;
  focusTo: number;
  repeats: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  over25: number;
  /** Focus index when the key was released vs. when the view settled. */
  settled: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Holds `key` for `ms` (after the initial delay) and samples every frame. */
export async function holdKey(page: Page, key: string, ms: number, rateHz = 30): Promise<HoldResult> {
  await page.evaluate(`(() => {
    const s = window.ugApp.select;
    const st = window.__hold = { frames: [], samples: [], last: 0, run: true, focus0: s.focusIndex };
    const sample = () => {
      const sc = document.querySelector('.grid-scroller');
      const r = sc.getBoundingClientRect();
      const tile = document.querySelector('.tile[data-i="' + s.focusIndex + '"]');
      let out = 0, missing = false;
      if (tile) {
        const t = tile.getBoundingClientRect();
        out = Math.max(0, r.top - t.top, t.bottom - r.bottom);
      } else {
        // Not in the DOM (virtualised away): use the geometry.
        missing = true;
        const rowH = s.tileH + s.gap;
        const y = document.querySelector('.grid-inner').offsetTop + Math.floor(s.focusIndex / s.cols) * rowH - sc.scrollTop;
        out = Math.max(0, -y, y + s.tileH - sc.clientHeight, 1);
      }
      st.samples.push({ out, missing, focus: s.focusIndex });
    };
    const f = (t) => {
      if (!st.run) return;
      if (st.last) st.frames.push(t - st.last);
      st.last = t;
      // After this frame's rAF callbacks (and paint): what the user sees.
      setTimeout(sample, 0);
      requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  })()`);
  await page.keyboard.down(key);
  await sleep(500);
  const t0 = Date.now();
  let repeats = 0;
  const step = 1000 / rateHz;
  while (Date.now() - t0 < ms) {
    await page.keyboard.down(key); // already down: playwright sends it as an auto-repeat
    repeats++;
    const next = t0 + (repeats + 1) * step;
    await sleep(Math.max(0, next - Date.now()));
  }
  await page.keyboard.up(key);
  await sleep(800);
  const r = (await page.evaluate(`(() => {
    const st = window.__hold; st.run = false;
    const a = st.frames.slice(1).sort((x, y) => x - y);
    const q = (p) => +(a[Math.min(a.length - 1, Math.floor(p * a.length))] ?? 0).toFixed(2);
    const bad = st.samples.filter((x) => x.out > 1);
    const s = window.ugApp.select;
    return { frames: a.length, outside: bad.length, worstPx: Math.round(Math.max(0, ...st.samples.map((x) => x.out))),
      focusFrom: st.focus0, focusTo: s.focusIndex,
      p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1), over25: a.filter((x) => x > 25).length,
      settled: st.samples.length > 0 && st.samples[st.samples.length - 1].out <= 1 };
  })()`)) as Omit<HoldResult, "key" | "heldMs" | "repeats">;
  return { key, heldMs: ms, repeats, ...r };
}
