// Interface sounds: "can't do that" (`refuse()` in theme/ui-sounds.ts) replaces an input's
// usual sound, a held key refuses once, quick presses do not machine-gun, and blocks
// (singing, calibration) silence it like every other sound. Web Audio is faked: only what
// started is checked (`sfx.played`, the log the e2e tests read as `ugSfx`).
import assert from "node:assert/strict";
import { test } from "node:test";

let now = 1000;
Object.defineProperty(performance, "now", { value: () => now, configurable: true });

const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, cancelScheduledValues() {} });
const node = () => {
  const n = {
    gain: param(),
    frequency: param(),
    Q: param(),
    type: "",
    buffer: null,
    connect: (d: unknown) => d,
    disconnect() {},
    start() {},
    stop() {},
  };
  return n;
};
class FakeAudioContext {
  state = "running";
  currentTime = 0;
  sampleRate = 8000;
  destination = node();
  createGain = node;
  createOscillator = node;
  createBiquadFilter = node;
  createBufferSource = node;
  createBuffer = () => ({ getChannelData: () => new Float32Array(8) });
}
const g = globalThis as Record<string, unknown>;
g.AudioContext = FakeAudioContext;
g.window = globalThis;
g.addEventListener = () => {};
g.fetch = () => Promise.reject(new Error("offline"));

const { dispatch, setInputTarget } = await import("../src/input.ts");
const { screenInput } = await import("../src/screens/screen.ts");
const { sfx } = await import("../src/theme/sfx.ts");
const { installUiSounds, refuse } = await import("../src/theme/ui-sounds.ts");
const { settings } = await import("../src/settings.ts");

assert.equal(settings.value.uiSounds, "subtle");

/** A screen whose ↓ moves and whose Enter is refused (an unplayable song). */
const screen = {
  el: {} as HTMLElement,
  mount() {},
  unmount() {},
  handleInput(e: { action?: string }) {
    if (e.action === "confirm") refuse();
    return e.action === "down" || e.action === "confirm";
  },
};
installUiSounds(() => screen);
setInputTarget(screenInput(screen));

function sounds(fn: () => void): string[] {
  const n = sfx.playedCount;
  fn();
  return sfx.played.slice(sfx.played.length - (sfx.playedCount - n));
}
const key = (action: string, repeat = false) => dispatch({ action: action as "down", fine: false, repeat });

test("a refused input sounds 'deny' instead of its usual sound", () => {
  now += 5000;
  assert.deepEqual(sounds(() => key("down")), ["move"]);
  now += 1000;
  assert.deepEqual(sounds(() => key("confirm")), ["deny"]);
});

test("a held key refuses once; a fresh press after a pause refuses again", () => {
  now += 5000;
  const held = sounds(() => {
    key("confirm");
    for (let i = 0; i < 30; i++) {
      now += i === 0 ? 500 : 33; // key repeat: a first delay, then ~30 per second
      key("confirm", true);
    }
  });
  assert.deepEqual(held, ["deny"]);
  now += 1000;
  assert.deepEqual(sounds(() => key("confirm")), ["deny"]);
});

test("presses closer than the minimum gap sound once (no machine gun)", () => {
  now += 5000;
  const mashed = sounds(() => {
    for (let i = 0; i < 6; i++) {
      key("confirm");
      now += 60;
    }
  });
  assert.deepEqual(mashed, ["deny"]);
  now += 250;
  assert.deepEqual(sounds(() => key("confirm")), ["deny"]);
});

test("a refusal outside an input (an answer arriving later) just plays", () => {
  now += 5000;
  assert.deepEqual(sounds(() => refuse()), ["deny"]);
});

test("blocked (singing, calibration): no refusal sound, and the input stays silent", () => {
  now += 5000;
  sfx.block("sing", true);
  try {
    assert.deepEqual(sounds(() => key("confirm")), []);
    now += 1000;
    assert.deepEqual(sounds(() => refuse()), []);
  } finally {
    sfx.block("sing", false);
  }
  now += 1000;
  assert.deepEqual(sounds(() => key("confirm")), ["deny"]);
});

test("Interface sounds Off: nothing", () => {
  now += 5000;
  const s = settings.value as { uiSounds: string };
  s.uiSounds = "off";
  try {
    assert.deepEqual(sounds(() => key("confirm")), []);
  } finally {
    s.uiSounds = "subtle";
  }
});
