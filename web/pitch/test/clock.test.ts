// NTP-style clock sync (clock.ts): offset and round trip from the fastest sample of a round.
import assert from "node:assert/strict";
import { test } from "node:test";
import { averageOffset, ClockSync, combineRounds, type SyncResult } from "../src/clock.ts";

/** A fake host whose clock is `offset` ms ahead; each ping's trip takes the given delays. */
function run(offset: number, trips: [number, number][], samples = trips.length) {
  let now = 1000;
  const pending: { id: number; t0: number }[] = [];
  const sync = new ClockSync({
    sendPing: (id, t0) => (pending.push({ id, t0 }), true),
    now: () => now,
    samplesPerRound: samples,
    sampleSpacingMs: 0,
    resyncIntervalMs: 1e9,
  });
  return { sync, pending, deliver: () => {
    pending.forEach((p, i) => {
      const [up, down] = trips[i];
      const t1 = p.t0 + up + offset;
      now = p.t0 + up + 1 + down; // 1 ms on the server
      sync.onPong({ type: "pong", id: p.id, t0: p.t0, t1, t2: t1 + 1 });
    });
  } };
}

test("offset and rtt from the fastest round trip", async () => {
  const r = run(5000, [[30, 30], [2, 2], [10, 40]]);
  let synced: { rttMs: number; offsetMs: number } | null = null;
  const sync = r.sync;
  // onSync through current.
  sync.start();
  await new Promise((res) => setTimeout(res, 5));
  r.deliver();
  synced = sync.current;
  sync.stop();
  assert.ok(synced);
  assert.equal(synced.rttMs, 4);
  assert.equal(synced.offsetMs, 5000);
});

test("asymmetric delays bias the offset by half the difference", async () => {
  const r = run(-200, [[10, 30]]);
  r.sync.start();
  await new Promise((res) => setTimeout(res, 5));
  r.deliver();
  const c = r.sync.current!;
  r.sync.stop();
  assert.equal(c.rttMs, 40);
  assert.equal(c.offsetMs, -200 - 10);
});

test("toHost before and after a sync; stop forgets", async () => {
  const r = run(100, [[1, 1]]);
  assert.equal(r.sync.toHost(5), null);
  r.sync.start();
  await new Promise((res) => setTimeout(res, 5));
  r.deliver();
  assert.equal(r.sync.toHost(5), 105);
  r.sync.stop();
  assert.equal(r.sync.current, null);
});

test("pongs of another round or unknown ids are ignored", () => {
  const sync = new ClockSync({ sendPing: () => true, now: () => 0 });
  sync.onPong({ type: "pong", id: 99, t0: 0, t1: 0, t2: 0 });
  assert.equal(sync.current, null);
});

test("placeholder initials skip leading articles; hue is stable", async () => {
  const { hueOf, initials } = await import("../src/placeholder.ts");
  assert.equal(initials("The Velvet Axolotls", "Basking Lamp"), "VB");
  assert.equal(initials("  die Ärzte", "la Bamba"), "ÄB");
  assert.equal(initials("", ""), "♪");
  assert.equal(hueOf("ab"), hueOf("ab"));
  assert.ok(hueOf("x") >= 0 && hueOf("x") < 360);
});

test("rounds are averaged: one disturbed round hardly moves the offset", () => {
  let rounds: SyncResult[] = [];
  for (const offsetMs of [100, 102, 98, 101, 99]) rounds = combineRounds(rounds, { rttMs: 10, offsetMs });
  const before = averageOffset(rounds);
  rounds = combineRounds(rounds, { rttMs: 60, offsetMs: 125 });
  assert.ok(Math.abs(before - 100) < 0.5 && Math.abs(averageOffset(rounds) - before) < 0.5, String(averageOffset(rounds)));
});

test("a clock jump is followed at once", () => {
  let rounds: SyncResult[] = [];
  for (let i = 0; i < 6; i++) rounds = combineRounds(rounds, { rttMs: 10, offsetMs: 100 });
  rounds = combineRounds(rounds, { rttMs: 10, offsetMs: 5100 });
  assert.equal(averageOffset(rounds), 5100);
});
