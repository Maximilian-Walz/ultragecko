// Small pure pieces: the preview/replay start, the line-quality mapping shared by the sing
// screen's overview and the results strip, phone pruning, and queue command ordering.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SongSummary } from "../src/api.ts";
import { phonesToForget } from "../src/mics/phones.ts";
import { QueueClient } from "../src/queue/client.ts";
import { previewStartMs } from "../src/select/preview.ts";
import { lineInks, qualityStep, STEP_FILL } from "../src/sing/overview.ts";

test("preview start: #PREVIEWSTART (or medley/chorus) from the server, else 40 % of the sung part, else 30 s", () => {
  const s = (preview_start_ms: number | null, notes_end_ms: number | null) => ({ preview_start_ms, notes_end_ms }) as SongSummary;
  assert.equal(previewStartMs(s(12_000, 200_000)), 12_000);
  assert.equal(previewStartMs(s(0, 200_000)), 0);
  assert.equal(previewStartMs(s(null, 200_000)), 80_000);
  assert.equal(previewStartMs(s(null, null)), 30_000);
});

test("line quality: thresholds and fills (sing overview and results strip)", () => {
  assert.deepEqual([0, 0.34, 0.35, 0.64, 0.65, 0.89, 0.9, 1].map(qualityStep), [0, 0, 1, 1, 2, 2, 3, 3]);
  for (let i = 1; i < STEP_FILL.length; i++) assert.ok(STEP_FILL[i] > STEP_FILL[i - 1]);
  assert.equal(STEP_FILL[3], 1);
  const ink = lineInks("#ff0000");
  assert.equal(ink.base, "rgba(255,0,0,0.14)");
  assert.equal(ink.steps.length, 4);
  assert.equal(ink.steps[3], "rgb(255,89,89)");
});

test("phones: forget long-gone ones unless assigned; cap the list", () => {
  const now = 1_000_000;
  const phones = [
    { key: "a", goneAt: null },
    { key: "b", goneAt: now - 20 * 60_000 },
    { key: "c", goneAt: now - 20 * 60_000 },
    { key: "d", goneAt: now - 60_000 },
  ];
  assert.deepEqual(phonesToForget(phones, new Set(["c"]), now).sort(), ["b"]);
  // Cap 2: the longest-gone unassigned go first; connected and assigned ones stay.
  assert.deepEqual(phonesToForget(phones, new Set(["c"]), now, 60 * 60_000, 2).sort(), ["b", "d"]);
  assert.deepEqual(phonesToForget([{ key: "x", goneAt: null }, { key: "y", goneAt: null }], new Set(), now, 0, 1), []);
});

test("queue: commands reach the server one at a time, in order", async () => {
  const log: string[] = [];
  const delays: Record<string, number> = { POST: 40, DELETE: 0 };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const m = init?.method ?? "GET";
    log.push(`start ${m} ${url}`);
    await new Promise((r) => setTimeout(r, delays[m] ?? 0));
    log.push(`end ${m}`);
    return m === "DELETE" ? Response.json({ revision: 1, config: {}, now_playing: null, entries: [] }) : new Response(null, { status: 204 });
  }) as typeof fetch;
  const q = new QueueClient();
  // A quit right after a start (Esc while loading): the DELETE must not overtake the POST.
  await Promise.all([q.playing("song"), q.stopped(false)]);
  assert.deepEqual(log, ["start POST /api/v1/queue/playing", "end POST", "start DELETE /api/v1/queue/playing", "end DELETE"]);
  assert.equal(q.view?.now_playing, null);
});

test("queue: a failed command does not block the next", async () => {
  let n = 0;
  globalThis.fetch = (async () => (n++ === 0 ? new Response(JSON.stringify({ error: { code: "x", message: "nope" } }), { status: 409 }) : new Response(null, { status: 204 }))) as typeof fetch;
  const q = new QueueClient();
  await assert.rejects(q.playing("a"), /nope/);
  await q.playing("b");
  assert.equal(n, 2);
});
