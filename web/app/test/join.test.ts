// The opt-in before a song: its countdown, and the game's side of the line-up.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lineup, LineupPlayer, QueueView } from "@ultragecko/pitch/queue.ts";
import type { Player } from "../src/mics/types.ts";
import type { QueueClient } from "../src/queue/client.ts";
import { FULL_S, JOIN_S, JoinCountdown } from "../src/queue/countdown.ts";
import { isJoinKey, JoinSession, playerOfKey } from "../src/queue/join-session.ts";
import { createPlayers } from "../src/sing/players.ts";

function ticks(c: JoinCountdown, n: number): boolean {
  let done = false;
  for (let i = 0; i < n; i++) done = c.tick();
  return done;
}

test("countdown after auto-advance: waits for the first singer, restarts with each join, 5 s when full", () => {
  const c = new JoinCountdown(true);
  c.update([], false);
  assert.equal(c.remaining, null);
  c.update(["a"], false);
  assert.equal(c.remaining, JOIN_S);
  ticks(c, 6);
  c.update(["a"], false);
  assert.equal(c.remaining, JOIN_S - 6, "nothing new: keeps counting");
  c.update(["a", "b"], false);
  assert.equal(c.remaining, JOIN_S);
  c.update(["b"], false);
  assert.equal(c.remaining, JOIN_S, "leaving does not restart it");
  c.update(["b", "c"], true);
  assert.equal(c.remaining, FULL_S);
  assert.equal(ticks(c, FULL_S - 1), false);
  assert.equal(c.tick(), true);
});

test("countdown: full with less than 5 s left stays lower; not full any more goes back to 15 s; empty waits", () => {
  const c = new JoinCountdown(true);
  c.update(["a"], false);
  ticks(c, JOIN_S - 3);
  c.update(["a"], true); // the others disconnected
  assert.equal(c.remaining, 3);
  c.update(["a"], false); // someone connected
  assert.equal(c.remaining, JOIN_S);
  c.update([], false);
  assert.equal(c.remaining, null);
  c.update(["b"], false);
  assert.equal(c.remaining, JOIN_S);
});

test("countdown of a song picked by hand: only while full", () => {
  const c = new JoinCountdown(false);
  c.update(["a"], false);
  assert.equal(c.remaining, null);
  c.update(["a", "b"], true);
  assert.equal(c.remaining, FULL_S);
  c.update(["a"], false);
  assert.equal(c.remaining, null);
  c.update(["a", "b"], true);
  assert.equal(c.remaining, FULL_S);
});

test("countdown: cancelled for good, even when full later; nothing to cancel while not counting", () => {
  const c = new JoinCountdown(true);
  assert.equal(c.cancel(), false);
  c.update(["a"], false);
  assert.equal(c.cancel(), true);
  c.update(["a", "b"], true);
  assert.equal(c.remaining, null);
  assert.equal(c.tick(), false);
  assert.equal(c.cancel(), false);
});

const player = (key: string, connected = true): Player => ({ key, kind: "local", name: key.toUpperCase(), difficulty: "easy", connected, place: null });

/** A client whose server is `lineup`: joins take the first free place. */
function fake(players: Player[]) {
  const listeners = new Set<() => void>();
  const micListeners = new Set<() => void>();
  const lineup: Lineup = { id: 7, song: { id: "s" } as Lineup["song"], entry_id: null, places: [null, null, null, null], slots: [0, 1, 2], full: false, can_join: false, voices: [] };
  const state = { players, sent: [] as LineupPlayer[][], closed: 0, view: { lineup } as QueueView };
  const client = {
    get view() {
      return state.view;
    },
    subscribe: (fn: () => void) => (listeners.add(fn), fn(), () => listeners.delete(fn)),
    openLineup: async (_s: string, _e: number | undefined, p: LineupPlayer[]) => void state.sent.push(p),
    lineupPlayers: async (p: LineupPlayer[]) => void state.sent.push(p),
    closeLineup: async () => void state.closed++,
    join: async (_id: number, key: string, join: boolean) => {
      const i = lineup.places.findIndex((p) => (join ? !p : p?.mic_key === key));
      lineup.places[i] = join ? { name: key, connected: true, mine: false, waiting: false, mic_key: key } : null;
      for (const fn of listeners) fn();
    },
  };
  const mics = { players: () => state.players, onChange: (fn: () => void) => (micListeners.add(fn), () => void micListeners.delete(fn)) };
  const setPlayers = (p: Player[]) => {
    state.players = p;
    for (const fn of micListeners) fn();
  };
  return { state, lineup, setPlayers, session: (onChange = () => {}) => new JoinSession(client as unknown as QueueClient, mics as never, "s", undefined, onChange) };
}

test("session: number keys join and leave; singers come in gecko order", async () => {
  const f = fake([player("a"), player("b"), player("off", false), player("c")]);
  const s = f.session();
  assert.deepEqual(s.players().map((p) => [p.number, p.key]), [[1, "a"], [2, "b"], [3, "c"]], "only connected players are offered");
  assert.equal(s.toggle(playerOfKey(s.players(), "2")), "joined");
  assert.ok(s.busy);
  await s.settled();
  assert.ok(!s.busy);
  s.toggle(playerOfKey(s.players(), "1"));
  await s.settled();
  assert.deepEqual(s.singers().map((x) => [x.slot, x.key]), [[0, "b"], [1, "a"]]);
  assert.equal(s.toggle(playerOfKey(s.players(), "2")), "left");
  await s.settled();
  assert.deepEqual(s.singers().map((x) => [x.slot, x.key]), [[1, "a"]], "the others keep their gecko");
  assert.equal(s.toggle(playerOfKey(s.players(), "9")), null);
  assert.ok(isJoinKey("1") && !isJoinKey("0") && !isJoinKey("a") && !isJoinKey(undefined));
});

test("session: a key pressed twice before the server answers joins and leaves", async () => {
  const f = fake([player("a"), player("b")]);
  const s = f.session();
  assert.equal(s.toggle(s.players()[0]), "joined");
  // The fake answers at once; a real answer comes later, with the old view until then.
  f.lineup.places[0] = null;
  assert.equal(s.toggle(s.players()[0]), "left");
  assert.equal(s.toggle(s.players()[0]), "joined");
  await s.settled();
  assert.ok(!s.busy);
  assert.equal(s.toggle(s.players()[0]), "left", "from the answer again");
});

test("session: numbers never move to somebody else; the server hears of changes once", () => {
  const f = fake([player("a"), player("b")]);
  let changes = 0;
  const s = f.session(() => changes++);
  assert.equal(changes, 0, "quiet while being made");
  s.players();
  f.setPlayers([player("a", false), player("b"), player("c")]);
  assert.deepEqual(s.players().map((p) => [p.number, p.key, p.connected]), [[1, "a", false], [2, "b", true], [3, "c", true]]);
  assert.equal(s.toggle(s.players()[0]), null, "not connected");
  f.setPlayers([player("a", false), player("b"), player("c")]);
  assert.equal(f.state.sent.length, 2);
  s.dispose(true);
  s.dispose(true);
  assert.equal(f.state.closed, 1);
  f.setPlayers([]);
  assert.equal(f.state.sent.length, 2, "nothing after the end");
});

test("session: a line-up for another song is not this one's", () => {
  const f = fake([player("a")]);
  f.lineup.song = { id: "other" } as Lineup["song"];
  const s = f.session();
  assert.equal(s.lineup, null);
  assert.equal(s.toggle(s.players()[0]), null);
  assert.deepEqual(s.singers(), []);
});

test("session: who queued the song is in, and there after the first press", async () => {
  const f = fake([player("a"), player("b")]);
  f.lineup.places[0] = { name: "A", connected: true, mine: false, waiting: true, mic_key: "a", part: 1 };
  const s = f.session();
  assert.deepEqual(s.ready(), []);
  assert.equal(s.singers()[0].part, 1, "sings also without saying so");
  assert.equal(s.toggle(s.players()[0]), "joined");
});

test("duet parts: what was chosen on a phone stays, the others fill up the voices", () => {
  const singer = (slot: number, part: number | null = null) => ({ slot, key: null, name: `P${slot}`, difficulty: "medium" as const, part });
  const tracks = (...parts: (number | null)[]) => createPlayers(parts.map((p, i) => singer(i, p)), 2).map((p) => p.track);
  assert.deepEqual(tracks(null, null, null), [0, 1, 0]);
  assert.deepEqual(tracks(null, 0, null, null), [1, 0, 0, 1]);
  assert.deepEqual(tracks(7, 1), [0, 1], "a voice the song does not have");
});
