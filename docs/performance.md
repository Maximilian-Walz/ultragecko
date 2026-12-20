# Performance

A measured review of where ultragecko spends time and memory, what was fixed and what
is left. It covers start-up, song select, starting and playing songs, background
behaviour, the phone relay, the server API and the build. All numbers are from the
harness described below (`pnpm perf`), measured on one machine, before and after the
fixes in this document.

## Summary

| measure | before | after |
| --- | --- | --- |
| covers downloaded for the first song-select screen | 30 files, 48.9 MiB | 31 thumbnails, 1.6 MiB |
| covers downloaded paging through 1,361 songs | 1.42 GB | 111 MiB |
| decoded cover bitmaps for the first screen | 100 MiB | 9.6 MiB |
| worst frame, PageDown through the list (p99 / max) | 143 / 210 ms | 33 / 42 ms |
| worst frame, mouse wheel (max) | 394–493 ms | 72–74 ms |
| first scan of the library, cold disk cache | 942 ms | 440 ms |
| cover request p95 (server, sequential) | 42–46 ms | 5–11 ms |
| phone: wss connect → welcome | 50 ms | 6 ms |

What was already good: the server is ready about 15 ms after it starts. The grid is up
320–340 ms after launch, even during a first scan. Singing keeps a steady frame rate with
4 players and 1080p video (0 dropped frames). The JS heap stays at about 3 MiB across
songs. A phone costs about 0.2% of one core.

What is still slow, with recommendations below:

- Starting a song decodes the whole audio file first. That takes 0.6–0.9 s for a
  4-minute song and 3.3 s for a 16-minute one.
- When the window is minimised or hidden, scoring and the end of the song stall.
- The renderer grows about 20–30 MiB per song played.

## Environment

- A desktop with a 6-core / 12-thread x86-64 CPU (2019 class), 32 GiB RAM, a mid-range
  2016 GPU, and two 1080p 60 Hz displays.
- Linux with a Wayland compositor.
- The library is on a SATA SSD: 1,361 songs, with covers up to 6 MB / 2,138 px and
  videos up to 365 MiB.
- Data directories are throwaway directories on tmpfs, so SQLite writes are faster than
  on a disk.
- Electron 45 (Chromium 156) and the release server build.
- The window is 1920x1080.
- The load average before each series was between 0.4 and 2.6 (a browser and a file
  sync tool were running). It is printed above every table in the raw output.

Each number is the median of 3 runs with [min–max]. Percentiles are pooled over all
samples of all runs.

## How it was measured

`pnpm perf --library DIR` (`shell/e2e/perf.mts`, helpers in `shell/e2e/perf-lib.mts`)
drives the real binaries, each run with a throwaway data directory:

- the release server on its own, for start, scan, API, file serving and the phone relay;
- the Electron app through Playwright.

It prints Markdown tables and writes them, along with the song ids it used, to
`testdata/generated/perf/<time>/`. Song names never appear in the output: songs are
picked by length and video and labelled generically ("~4 min song, video").

The Electron runs always use `target/release/ultragecko` (`--server-bin`). By default the
shell takes whichever of the release and debug builds is newer. A debug server is about
10x slower at making cover thumbnails and makes start-up numbers meaningless.

Options:

- `--runs N` (default 3);
- `--only build,server,phones,start,select,song,songs,background`;
- `--cold`, which drops the library's page cache before each first scan;
- `--out DIR`.

Allow about 25 minutes for a full run. Keep the machine otherwise idle.

The app has a few measuring points that cost nothing otherwise:

- User Timing marks `ug:main`, `ug:settings` and `ug:grid` (the first grid with songs);
- `SingScreen.loadTimes` (detail, chart, audio fetch, decode, ready, playing);
- the shell's start-up milestones (`globalThis.__ugStartup` in the main process);
- the scan report's `write_ms` and `probe_ms`.

How each area is measured:

- **Frame times:** the gaps between `requestAnimationFrame` callbacks.
- **CPU:** `/proc/<pid>/stat` deltas per process type.
- **Memory:**
  - the working set from `app.getAppMetrics()`;
  - the JS heap and DOM counters over CDP after a forced GC.
- **Network:** CDP `Network` events, so a request served from the cache is counted as
  such.
- **Phones:** simulated in-process. The harness does the TLS and WebSocket handshake
  and sends 100 pitch frames/s per phone. Relay latency is measured from send until the
  game page receives the frame.
- **Background:** the window is minimised, hidden or covered by another window for
  20 s while a song plays.

## Results

### Start-up

ms from the Electron main process start:

|  | server ready | window created | page loaded | app main() | grid with songs | covers in view |
| --- | --- | --- | --- | --- | --- | --- |
| before, existing index | 140 | 155 | 219 | 183 | 321 | 443 |
| before, first scan | 133 | 149 | 225 | 178 | 335 | 452 |
| after, existing index | 142 | 157 | 217 | 188 | 324 | 511 |
| after, first scan | 134 | 149 | 226 | 177 | 336 | 548 |

- **Covers in view.** These runs start with an empty thumbnail cache, so "covers in
  view" now includes making 31 thumbnails, which adds 70–100 ms. On every later start
  the cache is warm and a thumbnail costs about 1 ms on the server.
- **First scan.** The scan runs in the background: the grid fills in while it runs.
- **Splash.** The splash (wordmark) is decorative and never blocks input.
- **Reload.**
  - With a reloaded page the grid appears 47–52 ms later.
  - JS compile time is about 1 ms; style recalculation is 17 ms.

Server start and library scan (server on its own):

|  | scan done ms | walk | read+parse | DB write | audio probe | CPU cores | idle RSS MiB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| before, existing index | 65 | 33 | 0 | 0 | 4 | 0.8 | 14 |
| before, first scan, warm disk cache | 165 | 33 | 28 | 44 | 29 | 2.7 | 22 |
| before, first scan, cold disk cache | 942 | 33 | 53 | 44 | 782 | 0.55 | 22 |
| after, existing index | 62 | 32 | 0 | 0 | 2 | 1.0 | 21 |
| after, first scan, warm disk cache | 155 | 32 | 28 | 44 | 12 | 2.9 | 22 |
| after, first scan, cold disk cache | 440 | 32 | 55 | 44 | 276 | 1.3 | 22 |

The idle RSS with an existing index rose by about 6 MiB, because the rescan now starts
the rayon thread pool to stat audio files. It is the same pool a first scan uses.

### Song select

The test scrolls 1,361 songs in 5 columns; tiles are 237 device px wide.

| measure | before | after |
| --- | --- | --- |
| cover pixels drawn per tile (median natural width) | 700 px | 256 px |
| first view: cover requests / MiB | 30 / 48.9 | 31 / 1.6 |
| first view: decoded image memory | 100 MiB | 9.6 MiB |
| whole list by PageDown: requests / MiB | 1,306 / 1,418 | 1,452 / 111 |
| hold ↓ 6 s: frame p95 / p99 / max ms | 23 / 38 / 144 | 23 / 25 / 39 |
| PageDown ×20: frame p95 / p99 / max ms | 23 / 143 / 210 | 22 / 33 / 42 |
| mouse wheel 3 s: frame p95 / max ms | 53 / 394 | 53 / 72 |
| mouse wheel back up: frame p95 / max ms | 53 / 493 | 53 / 74 |
| renderer working set, first view / after whole list | 199 / 615–628 MiB | 174–179 / 593–597 MiB |
| search keystroke → new grid (incl. 160 ms debounce) | 182 ms | 180 ms |
| sort switch → new grid | 31 ms | 29 ms |
| preview: key → playing (incl. 450 ms debounce) | 500 ms | 497 ms |

Notes on the table:

- **Request count.** The whole list made more requests after the change because every
  tile now loads. Before, some downloads were still queued when the test moved on.
- **Mouse wheel p95.** The p95 of about 53 ms is unchanged. This is Chromium compositing
  a fast wheel fling over a 1,361-row virtual list, and it is not affected by covers.
- **Renderer working set.** It barely moved. Chromium caps its decoded-image cache
  itself, so the saving is in bandwidth, decode work and stalls rather than in resident
  memory.
- **Covers seen again.** Going back to the top downloads the first screen's covers again
  (31 requests, `Cache-Control: no-cache` with an ETag, and the browser reports 200).
  This used to cost 49 MiB and is now 1.6 MiB.

### Server API

Loopback, keep-alive, complete index; values are ms.

| request | before p50 / p95 | after p50 / p95 | before 16-concurrent p50 / p95 | after 16-concurrent p50 / p95 |
| --- | --- | --- | --- | --- |
| list page (120, by artist) | 2.9 / 5.2 | 3.1 / 5.1 | 18 / 35 | 19 / 35 |
| list page (120, newest first) | 4.8 / 5.9 | 4.3 / 5.6 | 32 / 43 | 33 / 46 |
| search (120) | 1.3 / 2.6 | 1.4 / 2.3 | 9 / 16 | 9 / 16 |
| song detail with chart | 0.7 / 1.3 | 0.8 / 1.0 | 3 / 7 | 3 / 8 |
| cover (original file) | 2.2 / 41.9 | 1.1 / 5.4 | 12 / 54 | 21 / 38 |
| cover revalidation (304) | 0.55 / 0.65 | 0.41 / 0.50 | 2.2 / 3.8 | 1.9 / 3.2 |
| stats | 6.5 / 7.1 | 6.4 / 6.9 | 8 / 20 | 8 / 21 |

- **Video serving.** It runs at 290–450 MB/s, and a 1 MiB Range request takes 1.6 ms
  (p50).
- **Server RSS.** It stays at 20–24 MiB while idle or scanning. After making thumbnails
  it is 49–58 MiB (see "Cover thumbnails").

### Song start

ms from `sing()`, which is what Enter does; 1 player.

| song | decoded PCM | detail | chart | audio fetch | decodeAudioData | ready | first video frame | renderer +MiB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| short (27 s), video | 10 MiB | 3–6 | 10–15 | 6–11 | 84 | 105 | 43–110 | 21 |
| ~4 min, video | 87 MiB | 5–12 | 41–44 | 51–56 | 563–584 | 630–650 | 31–51 | 113 |
| ~4 min, no video | 80 MiB | 12 | 17 | 35 | 790 | 847 | – | 100 |
| ~4 min, 1080p H.264 video | 86 MiB | 14 | 18 | 45 | 830 | 893 | 89 | 131 |
| longest (16.5 min), video | 362 MiB | 7–39 | 46 | 80–86 | 3,327–3,349 | 3,417–3,476 | 63–98 | 372 |

- **Where the time goes.** `decodeAudioData` decides the start time. An `<audio>` element
  given the same file reaches "playing" in 6–12 ms for every song (see the first
  recommendation).
- **Everything else.** The detail, chart, title card and the first video frame together
  stay under 100 ms.

### Singing: five songs in a row

The run plays five songs in a row with 4 players (scored from simulated perfect pitch on
both channels of a fake microphone, effects on) and video, then returns to song select after each one.

| measure | value |
| --- | --- |
| frame times while singing p50 / p95 / max | 17.2 / 18.0 / 18–34 ms |
| dropped video frames | 0 of 2,200 |
| CPU while singing (1 core = 100) | renderer 29–48, GPU 22–30, server 0.1–0.3 |
| video decode | software (FFmpeg) in the GPU process; 1080p is fine on 6 cores |
| finish → results / results → song select | 3–23 / 7–18 ms |
| JS heap after each song (after GC) | 3.2 → 3.4 MiB, flat |
| DOM nodes / event listeners after each song | 600 / 124, flat |
| renderer working set | 182 → 347 MiB over 5 songs |

- **Frame pacing.** The frame p50 of 17.2 ms (58 Hz) is the compositor's pacing on this
  display, which runs at 59.96 Hz. It is the same in song select, so it is not caused by
  the game.
- **Renderer growth.**
  - The renderer grows by about 20–30 MiB per song. A separate run of 9 songs went from
    180 to 402 MiB.
  - Heap snapshots show no AudioBuffers, video elements or canvases left behind.
  - Decoding audio alone, with nothing kept, leaves about 9 MiB of native memory per
    decode. Each video element leaves about 7 MiB until it levels off.
  - This is allocator retention inside Chromium, not a leak in the app (see the
    recommendations).

### Background and covered window

The game plays a song for 20 s in each window state.

| window state | rAF/s | 100 ms timer/s | song clock / wall | phone frames/s | longest rAF gap |
| --- | --- | --- | --- | --- | --- |
| shown, unfocused | 58 | 10 | 1.000 | 100 | 25 ms |
| covered by another window | 58 | 10 | 1.000 | 100 | 21 ms |
| minimised | 1.2 | 10 | 1.000 | 100 | 1.0 s |
| hidden (`hide()`) | 0.1 | 10 | 1.000 | 100 | 20 s |

- **What keeps running.** In every state audio keeps playing, the song clock stays
  exact, timers keep their rate and phone frames keep arriving. `visibilityState` stays
  "visible": `backgroundThrottling: false` works.
- **What stalls.** The Wayland compositor stops sending frame callbacks to a surface
  that is not shown, so `requestAnimationFrame` nearly stops. Scoring runs in the frame
  loop. While minimised or hidden it falls behind, then catches up from buffered pitch
  frames when the window comes back. The test's scores show this (382 → 382 → 681).
- **Video.** It stays in sync (drift under 40 ms).
- **No flag helps.** No Chromium or Electron flag changes this, because frames are
  withheld by the compositor.

### Phone relay

Simulated phones over TLS and WebSocket, loopback.

| measure | before | after |
| --- | --- | --- |
| TLS handshake p50 / p95 | 9.3 / 13.8 ms | 5.2 / 9.3 ms |
| wss connect → welcome p50 / p95 | 49.9 / 57.0 ms | 6.0 / 8.7 ms |
| server CPU at 4 / 8 phones (100 frames/s each) | 0.7% / 1.4% of a core | 0.8% / 1.3% |
| relay latency phone → game p50 / p99 (8 phones) | 0.21 / 0.44 ms | 0.22 / 0.41 ms |
| frames lost | 0 | 0 |

### Build

| artefact | size |
| --- | --- |
| game UI JS | 193 KiB (67 KiB gzip) |
| game UI wasm (chart parser, pitch) | 378 KiB (138 KiB gzip) |
| game UI sprites (20 lossless WebP) | 1.7 MB |
| fonts (each UI) | 126 KiB |
| phone page total | about 400 KiB |
| server binary, before / after | 17.6 / 18.9 MiB (13.9 / 14.9 MiB stripped) |

The binary grew by 1.3 MiB because of the PNG and JPEG codecs used for thumbnails.

## What was slow and why

1. **Song select downloaded and decoded full-size covers.** Before the fix it made no
   thumbnails:
   - every tile requested `/songs/{id}/cover`, the original file;
   - in this library that is 784 KiB and 700 px at the median, up to 6 MB and 2,138 px;
   - tiles are 237 px.
   
   The first screen moved 49 MiB and kept 100 MiB of bitmaps. Fast scrolling queued
   hundreds of multi-megabyte downloads and decodes, and frames stalled for 140–490 ms.
   The code was `web/app/src/screens/song-select.ts` (tile and detail cover URLs) and
   `crates/server/src/api/mod.rs` (`song_file`).
2. **The audio probe read files one at a time on a first scan.** On a first scan,
   `probe_audio` (`crates/server/src/library/scan.rs`) read 64 KiB from each of the
   1,361 audio files in sequence. With a cold disk cache that was 782 ms of the 942 ms
   scan, at 0.55 cores. File parsing next to it was already parallel.
3. **Small responses waited for a delayed ACK.** Neither listener set `TCP_NODELAY`
   (`crates/server/src/main.rs`). A response written in two segments (headers, then a
   small body) waited for the client's delayed ACK, which takes about 40 ms. This caused
   the 42 ms p95 on covers and the 50 ms from WebSocket upgrade to the phone's `welcome`.
4. **Song start waits for a full decode.** See recommendation 1.
5. **Frame-loop work stalls in the background.** See recommendation 2.

## Fixes applied

### Cover thumbnails

**Server: `crates/server/src/api/thumbs.rs`, new.**

- `GET /api/v1/songs/{id}/cover?w=N`, and the guest equivalent
  `/api/v1/queue/songs/{id}/cover?w=N`, serve the cover scaled so its short side is N.
- N is snapped up to 128, 256, 384, 512, 768 or 1024.
- Covers already that small are served as they are (432 of 1,361 here).
- Thumbnails are written to `<data dir>/cache/covers/`. The cache key covers the source
  path, size and mtime and the width, so a changed cover gets a new thumbnail.
- The usual ETag, 304 and Range handling still applies.
- Format:
  - EXIF orientation and the ICC profile are kept;
  - covers with transparency become PNG, others JPEG at quality 88.
- Without `?w` the original is served, as before.

**Client.**

- `api.coverUrl(id, cssPx)` asks for `cssPx × devicePixelRatio`. It is used in:
  - `web/app/src/api.ts`;
  - `web/app/src/screens/song-select.ts` (tiles and detail);
  - `web/app/src/screens/results.ts`;
  - `web/app/src/queue/indicator.ts`;
  - the phone pages `web/mic/src/guest/api.ts`, `queue-tab.ts` and `songs.ts`.

**Cost.**

- Making a thumbnail takes 15 ms at the median (36 ms p95) on a blocking thread, once per cover and size. A cached one is served in about
  1 ms.
- The cache is about 29 KiB per tile thumbnail, or 112 MiB for the whole library at the
  two sizes the game uses.
- Server RSS after generating many thumbnails rises from about 23 to 49–58 MiB, because
  the allocator keeps decode buffers.
- The first visit to a screen of never-seen covers takes about 70–100 ms longer than
  before.
- Dependency: the `image` crate with only the `png` and `jpeg` features. It adds
  1.3 MiB to the binary.

### Parallel audio probe

`crates/server/src/library/scan.rs`, `probe_audio`. The stat and 64 KiB read per file
now run on the rayon pool, and the index updates are written afterwards on the scan's
transaction.

- Gain: a cold first scan drops from 942 to 440 ms, and the probe step from 782 to
  276 ms.
- Cost: none measurable. Idle RSS is about 6 MiB higher after a no-change rescan,
  because the thread pool now starts.
- The scan report gains `write_ms` and `probe_ms` (`crates/server/src/api/types.rs`,
  `crates/server/src/report.rs`).

### TCP_NODELAY on both listeners

In `crates/server/src/main.rs`:

- the HTTPS listener uses axum-server's `NoDelayAcceptor` under the rustls acceptor;
- the HTTP listener sets it with `ListenerExt::tap_io`.

Gain:

- cover p95 drops from 42 to 5–11 ms;
- wss connect → welcome drops from 50 to 6 ms;
- the TLS handshake drops from 9 to 5 ms.

Cost: slightly more small packets, which is irrelevant on loopback and a LAN.

### Instrumentation

Behaviour is unchanged. Added:

- `performance.mark` calls in `web/app/src/main.ts` and `song-select.ts`;
- `SingScreen.loadTimes` in `web/app/src/screens/sing.ts`;
- `globalThis.__ugStartup` in `shell/src/main.ts`;
- the harness itself, `shell/e2e/perf.mts` and `shell/e2e/perf-lib.mts`, run with
  `pnpm perf`.

## Recommendations

They are ranked by gain for players. None of them were applied, because each has a
trade-off that needs a decision.

1. **Start songs without decoding the whole file.**
   - Problem: `AudioEngine.load` (`web/app/src/playback/audio-engine.ts:103`) waits for
     `decodeAudioData` over the whole file. That takes 0.6–0.9 s and 80–87 MiB of PCM for
     a 4-minute song, and 3.3 s and 362 MiB for 16.5 minutes. The renderer keeps that
     memory while the song plays.
   - Fix: play through an `<audio>` element (playing in under 12 ms) or a
     `MediaElementAudioSourceNode`, and drive the clock from it.
   - Gain: song start drops by 0.5–3.3 s and the renderer saves 80–360 MiB per song.
   - Cost: the AudioBuffer is the master clock today, and the timing design
     (`docs/mic-timing.md`) depends on its sample-exact position. An element's
     `currentTime` is coarser and jitters by a few ms, so the clock needs smoothing and
     the latency calibration needs re-checking.
   - A middle way keeps the buffer:
     - decode the first 20–30 s first, using a byte range, and start;
     - decode the rest in the background and swap buffers at a seam.
   - Suggested: the middle way for long songs (over about 6 minutes) first, because it
     keeps the clock model. Consider the element only if start time still matters
     after that.
2. **Keep scoring and the end of the song running when frames stop.** *Done:* a 100 ms
   watchdog in `sing.ts` runs scoring and the end-of-song check (no drawing) when no frame
   came for 250 ms; sing-e2e checks it with the window hidden.
   - Problem: scoring and the end-of-song check run in the rAF loop
     (`web/app/src/screens/sing.ts`, `frame`). A minimised or hidden window gets 0.1–1
     frames/s, so scores stall and a song that ends while hidden does not go to results
     until the window is shown again.
   - Fix: a 100 ms timer that runs the scoring step when no frame has arrived for
     250 ms. Timers are not throttled (`backgroundThrottling: false`).
   - Cost: small; scoring must be safe to call from either path.
   - Suggested: do it.
3. **A soak test for renderer memory.**
   - Problem: the renderer grows about 20–30 MiB per song in native memory, with no JS
     leak. 40 songs in an evening could reach 1–1.5 GB if it does not level off.
   - Fix: a `pnpm perf`-style run of 30–40 songs to see whether it plateaus. If it does
     not, reuse one `<video>` element and one AudioContext across songs, or recreate the
     renderer between parties.
   - Cost: test time only, about 2.5 h of playback at normal speed.
   - Suggested: run it once before release.
4. **Make thumbnails after the scan.**
   - Problem: the first visit to covers never seen before pays 15–36 ms (p50–p95) per cover on
     the server.
   - Fix: a low-priority background pass after a scan that makes the 256 px size for
     every cover.
   - Cost: about 4 s of one core per 1,000 covers, and the cache is written even for
     songs nobody scrolls to.
   - Suggested: do it, at low priority.
5. **Cap concurrent thumbnail generation, or trim the allocator.**
   - Problem: making thumbnails on up to 6 blocking threads leaves the server at
     49–58 MiB RSS instead of about 23.
   - Fix: a semaphore of 2 around `thumbs::make`, or `malloc_trim` after a burst.
   - Cost: a cold first screen gets slower with the semaphore.
   - Suggested: leave it unless the server's memory matters (for example on a small
     device).
6. **Let browsers keep thumbnails.**
   - Problem: thumbnails are served with `no-cache` like every media file, so going
     back to a screen re-requests them. Their URL changes only when the cover changes.
   - Fix: send `Cache-Control: private, max-age=86400` for `?w=` responses.
   - Gain: about 31 requests per screen revisit, each about 1 ms, so the gain is small.
   - Cost: none of note.
   - Suggested: do it together with 4.
7. **Load the song-select preview with `preload = "metadata"`.** *Done:* in an A/B run on
   the private library (15 songs each) key-to-sound stayed the same, 508 vs 509 ms median
   including the 450 ms debounce.
   - Problem: `web/app/src/select/preview.ts:75` uses `preload = "auto"`, which fetched
     12.8 MiB in 10 s for a 5.6 MiB file (two overlapping requests).
   - Fix: `metadata` cut this by about 25% with the same start time in a trial.
   - Gain: minor.
   - Suggested: optional.
8. **Make the list query use its index.**
   - Problem: `list_songs` (`crates/server/src/library/query.rs:124`) filters on
     `s.is_primary` rather than `s.is_primary = 1`, so SQLite does not use the
     `(is_primary, artist_key, title_key)` index and sorts in a temp B-tree. Each of the
     120 rows then needs its own `song_values` query (`fill_values`).
   - Measured: the query itself takes under 1 ms either way; a page is 3–5 ms end to
     end.
   - Suggested: optional. It is only worth doing with a larger change to the list query.
9. **Strip the release binary.**
   - Problem: the release binary carries 4 MiB of symbols.
   - Fix: `strip = "symbols"` in the release profile.
   - Cost: backtraces lose symbol names.
   - Suggested: strip only in packaging, not in `cargo build`.

Looked at and not worth changing:

- **Sprites.** The 1.7 MB of lossless WebP sprites are loaded from local disk, and gzip
  cannot shrink them.
- **JS bundle and parse time.** About 1 ms to compile.
- **Server start.** 15 ms.
- **Phone relay CPU and latency.** Under 0.5 ms.
- **Search and sort.** They are within their debounce.
- **Results screen transitions.** Under 25 ms.

## Re-running

```sh
. ~/.cargo/env
cargo build --release -p ultragecko-server
pnpm --dir web/app build && pnpm --dir web/mic build && pnpm --dir shell build
pnpm perf --library /path/to/songs                    # everything, 3 runs (~25 min)
pnpm perf --library /path/to/songs --only select      # one section
pnpm perf --library /path/to/songs --only server,start --cold   # cold disk cache (needs no root)
```

- Before each series, check `uptime` and close heavy programs. The load is printed with
  every table.
- Results that depend on this machine:
  - the 58 Hz frame pacing is the compositor's;
  - the tmpfs data directory makes index writes faster than on disk.
- The harness never writes to the library. It uses temporary data directories under
  `$TMPDIR` and closes every Electron and server process it starts.
