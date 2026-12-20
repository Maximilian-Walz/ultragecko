# @ultragecko/game-wasm

Song parsing and scoring for the game UI: a wasm-bindgen build of
`crates/game-wasm` (which wraps `ultragecko_core::song` and
`ultragecko_core::scoring`). Output: `pkg/game.js` (ES module),
`pkg/game_bg.wasm`, `pkg/game.d.ts`. `pkg/` is generated and not committed.

## Build and test

One-time setup:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked   # must equal the pinned crate version in /Cargo.toml
```

Then, from the repository root (with `cargo` and `wasm-bindgen` on `PATH`):

```sh
pnpm --filter @ultragecko/game-wasm build        # release build into web/game-wasm/pkg
pnpm --filter @ultragecko/game-wasm build:debug  # unoptimised, with debug info
pnpm --filter @ultragecko/game-wasm test         # node --test against the built package
```

## Use from web/app

Add `"@ultragecko/game-wasm": "workspace:*"` to `web/app/package.json`
`dependencies`, run `pnpm install`, and build this package before building
the app. Vite bundles the `.wasm` as an asset (it is loaded via
`new URL("game_bg.wasm", import.meta.url)`); no plugin is needed.

```ts
import init, { GameSong, Scorer, SegmentField } from "@ultragecko/game-wasm";

await init(); // once, before anything else

const bytes = new Uint8Array(await (await fetch(`/api/v1/songs/${id}/txt`)).arrayBuffer());
const song = GameSong.parse(bytes);       // never throws; see song.playable / song.diagnostics()
const chart = song.voice(1);              // same shape as the server's chart.voices[]
const scorer = new Scorer(song, 1, { difficulty: "medium", latency_ms: 0 });

// per pitch frame (song ms, fractional MIDI or NaN, RMS level):
scorer.push(tMs, midi, level);            // or scorer.pushBatch(Float64Array [t, midi, level, ...])

// per animation frame:
scorer.advanceTo(audio.currentTime * 1000);
const total = scorer.total;               // number getter, no allocation
if (scorer.lineResultCount > shown) { for (const r of scorer.lineResultsSince(shown)) popup(r); shown = scorer.lineResultCount; }
// decided segments: the last one may grow, so re-read from count - 1
const n = scorer.writeSegments(Math.max(0, have - 1), buffer); // buffer: reused Float64Array
const live = scorer.provisionalSegments(); // undecided tip, redraw every frame
// segment i, field f: arr[i * SegmentField.Stride + f]

const summary = scorer.finish();          // at song end
scorer.free(); song.free();               // or `using` (Symbol.dispose)
```

Pitches: `ChartNote.midi` is `pitch + 60`; many older files use MIDI-like
pitch numbers, so values above 127 occur. Scoring is octave-independent;
draw notes relative to the line's pitch range.
