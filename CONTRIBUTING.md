# Contributing

Bug reports, ideas and pull requests are welcome. For a problem, open an
[issue](https://github.com/Maximilian-Walz/ultragecko/issues) with your system, the version of the
game and what you did. For a bigger change, please open an issue first, so we can talk about it
before you put work into it.

## Build and run

Prerequisites:

- Rust (stable, edition 2024) with the `wasm32-unknown-unknown` target and
  `wasm-bindgen-cli` 0.2.130 (it must match the pinned crate version)
- Node 24 and pnpm
- ffmpeg (with ffprobe), only for `ultragecko library plan/apply`, the tests and the demo
  library

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked

git clone https://github.com/Maximilian-Walz/ultragecko.git && cd ultragecko
pnpm install
pnpm game      # builds everything, then starts the desktop app
```

`pnpm game` runs `pnpm build` (the two WebAssembly modules, phone page, game UI, release
server, desktop shell) and then `pnpm start`. After that, `pnpm start` is enough.
Settings and highscores are kept in your user data folder, not in the repository.

No songs yet? `python3 scripts/gen-demo-library.py` generates the made-up demo library
used for the screenshots into `testdata/generated/demo-library` (needs Pillow, Node and
ffmpeg). You can then run `pnpm start --library "$PWD/testdata/generated/demo-library"`.

## Work on it

```sh
pnpm dev --library ~/Songs   # the app with live reload of the game UI
```

The server alone: `cargo run -p ultragecko-server -- --library ~/Songs`, then open
`http://127.0.0.1:8080/`. The game UI runs in a normal browser too, but sound needs a click there
first.

## Where things are

| Path | What |
| --- | --- |
| `crates/core` | Song format, pitch detection, scoring. No I/O; compiles to wasm. |
| `crates/server` | The `ultragecko` binary: library index and API, library merge tools, UI and phone page serving, phone mic relay. |
| `crates/game-wasm`, `crates/pitch-wasm` | WebAssembly builds of core's parser/scorer (game UI) and pitch detector (AudioWorklet). |
| `web/app` | Game UI: song select, mic setup, singing, results, settings. |
| `web/mic` | Phone page: microphone, song search, party queue. |
| `web/pitch` | Shared pitch-detector worklet, clock sync and phone protocol types. |
| `shell` | Electron desktop shell; `e2e/` end-to-end tests and the screenshot script. |
| `scripts` | Gecko drawings, demo library and test media generators. |

## How it works

```mermaid
flowchart LR
  subgraph PC["Game PC"]
    shell["Electron shell"] -- "starts" --> server["ultragecko server (Rust)<br>library index · API · phone relay"]
    shell -- "shows" --> ui["Game UI (TypeScript)<br>song select · singing · scoring"]
    ui -- "HTTP, WebSocket" --> server
    lib[("UltraStar<br>song folders")] --> server
    mics["USB / analog mics"] --> ui
  end
  phone["Phone browser<br>mic page with pitch detection,<br>song search, queue"] -- "HTTPS, WebSocket over Wi-Fi" --> server
```

One Rust binary, `ultragecko`, indexes the song library into SQLite, serves the game UI
and an HTTP API, and serves the phone page over HTTPS with a self-signed certificate.
It also relays pitch frames from phones to the game. The game UI is TypeScript without
a framework, running in an Electron window. It does the singing, scoring and drawing,
using the song parser and scorer from the Rust core compiled to WebAssembly. Phones
detect pitch locally and send timestamped frames. These are mapped onto song time with
a clock sync, so Wi-Fi jitter does not cost points.

## Tests

Before a pull request, please run at least these:

```sh
pnpm typecheck
pnpm test                        # unit tests, no build needed
cargo clippy --workspace --all-targets && cargo test --workspace
```

The end-to-end suites drive the real app. They need `pnpm build` first:

```sh
pnpm e2e                         # drives the real app with the keyboard, saves screenshots
pnpm sing-e2e                    # sings with fake mics (local + phone), checks scoring (~10 min)
pnpm queue-e2e                   # party queue: the app + two headless phones (~2 min)
pnpm join-e2e                    # joining a song: the app + four headless phones (~1 min)
pnpm party-e2e                   # nine singers on ten simulated phones (~1 min)
pnpm library-e2e                 # song folder choice, scans, Settings → Library
pnpm audio-head-e2e              # quick song start: head vs whole decode, sample-exact hand-over (~3 min)
pnpm soak --library DIR          # 40 songs in a row, memory after each (75 min; see docs/performance.md)
pnpm --dir web/mic e2e           # phone mic path (after pnpm --dir web/mic build)
pnpm screenshots                 # README screenshots from the demo library -> docs/screenshots/
pnpm --dir shell hero            # docs/hero.png and docs/social-preview.png
```

They use the generated demo library
(`testdata/generated/demo-library`, made or completed by `scripts/gen-demo-library.py`;
needs Python with Pillow, Node and ffmpeg) and a temporary data directory, so they never
touch your songs or settings. `pnpm e2e -- --library ~/Songs` runs one against your own
library (only read). See [docs/game-ui.md](docs/game-ui.md#verification-tools).

`pnpm dist` builds the desktop packages for the machine it runs on (Linux: AppImage and
`.deb`; Windows: the installer) into `shell/release/`, and `pnpm --dir shell package-check --
--app shell/release/ultragecko-<version>-x86_64.AppImage` tests one; see
[docs/releasing.md](docs/releasing.md).

`cargo build` and `cargo test` work without the web builds; the server then answers its
pages with a "not built" hint (build them with `pnpm build`, or point `--ui-dir`/`--web-dir`
at a `dist` folder). `pnpm wasm` builds only the two WebAssembly modules
(`web/game-wasm/pkg`, `web/pitch/src/generated/pitch.wasm`; both are build output, not
checked in). Release binaries for distribution: `cargo build --profile dist -p
ultragecko-server` (stripped, in `target/dist/`), with `pnpm licenses -- --full` for the
third-party licence texts.

## Documentation

- [docs/game-ui.md](docs/game-ui.md): screens, input, timing model, look and sound, scoring
- [docs/mic-protocol.md](docs/mic-protocol.md): phone microphone protocol and relay
- [docs/mic-timing.md](docs/mic-timing.md): mic latency, clocks and calibration
- [docs/library-api.md](docs/library-api.md): library index, HTTP API, merging libraries
- [docs/queue-api.md](docs/queue-api.md): party queue API and rules
- [docs/spike-shell-playback.md](docs/spike-shell-playback.md): audio/video playback measurements in Electron
- [docs/releasing.md](docs/releasing.md): packages, the release workflow, cutting a release
