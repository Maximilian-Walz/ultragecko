// Settings: sanitising, migration of retired keys, and the store (no save before a
// successful load, serialised saves where the last change wins, problems reported).
import assert from "node:assert/strict";
import { test } from "node:test";
import { avatarFromName } from "@ultragecko/pitch/gecko/avatar.ts";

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
  const s = sanitize({ avOffsetMs: 9999, previewVolume: -1, effects: "loud", queueSlots: -1, queueCountdownS: 7, mics: { a: { player: true, place: 2 }, b: { player: true, place: 2 }, c: { player: false, place: 0 }, d: { player: true, place: 9 } } });
  assert.equal(s.avOffsetMs, 500);
  assert.equal(s.previewVolume, 0);
  assert.equal(s.effects, defaults.effects);
  assert.equal(s.queueSlots, 0);
  assert.equal(s.queueCountdownS, 25);
  // The old fixed number only stays when somebody chose it.
  assert.equal(sanitize(migrate({ queueMaxPerGuest: 3 })).queueSlots, 0);
  assert.equal(sanitize(migrate({ queueMaxPerGuest: 5 })).queueSlots, 5);
  assert.deepEqual(Object.values(s.mics).map((m) => m.place), [2, null, null, null], "one player per gecko, players only");
});

test("updates: automatic by default; a check switched off in an older version stays off", () => {
  assert.equal(sanitize({}).updates, "auto");
  assert.equal(sanitize({ updates: "notify" }).updates, "notify");
  assert.equal(sanitize({ updates: "maybe" }).updates, "auto");
  assert.equal(sanitize(migrate({ checkForUpdates: false })).updates, "off");
  assert.equal(sanitize(migrate({ checkForUpdates: true })).updates, "auto");
  assert.equal(sanitize(migrate({ checkForUpdates: false, updates: "auto" })).updates, "auto");
  assert.ok(!("checkForUpdates" in migrate({ checkForUpdates: false })));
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

test("sanitize: phones are players unless switched off, inputs only when switched on", () => {
  const s = sanitize({
    mics: {
      "phone:abcdefgh": { label: "Anna" },
      "phone:12345678": { label: "Ben", player: false },
      "local:X#L": { label: "X", name: "A very long name indeed!!", difficulty: "insane" },
      "local:X#R": { label: "X", player: true, name: "Bo", difficulty: "hard" },
    },
  });
  assert.deepEqual(Object.values(s.mics).map((m) => m.player), [true, false, false, true]);
  assert.equal(s.mics["local:X#L"].name.length, 16);
  assert.equal(s.mics["local:X#L"].difficulty, "medium");
  assert.equal(s.mics["local:X#R"].difficulty, "hard");
});

test("migrate: player slots become players of their mics, keeping name, difficulty and latency", () => {
  const raw = {
    version: 1,
    players: 3,
    slots: [
      { name: "Ann", mic: "local:X#L", difficulty: "hard" },
      { name: "Bo", mic: "local:X#L", difficulty: "easy" },
      { name: "Cleo", mic: null, difficulty: "easy" },
      { name: "Dan", mic: "local:Y#mono", difficulty: "easy" },
    ],
    mics: { "local:X#L": { label: "X · Left", offsetMs: 42, calibration: null }, "local:Z#mono": { label: "Z", offsetMs: 7 } },
  };
  const m = migrate(raw);
  assert.ok(!("slots" in m) && !("players" in m));
  const s = sanitize(m);
  assert.deepEqual(s.mics["local:X#L"], { label: "X · Left", offsetMs: 42, calibration: null, player: true, place: null, name: "Ann", gecko: null, difficulty: "hard", cents: null }, "the first slot wins on a shared mic");
  assert.equal(s.mics["local:Z#mono"].player, false);
  assert.equal(s.mics["local:Z#mono"].offsetMs, 7);
  assert.equal(s.mics["local:Y#mono"], undefined, "a slot beyond the number of players was not in the game");
  assert.deepEqual(migrate(m), m, "migrating again changes nothing");
});

test("migrate: retired keys are dropped, unknown keys kept", () => {
  const raw: Record<string, unknown> = { future: 1, avOffsetMs: 20 };
  for (const k of RETIRED_KEYS) raw[k] = true;
  const m = migrate(raw);
  assert.deepEqual(m, { future: 1, avOffsetMs: 20 });
  assert.ok(RETIRED_KEYS.every((k) => k in raw), "the input is not changed");
});

test("setPlayer: names new local players, a phone keeps its own name", () => {
  settings.setPlayer("local:X#L", "X · Left", true);
  settings.setPlayer("local:X#R", "X · Right", true);
  settings.setPlayer("phone:abcdefgh", "Anna", true);
  assert.equal(settings.mic("local:X#L").name, "Player 1");
  assert.equal(settings.mic("local:X#R").name, "Player 2");
  assert.equal(settings.mic("phone:abcdefgh").name, "");
  settings.setPlayer("local:X#L", "X · Left", false);
  assert.equal(settings.mic("local:X#L").name, "Player 1", "the name is kept for next time");
});

test("setPlayer: never two local players with the same name", () => {
  const gecko = avatarFromName("somebody");
  settings.updateMic("local:Y#L", "Y", { name: "Player 2", gecko });
  settings.updateMic("local:Y#R", "Y", { name: "Mona" });
  settings.setPlayer("local:X#R", "X · Right", true);
  settings.updateMic("local:X#R", "X · Right", { name: "Player 2", gecko });
  settings.setPlayer("local:Y#L", "Y", true);
  settings.setPlayer("local:Y#R", "Y", true);
  const names = ["local:X#R", "local:Y#L", "local:Y#R"].map((k) => settings.mic(k).name);
  assert.equal(new Set(names).size, 3, names.join());
  assert.equal(names[0], "Player 2", "who is in keeps the name");
  assert.equal(names[2], "Mona", "a name nobody else has stays");
  assert.equal(settings.mic("local:Y#L").gecko, null, "nor the same gecko copied");
  assert.deepEqual(settings.mic("local:X#R").gecko, gecko);
  for (const k of ["local:X#R", "local:Y#L", "local:Y#R"]) settings.setPlayer(k, k, false);
});

test("setAlways: the first gecko nobody has, given back when switched off, nine at most", () => {
  assert.equal(settings.mic("local:new#L").player, false, "inputs are inactive until chosen");
  assert.equal(settings.mic("phone:new").player, true, "phones are active");
  const keys = [..."abcdefghij"].map((k) => `local:${k}#mono`);
  for (const k of keys) settings.setPlayer(k, k, true);
  assert.deepEqual(keys.map((k) => settings.setAlways(k, k, true)), [...Array(9).fill(true), false]);
  assert.deepEqual(keys.map((k) => settings.mic(k).place), [0, 1, 2, 3, 4, 5, 6, 7, 8, null]);
  assert.ok(settings.setAlways(keys[2], keys[2], true));
  assert.equal(settings.mic(keys[2]).place, 2, "again: keeps its gecko");
  settings.setPlayer(keys[1], keys[1], false);
  assert.equal(settings.mic(keys[1]).place, null);
  settings.setAlways(keys[9], keys[9], true);
  assert.equal(settings.mic(keys[9]).place, 1);
  settings.setAlways(keys[0], keys[0], false);
  assert.ok(settings.mic(keys[0]).player && settings.mic(keys[0]).place === null);
});

test("precise difficulty: a limit in cents per player, the level kept beside it", () => {
  const key = "local:cents#mono";
  settings.updateMic(key, key, { difficulty: "easy" });
  assert.deepEqual(settings.strictness(key), { difficulty: "easy", cents: null });
  settings.update({ preciseDifficulty: true });
  assert.deepEqual(settings.strictness(key), { difficulty: "easy", cents: 250 }, "starts at what the level comes to");
  settings.updateMic(key, key, { cents: 80 });
  assert.equal(settings.strictness(key).cents, 75, "steps of 25");
  settings.updateMic(key, key, { cents: 5 });
  assert.equal(settings.strictness(key).cents, 25);
  settings.update({ preciseDifficulty: false });
  assert.deepEqual(settings.strictness(key), { difficulty: "easy", cents: null });
  assert.equal(settings.mic(key).cents, 25, "kept for the next time");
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
