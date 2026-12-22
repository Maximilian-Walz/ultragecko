// Settings: sanitising, migration of retired keys, and the store (no save before a
// successful load, serialised saves where the last change wins, problems reported).
import assert from "node:assert/strict";
import { test } from "node:test";

(globalThis as { window?: unknown }).window = globalThis;

type Call = { method: string; body: unknown };
const calls: Call[] = [];
let getResult: () => Promise<Response> = () => Promise.resolve(Response.json({}));
let putDelay = 0;
let putFails = false;
globalThis.fetch = (async (_url: string, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  if (method === "GET") return getResult();
  const body = JSON.parse(String(init!.body));
  calls.push({ method, body });
  await new Promise((r) => setTimeout(r, putDelay));
  return putFails ? new Response("no", { status: 500 }) : new Response(null, { status: 204 });
}) as typeof fetch;

const { defaults, migrate, sanitize, settings, RETIRED_KEYS } = await import("../src/settings.ts");

test("sanitize: defaults for missing or invalid values, clamps ranges", () => {
  assert.deepEqual(sanitize({}), defaults);
  const s = sanitize({ avOffsetMs: 9999, players: 7.4, previewVolume: -1, effects: "loud", queueMaxPerGuest: 0, slots: [{ name: "A very long name indeed!!", mic: "", difficulty: "insane" }] });
  assert.equal(s.avOffsetMs, 500);
  assert.equal(s.players, 4);
  assert.equal(s.previewVolume, 0);
  assert.equal(s.effects, defaults.effects);
  assert.equal(s.queueMaxPerGuest, 1);
  assert.equal(s.slots.length, 4);
  assert.equal(s.slots[0].name.length, 16);
  assert.equal(s.slots[0].mic, null);
  assert.equal(s.slots[0].difficulty, "medium");
});

test("sanitize: update check on by default, off only when switched off", () => {
  assert.equal(sanitize({}).checkForUpdates, true);
  assert.equal(sanitize({ checkForUpdates: false }).checkForUpdates, false);
  assert.equal(sanitize({ checkForUpdates: "no" }).checkForUpdates, true);
});

test("sanitize: pitch dot on by default, off only when switched off", () => {
  assert.equal(sanitize({}).pitchDot, true);
  assert.equal(sanitize({ pitchDot: false }).pitchDot, false);
  assert.equal(sanitize({ pitchDot: 0 }).pitchDot, true);
});

test("sanitize: mic settings and channels", () => {
  const s = sanitize({
    mics: { "local:X#L": { label: "X", offsetMs: 5000, calibration: { offsetMs: 12, spreadMs: "x" } }, bad: 3 },
    micChannels: { X: "both", Y: "middle" },
  });
  assert.deepEqual(Object.keys(s.mics), ["local:X#L"]);
  assert.equal(s.mics["local:X#L"].offsetMs, 1000);
  assert.equal(s.mics["local:X#L"].calibration!.offsetMs, 12);
  assert.equal(s.mics["local:X#L"].calibration!.spreadMs, 0);
  assert.deepEqual(s.micChannels, { X: "both" });
});

test("migrate: retired keys are dropped, unknown keys kept", () => {
  const raw: Record<string, unknown> = { future: 1, avOffsetMs: 20 };
  for (const k of RETIRED_KEYS) raw[k] = true;
  const m = migrate(raw);
  assert.deepEqual(m, { future: 1, avOffsetMs: 20 });
  assert.ok(RETIRED_KEYS.every((k) => k in raw), "the input is not changed");
});

test("store: a failed load blocks saving and reports a problem; a retry that works allows it", async () => {
  const problems: (string | null)[] = [];
  settings.onProblem((p) => problems.push(p ? p.kind : null));
  getResult = () => Promise.reject(new TypeError("offline"));
  await settings.load();
  assert.ok(settings.loadError);
  assert.equal(settings.problem?.kind, "load");
  settings.update({ avOffsetMs: 40 });
  await settings.flush();
  assert.equal(calls.length, 0, "defaults must never overwrite the stored file");

  getResult = () => Promise.resolve(Response.json({ avOffsetMs: 100, keep: "me", atmosphere: "x" }));
  await settings.load();
  assert.equal(settings.problem, null);
  assert.equal(settings.value.avOffsetMs, 100, "the stored file wins over changes made meanwhile");
  settings.update({ avOffsetMs: 50 });
  await settings.flush();
  assert.equal(calls.length, 1);
  const body = calls[0].body as Record<string, unknown>;
  assert.equal(body.avOffsetMs, 50);
  assert.equal(body.keep, "me", "unknown keys are kept");
  assert.ok(!("atmosphere" in body), "retired keys are dropped");
  assert.deepEqual(problems, ["load", null]);
});

test("store: saves are serialised and the last change wins", async () => {
  calls.length = 0;
  putDelay = 30;
  settings.update({ avOffsetMs: 1 });
  const first = settings.flush();
  settings.update({ avOffsetMs: 2 });
  const second = settings.flush();
  settings.update({ avOffsetMs: 3 });
  await Promise.all([first, second, settings.flush()]);
  putDelay = 0;
  assert.ok(calls.length >= 1 && calls.length <= 2, `${calls.length} PUTs`);
  assert.equal((calls[calls.length - 1].body as { avOffsetMs: number }).avOffsetMs, 3);
});

test("store: a failed save is reported and retried", async () => {
  calls.length = 0;
  putFails = true;
  settings.update({ avOffsetMs: 7 });
  await settings.flush();
  assert.equal(settings.problem?.kind, "save");
  putFails = false;
  settings.problem!.retry();
  await settings.flush();
  assert.equal(settings.problem, null);
  assert.equal((calls[calls.length - 1].body as { avOffsetMs: number }).avOffsetMs, 7);
});
