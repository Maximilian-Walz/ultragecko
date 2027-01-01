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
| song start (Enter → playing), ~4 min song / 16.5 min song | 611 / 3,393 ms | 104 / 122 ms |

What was already good: the server is ready about 15 ms after it starts. The grid is up
320–340 ms after launch, even during a first scan. Singing keeps a steady frame rate with
4 players and 1080p video (0 dropped frames). The JS heap stays at about 3 MiB across
songs. A phone costs about 0.2% of one core.

What is still slow, with recommendations below:

- Songs now start from their first ~20 s while the rest decodes ("Quick song start"); a
  song whose `#START` lies far into the file still decodes up to there first.
- Memory levels off over an evening: 40 songs in a row add 58 MiB to the renderer, most
  of it in the first 10 songs (see "Memory over 40 songs"). The 20–30 MiB per song seen
  earlier came from the test harness, not the game.

## v0.2.0 check (2026-12-23, same machine, real library 1,274 songs)

| measure | 0.1.0 | 0.2.0 |
| --- | --- | --- |
| grid with songs / covers in view (existing index, empty thumbnail cache) | 324 / 511 ms | 336 / 487 ms |
| first screen: covers / sprites / fonts | 1.6 MiB / 1.7 MB / – | 1.3 MiB / 2.44 MB (28 files) / 104 KiB incl. italic |
| PageDown ×20 p99 / max; wheel p95 / max | 33 / 42; 53 / 72 ms | 24 / 35; 36 / 55 ms |
| search keystroke → grid; filter toggle → grid | 180 ms; – | 181–186 ms; 23–30 ms (also with 5,000 songs) |
| first scan warm / cold; rescan | 155 / 440; 62 ms | 155 / 424; 61 ms |
| loudness pass, whole library | 333 s (1,337 files) | 285 s (1,252 files), 3.1 cores at nice 10, pauses while singing |
| thumbnail pass, empty cover cache (1,252 covers) | – (made on request) | 33 s at half a core, one thread at nice 10, pauses while singing (server CPU during a song 0.0 %; 49 % before the pause) |
| song start, ~4 min / 16.5 min | 104 / 122 ms | 107 / 126 ms |
| sing, 4 players 1080p: frame p50 / p99; draw p99 | 17.2 / –; – | 17.1 / 17.8–19.0; 1.1–1.4 ms (pitch dot: no difference) |
| soak: renderer after 10 songs; slope second half | 199 MiB; 0.7 MiB/song | 205 MiB; 0.05 MiB/song |
| server RSS over a session | 62 → 90 MiB | 88 → 111 MiB (decode buffers kept after the loudness and thumbnail passes) |
| list page p50 (120 rows, by artist / newest first); search p50 | 3.1 / 4.3; 1.4 ms | 2.7–2.9 / 1.7–1.8; 1.6–1.8 ms (song tags for a whole page in two queries) |
| phone connect → welcome; relay p99 | 6.0; 0.41 ms | 5.7; 0.63 ms |

- **Measuring.** `pnpm perf` now starts every "existing index" run from a settled data
  dir: indexed, then served until the loudness pass and the thumbnail pass after the
  scan are done (`--seed DIR` keeps it for later runs). Before, it indexed with
  `ultragecko scan`, which measures no loudness and makes no thumbnails, so each launch
  ran both passes in the background during the measurement. Start-up is measured both
  with the settled cache and with an empty thumbnail cache (the 0.1.0 comparison above).
  With the settled data dir: grid with songs 325 ms, covers in view 398 ms; with an empty
  thumbnail cache 320 / 469 ms (3 runs each, medians).
- **Thumbnail pass.** It runs on the scan thread after a scan, one cover at a time,
  idling as long as each cover took. It now lowers that thread's priority like the
  loudness pass and waits while a song is sung. Measured with the server alone: a song
  marked playing (`POST /api/v1/queue/playing`) right after a start with an empty cover
  cache; over 30 s the server used 0.0 % of a core and made no thumbnail (before: 49 %,
  724 thumbnails). After the song all 1,252 were made in 33 s.
- **List and search.** Every row of a page used to need three to four queries of its
  own for its tags (its version and "known from" values, its featured artists, the
  other charts of its group and their values). Now the page's other charts and all
  values are read in two queries (`fill_page` in `crates/server/src/library/query.rs`).
  Before the change, on the same settled index: list by artist 3.4–3.7 ms, newest first
  4.2–4.9 ms, search 2.7–3.3 ms (p50; 3 series each, alternating builds). Most of the
  difference to the 6.0 ms first measured for 0.2.0 came from the background passes. Every list, search and filter
  response of the library (2,917 requests) is identical before and after.
- **Server memory after the passes.** On Linux (glibc) the loudness and thumbnail passes
  now hand freed memory back when they end (`malloc_trim`). Server alone, from an index
  without loudness and an empty cover cache, until both passes were done: 48.4 → 41.0 MiB
  RSS (peak 72 MiB either way; one run each, side by side). The session row above was
  measured before this.

### Follow-ups after 0.2.0 (same machine; another job kept the load at 4–10, so the
numbers are noisy)

- **List by year.** The order (songs without a year last, then year, artist, title) could
  not be read from an index, so every page sorted all songs. Index version 8 adds one
  index per direction with exactly that order (`songs_year_asc` / `songs_year_desc`;
  a version 7 index gains them in place, nothing is reparsed). `pnpm perf --only server`,
  seq p50 of "list page (120, year)": 7.53 and 7.05 ms before (two series), 2.25 ms after;
  by artist 2.8 ms in all three. 104 year pages (both directions, with filters and search)
  are byte-identical between the two builds.
- **Gecko sprites at start-up.** (Since 0.4.0 the geckos are SVG and no sprites are loaded.) Song select shows no gecko; the 28 sprites (2.4 MB) were
  requested at `main()`, before the covers. They now load once the first grid is up and
  the page is idle; the sing screen decodes its lanes' sprites before it draws them.
  Sprites requested before the covers in view were loaded: 28 before, 0 in two of three
  runs after (the idle callback came first once). Covers in view (renderer clock, 3 runs):
  288–488 ms before, 238–269 ms after. `pnpm perf --only start` in alternating series
  was dominated by the load (one "after" series was slower in every column, server
  spawn included); the two quieter series gave grid with songs 390 → 342 ms and covers
  in view 456 → 419 ms (existing index), which is suggestive, not conclusive.
- **Garbage per frame while singing.** The glow sprite caches were keyed by strings built
  on every lookup (several per frame, one per particle); they are nested maps now.
  Node microbenchmark of a cache hit: 330 → 48 ns, 275 → 1 young-generation collections
  per 2.2 M lookups. The lanes' mic indicators asked `MicManager.info()`, which built the
  whole mic list per player per frame; it now answers from a map rebuilt only after a
  change, and the indicator object is updated in place.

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
- `--seed DIR`, which keeps the settled data dir (below) in DIR and reuses it;
- `--out DIR`.

Runs on an "existing index" start from a copy of a settled data dir: the library indexed
with `ultragecko scan`, then served until the loudness pass and the cover thumbnail pass
that follow the scan are done (the scan status reports both). So no background pass runs
during a measurement, as in a game that has been running for a while. Preparing it takes
a full loudness pass, about 5 minutes for the test library; with `--seed` only the first
run pays for it. Start-up is measured with that data dir, with it and an empty thumbnail
cache (a first start after an update, or after the cache was deleted), and with no index.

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

ms from `sing()`, which is what Enter does; 1 player; median [min–max] of 3 runs. "Whole
first" is the same build started with `quickStart: false`, which decodes the whole file
before playing as the game did before the quick start (it matches the earlier
measurements: 563–584 ms of `decodeAudioData` for the ~4 min song with video, 3,327–3,349
ms for the longest).

| song | audio file | start from | Enter → playing, quick | Enter → playing, whole first | decode before start, quick | whole file decoded (background) | first video frame, quick / whole first |
| --- | --- | --- | --- | --- | --- | --- | --- |
| short (27 s), video | 0.4 MiB | whole file (short) | 114 [84–142] | 88 [85–90] | 60 | 110 | 44 / 85 |
| ~4 min, video | 6.3 MiB | head, 0.58 MiB | 104 [86–125] | 611 [593–623] | 65 | 610 | 20 / 16 |
| ~4 min, no video | 3.3 MiB | head, 0.31 MiB | 102 [99–107] | 829 [822–846] | 75 | 824 | – |
| ~4 min, 1080p H.264 video, `#START` at 70 s | 3.6 MiB | head, 1.48 MiB | 420 [407–423] | 883 [881–899] | 367 | 900 | 69 / 65 |
| longest (16.5 min), video | 15.1 MiB | head, 0.31 MiB | 122 [119–122] | 3,393 [3,367–3,400] | 79 | 3,421 | 137 / 26 |

Memory and frames over the first 5 s (the whole file decodes in the background meanwhile):

| song | decoded PCM | renderer peak RSS above song select, quick / whole first | renderer +MiB after 5 s, quick / whole first | frame p99 / max ms, quick | frame p99 / max ms, whole first |
| --- | --- | --- | --- | --- | --- |
| short (27 s), video | 10 MiB | 36 / 30 | 31 / 21 | 19 / 36 | 19 / 21 |
| ~4 min, video | 87 MiB | 238 / 213 | 121 / 108 | 19 / 128 | 20 / 87 |
| ~4 min, no video | 80 MiB | 188 / 178 | 90 / 82 | 20 / 52 | 19 / 68 |
| ~4 min, 1080p H.264 video | 86 MiB | 245 / 211 | 160 / 130 | 20 / 72 | 20 / 87 |
| longest (16.5 min), video | 362 MiB | 793 / 747 | 392 / 376 | 22 / 259 | 19 / 243 |

- **Where the time goes now.** The head's decode (60–80 ms for 20 s of audio) decides the
  start. A late `#START` needs a longer head, because a prefix always decodes from the
  file's start (the 1080p song above: 90 s of head, 367 ms). Short songs decode whole.
- **Memory.** Peak renderer memory is 10–46 MiB higher than with the whole file first:
  the head's PCM and a copy of its bytes exist next to the whole decode for a moment. What
  stays after the hand-over is the same (the head is dropped). The peak is well above the
  PCM size either way: Chromium's decoder holds intermediate buffers while decoding.
- **Frames.** The p99 is unchanged while the whole file decodes on a background thread.
  The worst frame of the first 5 s is the start itself (title card, video start) in both
  modes; a few single frames of 50–260 ms occur in both.
- An `<audio>` element given the same file reaches "playing" in 5–11 ms; the quick start
  keeps the sample-exact AudioBuffer clock for 60–110 ms more.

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
| renderer working set | 182 → 347 MiB over 5 songs (inflated by Playwright, see below) |

- **Frame pacing.** The frame p50 of 17.2 ms (58 Hz) is the compositor's pacing on this
  display, which runs at 59.96 Hz. It is the same in song select, so it is not caused by
  the game.
- **Renderer growth.** This run grows the renderer by 20–30 MiB per song, but that is
  the harness: with Playwright attached, Chromium's DevTools network agent keeps a copy of
  every response body (each audio file) in the renderer, up to a cap of about 175 MiB.
  Without Playwright the game stays flat; see "Memory over 40 songs".

### Memory over 40 songs

`pnpm soak --library DIR` (`shell/e2e/soak.mts`): 40 songs in a row, chosen at random
from the library (seed 1), each picked in song select (the preview plays) and started
with Enter, 4 players on a fake microphone, effects on, video where the song has it.
10 songs play in full (up to 5.5 min); the others play 30 s, then seek to 30 s before
the end and finish there. After the results the run waits 4 s and returns to song
select. After each song, with a forced GC, it records every process's memory from
`/proc/<pid>/smaps_rollup`, the JS heap, live objects (`Runtime.queryObjects`), DOM
counters, open file descriptors and Web Audio underruns. 75 minutes in all.

The game is started without Playwright and driven over a plain DevTools connection
(`perf-lib.mts`, `launchRaw`). A first run with Playwright grew the renderer by about 30
MiB per song for 7 songs and then stayed at 375–396 MiB. Isolated, the growth was all in
`fetch`: with Playwright attached, each fetch of a 6.3 MiB audio file left 8.4 MiB in the
renderer (PartitionAlloc, not freed by GC or a memory-pressure signal) until about 21
fetches; the same loop without Playwright left nothing (39 → 40 MiB over 12 fetches).
Neither `cache: "no-store"` nor reading the body as a stream changed it with Playwright.
A real session has no DevTools attached.

![Memory over 40 songs](soak-memory.svg)

| after song | renderer RSS / PSS / private MiB | GPU RSS | server RSS | JS heap MiB | DOM nodes / listeners | AudioBuffers |
| --- | --- | --- | --- | --- | --- | --- |
| 0 (song select) | 166 / 104 / 77 | 289 | 62 | 1.8 | 624 / 127 | 0 |
| 1 | 173 / 112 / 86 | 287 | 74 | 3.1 | 264 / 43 | 1 (0.2 MiB) |
| 10 | 199 / 137 / 111 | 291 | 83 | 3.7 | 284 / 46 | 1 |
| 20 | 209 / 146 / 120 | 292 | 88 | 4.0 | 250 / 40 | 1 |
| 30 | 214 / 152 / 125 | 293 | 89 | 4.6 | 250 / 40 | 1 |
| 40 | 224 / 161 / 133 | 295 | 90 | 5.1 | 268 / 43 | 1 |

Linear fit, MiB per song:

| series | all 40 | songs 1–20 | songs 21–40 | last 10 |
| --- | --- | --- | --- | --- |
| renderer private | 0.81 | 1.28 | 0.70 | 0.41 |
| renderer RSS | 0.85 | 1.34 | 0.79 | 0.61 |
| GPU private | 0.07 | 0.07 | 0.07 | 0.15 |
| server RSS | 0.34 | 0.65 | 0.15 | 0.02 |
| JS heap | 0.05 | 0.05 | 0.06 | 0.06 |

- **It levels off.** The renderer adds 33 MiB in the first 10 songs and 25 MiB in the
  next 30, flattening further each half. The JS heap grows by about 3 MiB over the
  evening (5.1 MiB after 40 songs). At the last 10 songs' rate, a further 100 songs
  would add 40–60 MiB.
- **Nothing is left behind.** After every song: one AudioBuffer (the 0.2 MiB results
  jingle), no video elements and one audio element (the song-select preview), no
  canvases, DOM nodes and listeners back to song select's numbers, 69–71 renderer file
  descriptors, 104–108 in the GPU process and 80–84 in the server.
- **Server.** 62 → 90 MiB, flat over the last 10 songs (cover thumbnails and SQLite
  cache warming up).
- **Playback.** 0 Web Audio underruns and no page errors over all 40 songs. Frame times
  p50 / p95 / p99 were 16.7 / 16.8 / 16.8 ms for every song; the worst single frame per
  song was 33–317 ms (the 317 ms is the first song's start), with 1–8 frames over 25 ms
  per song. Dropped video frames: 9 of 116,000.
- **Song start** (Enter → playing): median 134 ms over the first 10 songs and 149 ms
  over the last 10, so no slowdown. The highest were 812 ms (an MP4 that decodes whole
  first) and 413 ms (a song that needs a longer head).
- **The display was 60 Hz here**, not the 59.96 Hz of the earlier runs, so the p50 is
  16.7 ms rather than 17.2.

**Re-run, 2026-12-23** (after 0.2.0: glow cache, mic info, deferred sprites, lyric layouts
redone on a font change, song select split into modules). Same command, same library and
seed, 40 songs (10 full), 76 min, an otherwise idle machine, a fresh data dir.

| after song | renderer RSS / PSS / private MiB | GPU RSS | server RSS | JS heap MiB | DOM nodes / listeners |
| --- | --- | --- | --- | --- | --- |
| 0 (song select) | 152 / 91 / 66 | 285 | 73 | 1.7 | 640 / – |
| 1 | 204 / 142 / 115 | 289 | 75 | 3.2 | 284 / 43 |
| 10 | 196 / 133 / 106 | 291 | 89 | 3.8 | 282 / 43 |
| 20 | 205 / 142 / 115 | 292 | 95 | 4.1 | 282 / 43 |
| 30 | 218 / 155 / 128 | 294 | 104 | 4.7 | 282 / 43 |
| 40 | 231 / 168 / 141 | 293 | 110 | 5.1 | 282 / 43 |

Slope, MiB per song, over songs 21–40 (last 10): renderer RSS 0.51 (1.33), renderer
private 0.51 (1.43), GPU private 0.01 (0.04), server RSS 0.60 (1.30), JS heap 0.05 (0.04).

- **Renderer: as before.** 231 MiB after 40 songs (224 in the run above). The value
  depends on the last song: after a full song it was 196–220 MiB (flat at 218–220 over the
  last three), after an excerpt 213–238, which is what makes the last-10 slope noisy.
  After every song: 1 AudioBuffer (the results jingle), no video element, 1 audio element,
  no canvas, 70–76 renderer file descriptors.
- **Server: 73 → 110 MiB, and it is the allocator.** Replaying a song's requests (details,
  audio, video, cover thumbnail) against the server alone for 80 songs: 43 → 73 MiB in
  steps, all anonymous memory. The same with `MALLOC_MMAP_THRESHOLD_=131072` stays at
  35–41 MiB, and with `MALLOC_ARENA_MAX=1` at 40 MiB: freed buffers that glibc keeps in
  its per-thread arenas once its dynamic mmap threshold has risen, not a leak. Capping the
  arenas (or a fixed mmap threshold) in the server would keep it at about 40 MiB.
- **Playback.** 0 Web Audio underruns, no page errors and no console errors or warnings
  (a second DevTools client listening from the first song on).
  Frame times p50 / p95 / p99 per song 17.1–17.2 / 17.7–17.9 / 17.8–18.1 ms (display
  rate not checked); the worst frame per song 35–280 ms (280: the first song's start), 1–5
  frames over 25 ms per song. Dropped video frames: 796 of 107,000, in 8 of the 40 songs.
- **Song start**: median 125 ms over the first 10 songs, 144 ms over the last 10; highest
  442 ms.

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
  Fixed since, see recommendation 2.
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

The binary grew by 1.3 MiB because of the PNG and JPEG codecs used for thumbnails. The
loudness measurement ("Loudness measurement" below) added 2.3 MiB to the stripped binary
(`cargo build --profile dist`: 15.0 → 17.3 MiB, same embedded UI).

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
4. **Song start waited for a full decode.** Fixed, see "Quick song start".
5. **Frame-loop work stalls in the background.** Fixed since, see recommendation 2.

## Fixes applied

### Cover thumbnails

**Server: `crates/server/src/api/thumbs.rs`, new.**

- `GET /api/v1/songs/{id}/cover?w=N`, and the guest equivalent
  `/guest/v1/songs/{id}/cover?w=N`, serve the cover scaled so its short side is N.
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
  - `web/app/src/select/song-grid.ts` (tiles) and `select/detail-panel.ts` (detail);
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

### Loudness measurement

`crates/server/src/library/loudness.rs` and the loudness pass in
`crates/server/src/library/mod.rs`: after a scan the server decodes every new or changed
audio file and measures its integrated loudness and true peak, so the game can even out
song volume (`docs/game-ui.md`, "Song volume"; `docs/library-api.md`, "Loudness").

- **Time, whole test library** (1,361 songs, 1,339 distinct audio files: 1,135 MP3, 192
  AAC in MP4 of which 83 HE-AAC, 10 Opus in WebM, 2 MP3 in WAV; from an existing 0.1.0
  index, which is upgraded in place: song ids, media and codec sniffs are kept, but the
  first scan after updating re-reads every chart once, since the upgrade to schema 6 marks
  every chart as changed for its `#TAGS`; see `docs/library-api.md`, "The index is a
  cache"): **5.6 minutes** (333 s) with 3
  threads at nice 10 on this 12-thread machine, while the desktop was in normal use. With
  2 threads it took 8.1 minutes (while a build was running). The thread count is a
  quarter of the logical CPUs, 1 to 3. 1,337 files measured, 1 damaged MP3 failed, 1 MP3
  in WAV is not supported.
- **Cost per file**: decoding is most of it. Single-threaded, MP3 and AAC-LC decode and
  measure at about 430× real time (650× with the sample peak instead of the true peak:
  the 4× oversampling costs a third); HE-AAC (`aac-decoder`, SBR) at about 80× real time,
  so its 83 files are a fifth of the work.
- **Accuracy**: against ffmpeg's `ebur128` filter on 15 real files (HE-AAC, AAC-LC, Opus)
  the integrated loudness agrees within 0.05 LU and the true peak within 0.15 dB; unit
  tests check generated sines at 44.1 and 48 kHz, mono and stereo, within 0.1 LU.
- **While singing** the pass waits (the game reports the song it plays to the queue),
  so it never competes with a running song; between songs it continues.
- **Later scans** measure only files whose size or mtime changed (none on a normal
  start), so the pass costs one indexed query.
- **Binary**: +2.3 MiB stripped (Symphonia's MP3, AAC, Vorbis, FLAC, PCM decoders and
  MP4, Ogg, Matroska, WAV readers; `symphonia-opus`; `aac-decoder`; `ebur128`).
- **Index**: four nullable columns on the `media` rows of audio files.

### TCP_NODELAY on both listeners

In `crates/server/src/main.rs`:

- the HTTPS listener uses axum-server's `NoDelayAcceptor` under the rustls acceptor;
- the HTTP listener sets it with `ListenerExt::tap_io`.

Gain:

- cover p95 drops from 42 to 5–11 ms;
- wss connect → welcome drops from 50 to 6 ms;
- the TLS handshake drops from 9 to 5 ms.

Cost: slightly more small packets, which is irrelevant on loopback and a LAN.

### Quick song start

`web/app/src/playback/audio-engine.ts` (`load`, `installFull`), `playback/head.ts`,
`screens/sing.ts`. The approved "middle way" of recommendation 1, for all songs.

**Design.** The audio file is fetched as a stream. As soon as its first bytes are in (sized
for about 20 s of song beyond the start position, from the file size and the chart's
length, plus any ID3 tag), they are decoded on their own with `decodeAudioData` and the
song starts from that "head". The whole file decodes in the background as soon as it has
arrived. When it is done, the engine stops the head's source and starts the whole buffer's
source at the same context time, 200 ms ahead, at the buffer position the head reaches
there. Both times are whole sample frames whose `k / sampleRate` converts back to exactly
`k` (`exactFrame`), so the stop and the start meet without gap or overlap and no
sub-sample interpolation happens; playback starts and seeks are rounded to whole frames
the same way. The playback segment that the clock and the mic mapping use simply
continues: video, scoring and calibration never see the hand-over.

Why not the alternatives:

- **Overlapping chunks, aligned** (decode the file in slices, play them one after
  another): a slice of a compressed file decodes differently from the same part of the
  whole file (no bit reservoir and no overlap state at its start, no container header for
  MP4 and WebM), so every seam would need alignment by search and still differ for a few
  frames. It could free decoded parts already played, but practice seeks backwards would
  then decode again. A prefix needs none of this: it starts where the whole file starts.
- **WebCodecs `AudioDecoder`** (available in Electron 45): it needs our own demuxers for
  MP3, MP4 and WebM and our own gapless trimming, and would then have to match
  `decodeAudioData`'s priming and resampling to keep `#GAP` meaning the same. Not better.

**Why it is exact.** A decoded prefix is bit-identical to the start of the whole decode in
Chromium 156, for every format, up to its last 0–32 frames (the cut frame and the
resampler's look-ahead; the engine trusts the head only up to 0.25 s before its end).
Proof, `pnpm audio-head-e2e` (`shell/e2e/audio-head-e2e.mts`):

- Generated files of every sniffed format: MP3 CBR, VBR, without Xing header, with an
  800 KiB ID3 cover, 22 kHz mono; AAC in MP4 with the index first and last; ADTS AAC; Opus
  in WebM and Ogg; Vorbis; FLAC; WAV PCM; MP3 in WAV. All from one stereo noise signal, so
  any shift shows. Every head is a bit-exact prefix. The MP4 with its index at the end and
  ADTS (sniffed as "unknown") decode whole first.
- The engine's output, recorded through an AudioWorklet with exact context frames, while
  songs are sung through the sing screen: every frame before, across and after the
  hand-over equals the whole decode's sample at the position the engine's playback history
  gives for that frame (12 formats, 76,000–87,000 frames each, 0 differing), also with
  pause and resume on the head, a restart, a seek back within the head, a seek past the
  head before the hand-over, and a head that runs out (a 7 s pause, then exact
  continuation). The song clock against the wall clock moves by 0.00–0.5 ms at the
  hand-over frame, the same as any other frame.
- Every song of the private library (`--library DIR --all`, read only):

| format (sniffed) | songs | start from the head | head ≠ whole decode | whole file first | cannot decode at all |
| --- | --- | --- | --- | --- | --- |
| MP3 | 1,157 | 1,153 | 0 | 4 | 0 |
| AAC in MP4 (192 files named `.mp3` or `.mp4`) | 192 | 183 | 0 | 9 | 0 |
| Opus in WebM | 10 | 10 | 0 | 0 | 0 |
| WAV (MP3 inside) | 2 | 1 | 0 | 0 | 1 (fails as before) |

  "Whole file first" are short songs, a late `#START`, an MP4 with its index at the end (2
  files) or audio taken from a large video file. Load → playable from the head: p50 94 ms, p95 135 ms, max 668 ms. With `--real 2` the
  output test also runs on two real songs per format.

**Safety nets.** Unknown formats, a start the head does not reach by 8 s, short songs and
any head failure decode the whole file first, as before. At every hand-over the head is
compared once more with the whole decode; on a difference (never seen) the hand-over still
continues at the right position and that format decodes whole for the rest of the
session. Until the whole file is decoded the song's length is unknown (`durationMs` is
`Infinity`): the end of the song is only decided after that, and the song overview shows
the chart's end for those first seconds. A seek or resume the head does not reach waits
for the whole buffer; quitting drops the decode still running (`release()`), and nothing
touches the screen later. A file that fails to decode as a whole after its head played
shows the error card then.

**Cost.** 10–46 MiB more peak renderer memory for a moment (see "Song start"); the decode
runs during the first 0.1–3.4 s of the song on a background thread (frame p99 unchanged).

### Instrumentation

Behaviour is unchanged. Added:

- `performance.mark` calls in `web/app/src/main.ts` and `song-select.ts`;
- `SingScreen.loadTimes` in `web/app/src/screens/sing.ts` (now also `audioCompleteMs` and
  `audioFullDecodeMs`), `SingScreen.audioStart` and `AudioEngine.handover`;
- `globalThis.__ugStartup` in `shell/src/main.ts`;
- the harness itself, `shell/e2e/perf.mts` and `shell/e2e/perf-lib.mts`, run with
  `pnpm perf`.

## Recommendations

They are ranked by gain for players. Those not marked done were not applied, because each has a
trade-off that needs a decision.

1. **Start songs without decoding the whole file.** *Done:* the middle way, for all
   songs, see "Quick song start".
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
3. **A soak test for renderer memory.** *Done:* `pnpm soak`; memory levels off, see
   "Memory over 40 songs". The growth below was the Playwright harness.
   - Problem: the renderer grows about 20–30 MiB per song in native memory, with no JS
     leak. 40 songs in an evening could reach 1–1.5 GB if it does not level off.
   - Fix: a `pnpm perf`-style run of 30–40 songs to see whether it plateaus. If it does
     not, reuse one `<video>` element and one AudioContext across songs, or recreate the
     renderer between parties.
   - Cost: test time only, about 2.5 h of playback at normal speed.
   - Suggested: run it once before release.
4. **Make thumbnails after the scan.** *Done:* a background pass after each scan.
   - Problem: the first visit to covers never seen before pays 15–36 ms (p50–p95) per cover on
     the server.
   - Fix: a low-priority background pass after a scan that makes the 256 px size for
     every cover.
   - Cost: about 4 s of one core per 1,000 covers, and the cache is written even for
     songs nobody scrolls to.
   - Suggested: do it, at low priority.
5. **Cap concurrent thumbnail generation, or trim the allocator.** *Partly done:* the
   background passes end with `malloc_trim`; there is no cap.
   - Problem: making thumbnails on up to 6 blocking threads leaves the server at
     49–58 MiB RSS instead of about 23.
   - Fix: a semaphore of 2 around `thumbs::make`, or `malloc_trim` after a burst.
   - Cost: a cold first screen gets slower with the semaphore.
   - Suggested: leave it unless the server's memory matters (for example on a small
     device).
6. **Let browsers keep thumbnails.** *Done* as suggested.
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
8. **Make the list query use its index.** *Done:* `s.is_primary = 1`, and one query fills a
   whole page's values.
   - Problem: `list_songs` (`crates/server/src/library/query.rs:124`) filters on
     `s.is_primary` rather than `s.is_primary = 1`, so SQLite does not use the
     `(is_primary, artist_key, title_key)` index and sorts in a temp B-tree. Each of the
     120 rows then needs its own `song_values` query (`fill_values`).
   - Measured: the query itself takes under 1 ms either way; a page is 3–5 ms end to
     end.
   - Suggested: optional. It is only worth doing with a larger change to the list query.
9. **Strip the release binary.** *Done* in packaging only (`[profile.dist]`).
   - Problem: the release binary carries 4 MiB of symbols.
   - Fix: `strip = "symbols"` in the release profile.
   - Cost: backtraces lose symbol names.
   - Suggested: strip only in packaging, not in `cargo build`.

Looked at and not worth changing:

- **Sprites.** Gone since 0.4.0: the geckos are drawn as SVG.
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
pnpm perf --library /path/to/songs                    # everything, 3 runs (~25 min, plus ~5 min preparing the data dir)
pnpm perf --library /path/to/songs --seed ~/ug-perf-seed   # keep the prepared data dir for later runs
pnpm perf --library /path/to/songs --only select      # one section
pnpm perf --library /path/to/songs --only server,start --cold   # cold disk cache (needs no root)
pnpm soak --library /path/to/songs                    # 40 songs in a row, memory after each (75 min)
pnpm audio-head-e2e -- --library /path/to/songs --all # quick start: every song's head vs its whole decode (~20 min)
```

- Before each series, check `uptime` and close heavy programs. The load is printed with
  every table.
- Results that depend on this machine:
  - the 58 Hz frame pacing is the compositor's;
  - the tmpfs data directory makes index writes faster than on disk.
- The harness never writes to the library. It uses temporary data directories under
  `$TMPDIR` and closes every Electron and server process it starts.
