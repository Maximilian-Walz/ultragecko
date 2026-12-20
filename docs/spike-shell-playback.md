# Spike: Electron shell for karaoke playback (Linux)

Status: spike finished 2026-12-18. Question: is an Electron (Chromium) shell on Linux a
solid base for UltraStar-style playback? Can it play the media found in old song libraries,
and can background video and the note/lyric overlay stay tightly synced to the audio clock?

**Short answer:** yes, with two caveats. (1) About half of the legacy *video* containers
(AVI, MPG, FLV, WMV) and HEVC do not play at all and need a conversion step. All audio
formats play. (2) On the NVIDIA test machine every video is decoded in software, because
Chromium has no hardware video decode on NVIDIA under Linux. Even so, 1080p60 H.264 and
VP9 played at a steady 60 Hz with few or no dropped frames. Audio-clock-driven sync works:
overlay and video both follow one clock, and steady-state A/V error is usually below one
video frame. Details, caveats and open items follow.

> **Later changes (game UI task, 2026-12-18).** The spike code now lives on in the game:
> `web/app/src/playback/` (audio engine kept, video sync controller replaced, see
> "Video sync controller, revisited" at the end), the shell starts the Rust server and loads
> the UI from it, and the `ugmedia://` protocol, the interactive spike page and
> `--spike-report` are gone. Their replacement for sync measurements is
> `--sync-check` (real library songs through the real sing screen); see `docs/game-ui.md`.
> The commands below describe the spike as it was.

## What was built

| Path | What |
| --- | --- |
| `scripts/gen-test-media.sh` | ffmpeg generator. Writes 60 s test clips to `testdata/generated/{video,audio}`. Each clip has a big running timecode, a frame counter, a full-white flash in the first 100 ms of every 2 s, and a 1 kHz beep in the same windows. |
| `web/app/src/playback/audio-engine.ts` | **Keeper.** `AudioEngine`, the master clock. Decodes with `decodeAudioData` and plays through `AudioBufferSourceNode`. `songTimeMs(perfNow)` comes from `getOutputTimestamp()` (latency-compensated), interpolated with `performance.now()` and low-pass smoothed. Also provides play/pause/seek and `latency()` diagnostics. |
| `web/app/src/playback/video-sync.ts` | **Keeper (needs tuning).** `VideoSync` slaves a muted `<video>` to the clock. Supports `#VIDEOGAP`, playbackRate nudges, "seek ahead and wait" for large jumps, learned seek/play latency, and measures presented-frame drift with `requestVideoFrameCallback`. |
| `web/app/src/overlay/overlay.ts`, `demo-song.ts` | Canvas 2D note highway and karaoke lyric wipe, drawn from song time. Notes start on every beep. A beat marker (top right) lights in the same 100 ms windows as the video flash. |
| `web/app/src/spike/stage.ts` | Wires clock, video and overlay into one rAF loop. Holds the HUD stats (fps, frame-time p50/p95/p99, drift now/avg/max, dropped frames, latency, overlay draw cost). |
| `web/app/src/spike/report.ts` | The automated checks run in `--spike-report` mode. |
| `web/app/src/main.ts`, `index.html` | Interactive spike page: video/audio pickers, `#VIDEOGAP` input, play/pause (Space), ±5 s (arrow keys), ±10 s, seek to 30 s. Hover the bottom bar to show the controls. |
| `shell/src/main.ts` | Electron main process. Security settings: contextIsolation on, nodeIntegration off, sandbox on, all permissions denied, no popups or navigation, CSP in the page. Autoplay without a user gesture. F11/Esc toggle fullscreen, `--fullscreen` starts in it. Loads the Vite dev URL (`--dev-url`) or `web/app/dist`. |
| `shell/src/media-protocol.ts` | `ugmedia://media/...` serves the media root with HTTP Range support. This is a spike-only stand-in for the Rust server. |
| `shell/src/preload.ts` | Exposes `window.ultragecko` (`mediaBase`, plus a `spike` API in report mode). |
| `shell/src/spike-report.ts` | Report mode. Reads GPU info (`app.getGPUFeatureStatus()`, `getGPUInfo`, a text dump of `chrome://gpu`) and decoder names per media player via the DevTools protocol `Media` domain. Runs the page checks, takes screenshots with `capturePage`, writes `report.json` and `report.md`, then exits. |

### Commands

```sh
pnpm install                              # Electron 45 downloads its binary lazily on first run (no postinstall)
scripts/gen-test-media.sh                 # ~2.5 min, ~450 MB into testdata/generated/ (--force regenerates)

# interactive, dev (two terminals)
pnpm --filter @ultragecko/app dev
pnpm --filter @ultragecko/shell dev       # = tsc && electron . --dev-url=http://localhost:5173  (add --devtools)

# interactive, built UI
pnpm --filter @ultragecko/app build && pnpm --filter @ultragecko/shell start

# automated report (needs the built UI; ~5 min; shows an unfocused 1280x720 window)
pnpm --filter @ultragecko/app build
pnpm --filter @ultragecko/shell spike-report
#   -> testdata/generated/spike-report/{report.md,report.json,chrome-gpu.txt,gpu-info.json,screenshot-*.png}
# options (append after `--` or call `npx electron .` in shell/):
#   --report-dir=DIR  --sync-seconds=N (default 20)  --only=SUBSTRING
#   --spike-window=inactive|shown|hidden  --ozone-platform=x11 (force XWayland)
```

## Test machine

- A desktop Linux distribution with a Wayland session, one 1920x1080 display at 59.96 Hz
  (xrandr).
- A 2016 mid-range NVIDIA GPU (6 GB) with the proprietary driver. No VA-API driver installed.
- A 12-thread desktop CPU of the same era.
- Electron 45.8.2, Chromium 156.0.8078.159, Node 24.
- Audio: AudioContext at 48 kHz (default output device; nobody listened). `baseLatency` 10.7 ms, `outputLatency` 32–45 ms (it varies by run). Measured `currentTime − audible time` was 38–54 ms.

## Results (verbatim from the runs)

All runs: window shown but unfocused (`showInactive`), 1280x720, overlay running,
`backgroundThrottling: false`. Sync statistics cover 20 s per video after a 2 s warm-up,
with the audio from `beep.mp3` as the master clock. Full outputs are in
`testdata/generated/spike-report*/` (gitignored).

### Final native-Wayland run (`testdata/generated/spike-report/report.md`)

Generated 2026-12-18T11:29:00.382Z. Electron 45.8.2 (Chromium 156.0.8078.159), linux x64, window mode `inactive`, default (auto).

Session: {"XDG_SESSION_TYPE":"wayland","WAYLAND_DISPLAY":"wayland-0","DISPLAY":":0"}

Displays: 1920x1080 @ 0 Hz ×1 (primary)

Page: {"devicePixelRatio":1,"viewport":"1280x720","screen":"1920x1080","visibility":"visible","hasFocus":false}; idle rAF ≈ 59.88 Hz (p50 16.70 ms, p99 17.70 ms)

Audio: {"sampleRate":48000,"baseLatencyMs":10.67,"outputLatencyMs":40,"measuredPipelineMs":44.14,"clockSource":"outputTimestamp"}

#### GPU

```
{
 "2d_canvas": "enabled",
 "direct_rendering_display_compositor": "disabled_off_ok",
 "gpu_compositing": "enabled",
 "multiple_raster_threads": "enabled_on",
 "opengl": "enabled_on",
 "rasterization": "enabled",
 "raw_draw": "disabled_off_ok",
 "skia_graphite": "disabled_off",
 "trees_in_viz": "disabled_off",
 "video_decode": "enabled",
 "video_encode": "disabled_software",
 "vulkan": "disabled_off",
 "webgl": "enabled",
 "webgpu": "enabled",
 "webgpu_on_vk_via_gl_interop": "enabled",
 "webnn": "disabled_off"
}
```

chrome://gpu excerpts:

```
Canvas: Hardware accelerated
Compositing: Hardware accelerated
Rasterization: Hardware accelerated
Video Decode: Hardware accelerated
Video Encode: Software only. Hardware acceleration disabled
Vulkan: Disabled
WebGL: Hardware accelerated
GL implementation parts	(gl=egl-angle,angle=opengl)
Display type	ANGLE_OPENGL
GL_RENDERER	ANGLE (NVIDIA Corporation, <GPU model>/PCIe/SSE2, OpenGL ES 3.2 NVIDIA <driver version>)
XDG_SESSION_TYPE	wayland
Ozone platform	wayland
Accelerated video encode has been disabled, either via blocklist, about:flags or the command line. | Disabled Features: video_encode
Vulkan Information
WARNING:media/gpu/vaapi/vaapi_wrapper.cc:130] : Should skip nVidia device named: nvidia-drm
```

Hardware video decode profiles listed by chrome://gpu: **none**

#### Audio formats

| file | canPlayType | decodeAudioData | decode ms | beep onset err ms | engine clock (song/wall ms) | <audio> plays | HAVE_ENOUGH_DATA | currentTime +s | decoder | error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| beep.mp3 | probably | yes | 197.3 | 0.10 | 1508.0/1500.1 | yes | yes | 1.46 | SymphoniaAudioDecoder |  |
| beep.ogg | probably | yes | 222.3 | 0.10 | 1497.7/1500.1 | yes | yes | 1.46 | SymphoniaAudioDecoder |  |
| beep.opus | probably | yes | 194.2 | 0.10 | 1495.6/1500.1 | yes | yes | 1.46 | OpusAudioDecoder |  |
| beep.m4a | probably | yes | 239.3 | 0.10 | 1497.3/1500.1 | yes | yes | 1.46 | FFmpegAudioDecoder |  |
| beep.flac | probably | yes | 186.7 | 0.10 | 1501.6/1500.1 | yes | yes | 1.46 | SymphoniaAudioDecoder |  |
| beep.wav | maybe | yes | 172.6 | 0.10 | 1501.3/1500.0 | yes | yes | 1.46 | SymphoniaAudioDecoder |  |


#### Video formats

| file | canPlayType | MediaCapabilities supp/smooth/powerEff | plays | HAVE_ENOUGH_DATA | currentTime +s (2 s) | decoded frames | size | video decoder | platform (HW) decoder | error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| h264_aac_720p30.mp4 | probably | y/y/n | yes | yes | 1.94 | 63 | 1280x720 | FFmpegVideoDecoder | false |  |
| h264_aac_1080p60.mp4 | probably | y/y/n | yes | yes | 1.94 | 121 | 1920x1080 | FFmpegVideoDecoder | false |  |
| h264_aac_720p30.mkv | probably | y/y/n | yes | yes | 1.95 | 62 | 1280x720 | FFmpegVideoDecoder | false |  |
| hevc_aac_720p30.mp4 | "" | n/n/n | **no** | yes | 1.94 | 0 | 0x0 | – | – |  |
| vp8_vorbis_720p30.webm | probably | y/y/n | yes | yes | 1.94 | 63 | 1280x720 | VpxVideoDecoder | false |  |
| vp9_opus_720p30.webm | probably | y/y/n | yes | yes | 1.93 | 63 | 1280x720 | VpxVideoDecoder | false |  |
| vp9_opus_1080p60.webm | probably | y/y/n | yes | yes | 1.93 | 120 | 1920x1080 | VpxVideoDecoder | false |  |
| av1_opus_720p30.webm | probably | y/y/n | yes | yes | 1.93 | 63 | 1280x720 | Dav1dVideoDecoder | false |  |
| av1_aac_720p30.mp4 | probably | y/y/n | yes | yes | 1.93 | 62 | 1280x720 | Dav1dVideoDecoder | false |  |
| xvid_mp3_640x360p25.avi | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4:  |
| divx3_mp3_640x360p25.avi | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4: ; FFmpegDemuxer: open context failed; PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN 12: media/filters/ffmpeg_demuxer.cc:1285 |
| mpeg1_mp2_352x240p30.mpg | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4: ; FFmpegDemuxer: open context failed; PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN 12: media/filters/ffmpeg_demuxer.cc:1285 |
| mpeg2_mp2_720x576p25.mpg | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4: ; FFmpegDemuxer: open context failed; PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN 12: media/filters/ffmpeg_demuxer.cc:1285 |
| h263_mp3_640x360p25.flv | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4: ; FFmpegDemuxer: open context failed; PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN 12: media/filters/ffmpeg_demuxer.cc:1285 |
| h264_aac_720p30.flv | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4: ; FFmpegDemuxer: open context failed; PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN 12: media/filters/ffmpeg_demuxer.cc:1285 |
| wmv2_wma2_640x360p25.wmv | "" | n/n/n | **no** | **no** | – | – | – | – | – | MediaError 4: ; FFmpegDemuxer: open context failed; PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN 12: media/filters/ffmpeg_demuxer.cc:1285 |


#### Sync and frame pacing (overlay running; 8/20 s measured after 2 s warm-up)

Presented drift = media time of the composited video frame − (song time at that frame's expected display time + VIDEOGAP). The callback fires on a frame's first display, so with perfect sync it lies in (−refresh interval, 0], i.e. about (−16.7, 0] at 60 Hz. Controller drift = video.currentTime − (target + bias), sampled per rAF.

| file | fps | frame ms p50/p95/p99/max | >20 ms / >25 ms frames | presented drift ms mean [min, max] | ctl drift ms mean / max\|abs\| | video frame ms | dropped/total frames | rate nudges | hard seeks | start→sync ms | audio vs perf clock ppm | clock jitter raw/smoothed ms | overlay draw ms p50/p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| (no video, baseline) | 59.9 | 16.70/16.80/16.80/34.7 | 1 / 1 | NaN [NaN, NaN] | NaN / NaN | NaN | 0/0 | 0 | 0 | – | 6 | 2.52/2.43 | 0.100/0.200 |
| h264_aac_720p30.mp4 | 59.8 | 16.70/16.80/16.80/50.0 | 3 / 3 | -5.7 [-61.8, 9.0] | -5.9 / 45.3 | 33.3 | 8/601 | 133 | 0 | 196 | -79 | 2.03/1.98 | 0.100/0.500 |
| h264_aac_1080p60.mp4 | 59.8 | 16.70/16.80/16.90/35.7 | 5 / 5 | -3.7 [-7.4, -1.5] | 1.7 / 5.5 | 16.7 | 4/1200 | 0 | 0 | 198 | 100 | 2.29/2.27 | 0.100/0.700 |
| h264_aac_720p30.mkv | 59.9 | 16.70/16.80/16.80/36.1 | 3 / 3 | -8.0 [-58.5, 13.3] | -6.3 / 45.3 | 33.0 | 8/600 | 135 | 0 | 519 | -139 | 2.11/2.07 | 0.100/0.500 |
| vp8_vorbis_720p30.webm | 59.9 | 16.70/16.80/17.00/34.9 | 2 / 2 | -9.0 [-55.3, 16.2] | -4.1 / 33.5 | 33.0 | 4/600 | 68 | 0 | 544 | -198 | 4.20/4.15 | 0.100/0.200 |
| vp9_opus_720p30.webm | 60.0 | 16.70/16.80/16.80/16.9 | 0 / 0 | -9.4 [-12.2, -7.5] | 0.1 / 2.3 | 33.0 | 0/600 | 0 | 0 | 207 | -87 | 1.68/1.63 | 0.100/0.200 |
| vp9_opus_1080p60.webm | 59.7 | 16.70/16.80/16.80/83.3 | 3 / 3 | -7.9 [-23.9, -5.3] | -0.5 / 11.2 | 17.0 | 6/1200 | 0 | 0 | 196 | -108 | 2.38/2.30 | 0.100/0.300 |
| av1_opus_720p30.webm | 59.9 | 16.70/16.80/16.80/35.5 | 4 / 3 | -5.9 [-9.3, -3.1] | -0.7 / 3.9 | 33.0 | 0/600 | 0 | 0 | 198 | 150 | 2.53/2.49 | 0.100/0.400 |
| av1_aac_720p30.mp4 | 60.0 | 16.70/16.80/16.80/33.4 | 1 / 1 | -2.7 [-6.3, -1.1] | 0.5 / 3.2 | 33.3 | 0/600 | 0 | 0 | 396 | -6 | 3.83/3.75 | 0.100/0.200 |


#### Seeking while playing

Times from the seek call: audio audible at the new position, video 'seeked', and display time of the first of 5 consecutive presented frames within 45 ms of the audio.

| file | from → to s | audio audible ms | video seeked ms | in sync ms | drift after ms mean / max\|abs\| |
| --- | --- | --- | --- | --- | --- |
| h264_aac_720p30.mp4 | 21.9 → 30 | 61 | 39 | 159 | -10.2 / 36.5 |
| h264_aac_720p30.mp4 | 31.8 → 5 | 61 | 87 | 163 | -11.1 / 41.3 |
| h264_aac_1080p60.mp4 | 21.9 → 30 | 63 | 57 | 177 | -11.4 / 32.8 |
| h264_aac_1080p60.mp4 | 31.7 → 5 | 61 | 172 | 742 | -7.9 / 39.2 |
| h264_aac_720p30.mkv | 21.9 → 30 | 61 | 32 | 184 | 6.2 / 7.8 |
| h264_aac_720p30.mkv | 31.7 → 5 | 61 | 93 | 147 | 1.8 / 22.8 |
| vp8_vorbis_720p30.webm | 21.9 → 30 | 61 | 38 | 159 | 1.8 / 2.7 |
| vp8_vorbis_720p30.webm | 31.7 → 5 | 61 | 60 | 166 | -5.7 / 6.7 |
| vp9_opus_720p30.webm | 21.9 → 30 | 61 | 16 | 155 | 3.3 / 4.0 |
| vp9_opus_720p30.webm | 31.7 → 5 | 61 | 48 | 165 | -16.6 / 43.5 |
| vp9_opus_1080p60.webm | 21.9 → 30 | 61 | 37 | 242 | -13.7 / 36.9 |
| vp9_opus_1080p60.webm | 31.8 → 5 | 61 | 113 | 211 | -10.1 / 21.3 |
| av1_opus_720p30.webm | 21.9 → 30 | 71 | 247 | 1662 | 18.6 / 51.1 |
| av1_opus_720p30.webm | 33.2 → 5 | 61 | 303 | 761 | 34.4 / 63.8 |
| av1_aac_720p30.mp4 | 21.9 → 30 | 61 | 216 | 1326 | -3.0 / 17.3 |
| av1_aac_720p30.mp4 | 32.9 → 5 | 61 | 317 | 1227 | 26.5 / 50.2 |

### Same checks under XWayland (`--ozone-platform=x11`), sync and seek tables

Header: Generated 2026-12-18T11:14:24.026Z. Electron 45.8.2 (Chromium 156.0.8078.159), linux x64, window mode `inactive`, x11. Displays: 1920x1080 @ 59.96284484863281 Hz ×1 (primary)

#### Sync and frame pacing (overlay running; 8/20 s measured after 2 s warm-up)

Presented drift = media time of the composited video frame − (song time at that frame's expected display time + VIDEOGAP). The callback fires on a frame's first display, so with perfect sync it lies in (−refresh interval, 0], i.e. about (−16.7, 0] at 60 Hz. Controller drift = video.currentTime − (target + bias), sampled per rAF.

| file | fps | frame ms p50/p95/p99/max | >20 ms / >25 ms frames | presented drift ms mean [min, max] | ctl drift ms mean / max\|abs\| | video frame ms | dropped/total frames | rate nudges | hard seeks | start→sync ms | audio vs perf clock ppm | clock jitter raw/smoothed ms | overlay draw ms p50/p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| (no video, baseline) | 59.9 | 16.70/16.80/16.80/16.8 | 0 / 0 | NaN [NaN, NaN] | NaN / NaN | NaN | 0/0 | 0 | 0 | – | -107 | 1.57/1.53 | 0.100/0.200 |
| h264_aac_720p30.mp4 | 60.0 | 16.70/16.80/16.80/33.2 | 1 / 1 | -10.1 [-16.7, -3.7] | -0.2 / 3.7 | 33.3 | 0/600 | 0 | 0 | 394 | -179 | 3.39/3.09 | 0.100/0.200 |
| h264_aac_1080p60.mp4 | 60.0 | 16.70/16.80/16.80/16.8 | 0 / 0 | -7.0 [-12.7, -2.1] | 1.0 / 3.1 | 16.7 | 0/1199 | 0 | 0 | 207 | -115 | 1.75/1.67 | 0.100/0.200 |
| h264_aac_720p30.mkv | 59.9 | 16.70/16.80/16.80/33.4 | 1 / 1 | -4.5 [-63.1, 10.3] | -3.4 / 43.8 | 33.0 | 6/600 | 92 | 0 | 510 | 15 | 2.57/2.51 | 0.100/0.200 |
| vp8_vorbis_720p30.webm | 60.0 | 16.70/16.80/16.80/33.4 | 1 / 1 | -7.2 [-63.6, 8.6] | -5.1 / 50.4 | 33.0 | 5/601 | 117 | 0 | 417 | -166 | 1.81/1.75 | 0.100/0.200 |
| vp9_opus_720p30.webm | 59.8 | 16.70/16.80/16.80/33.4 | 4 / 4 | -11.5 [-53.0, 14.8] | -1.8 / 39.4 | 33.0 | 3/600 | 43 | 0 | 607 | -129 | 3.34/2.92 | 0.100/0.200 |
| vp9_opus_1080p60.webm | 60.0 | 16.70/16.80/16.80/16.8 | 0 / 0 | -5.8 [-48.6, 7.2] | -3.1 / 40.0 | 17.0 | 9/1200 | 90 | 0 | 189 | -99 | 2.19/2.15 | 0.100/0.200 |
| av1_opus_720p30.webm | 60.0 | 16.70/16.80/16.80/16.8 | 0 / 0 | -6.5 [-15.2, 0.9] | -1.4 / 4.3 | 33.0 | 0/601 | 0 | 0 | 226 | 81 | 2.31/2.26 | 0.100/0.200 |
| av1_aac_720p30.mp4 | 60.0 | 16.70/16.80/16.80/16.8 | 0 / 0 | -13.9 [-21.7, 14.2] | 0.1 / 35.9 | 33.3 | 1/600 | 17 | 0 | 202 | -42 | 2.14/2.10 | 0.100/0.300 |


#### Seeking while playing

Times from the seek call: audio audible at the new position, video 'seeked', and display time of the first of 5 consecutive presented frames within 45 ms of the audio.

| file | from → to s | audio audible ms | video seeked ms | in sync ms | drift after ms mean / max\|abs\| |
| --- | --- | --- | --- | --- | --- |
| h264_aac_720p30.mp4 | 21.9 → 30 | 61 | 34 | 154 | 4.3 / 5.6 |
| h264_aac_720p30.mp4 | 31.7 → 5 | 61 | 89 | 155 | 2.8 / 3.2 |
| h264_aac_1080p60.mp4 | 21.9 → 30 | 61 | 47 | 166 | -6.4 / 9.1 |
| h264_aac_1080p60.mp4 | 31.7 → 5 | 61 | 174 | 761 | -10.7 / 39.3 |
| h264_aac_720p30.mkv | 21.9 → 30 | 61 | 28 | 169 | -17.8 / 47.5 |
| h264_aac_720p30.mkv | 31.7 → 5 | 62 | 66 | 150 | -6.0 / 27.1 |
| vp8_vorbis_720p30.webm | 21.9 → 30 | 71 | 36 | 161 | -5.7 / 28.0 |
| vp8_vorbis_720p30.webm | 31.7 → 5 | 71 | 66 | 162 | -6.3 / 32.6 |
| vp9_opus_720p30.webm | 21.9 → 30 | 61 | 12 | 166 | -18.5 / 47.7 |
| vp9_opus_720p30.webm | 31.8 → 5 | 61 | 61 | 130 | -13.9 / 44.3 |
| vp9_opus_1080p60.webm | 21.9 → 30 | 61 | 23 | 164 | -8.2 / 11.2 |
| vp9_opus_1080p60.webm | 31.7 → 5 | 71 | 121 | 175 | -12.5 / 47.5 |
| av1_opus_720p30.webm | 21.9 → 30 | 61 | 244 | 1504 | 10.3 / 57.6 |
| av1_opus_720p30.webm | 33.1 → 5 | 61 | 247 | 327 | 39.4 / 63.3 |
| av1_aac_720p30.mp4 | 21.9 → 30 | 61 | 209 | 1030 | 1.6 / 42.1 |
| av1_aac_720p30.mp4 | 32.6 → 5 | 51 | 239 | 290 | 9.1 / 45.3 |

### How to read the drift numbers

- **Presented drift** compares the media time of the frame the compositor shows against
  the song time at that frame's `expectedDisplayTime` (from `requestVideoFrameCallback`).
  This is what the viewer sees, as far as the browser knows. A frame is reported on its
  first display, so perfect sync lies in (−16.7, 0] ms at 60 Hz. Negative means the video
  is late.
- **Controller drift** is `video.currentTime` against the target. In steady state it is
  ±2–6 ms.
- The beep-onset check decodes each audio file and finds the 2 s beep. It lands within
  0.1 ms (the detection resolution) for every format, MP3 and AAC included. So
  encoder-delay/gapless trimming is correct, and `#GAP` values will mean the same as in
  USDX.
- The engine's own clock advanced 1497.5–1504.6 ms per 1500 ms of wall time in the 1.5 s
  audio-format checks. Over 20 s, the audio clock against `performance.now()` drifted by
  roughly −180 to +180 ppm (single runs reached ±800–1750 ppm in the first seconds after
  start). Raw clock jitter (max deviation from a straight line) was 1.6–3.5 ms in most
  sessions and up to 10 ms in a few baseline sessions right after start-up. Smoothing
  removes little of that, so the deviation is slow wander, not frame-to-frame noise.

## Answers

### 1. Which formats play natively, which need transcoding?

| Kind | Plays in Electron 45 / Linux | Notes |
| --- | --- | --- |
| Audio: MP3, Ogg Vorbis, Opus, AAC/M4A, FLAC, WAV | **all yes**, via `decodeAudioData` and `<audio>` | Chromium 156 decodes MP3/Vorbis/FLAC/WAV with *Symphonia* (Rust), Opus with libopus, AAC with FFmpeg. Decoding 60 s took 166–252 ms. |
| H.264 in MP4 / MKV | yes (software, FFmpeg) | MKV plays even though Chromium is not usually thought of as an MKV player. |
| VP8, VP9 (WebM) | yes (software, libvpx) | |
| AV1 (WebM and MP4) | yes (software, dav1d) | Seeks are slow (200–320 ms) with this encoder's ~5 s GOP. See risks. |
| H.265/HEVC (MP4) | **no** | `canPlayType` returns "". Electron/Chromium has HEVC only through platform (hardware) decoders, and there are none here. The element still reaches HAVE_ENOUGH_DATA and plays the *audio* track with 0 video frames, which is a trap for any "did it load" check. |
| MPEG-4 Part 2 (Xvid, DivX 3) in AVI | **no** | AVI demuxer not built in. |
| MPEG-1/2 in MPG/VOB | **no** | Demuxer not built in. |
| FLV (H.263 or even H.264) | **no** | Container not built in. The H.264 one can be remuxed. |
| WMV/ASF | **no** | |

**Recommendation: convert once at import, in the Rust server, with ffmpeg.** Store the
result next to the song (or in a cache keyed by file hash). Rules:

- Supported codec in an unsupported container (H.264/AAC in FLV, AVI or MOV): **remux**
  to MP4 with `-c copy -movflags +faststart`. The 60 s 720p FLV took 0.10 s.
- Unsupported codec (Xvid, DivX, MPEG-1/2, WMV, H.263, HEVC): **transcode** to H.264 MP4
  (`libx264 -preset veryfast -crf 23`, `-g` ≈ 2 s for fast seeks, video-only, since the
  background video is muted anyway). Measured for 60 s clips on this 12-thread CPU:
  Xvid 640x360 1.5 s, MPEG-2 720x576 2.2 s, WMV2 640x360 1.3 s, HEVC 720p 4.7 s. A whole
  song is therefore seconds to tens of seconds, which is fine as a background import job.
  VP9 or AV1 output would be smaller but cost far more CPU and decode harder.
  H.264 is the safe target.
- On-the-fly transcoding by the local server (fragmented MP4 over HTTP) also works in
  principle; the Xvid clip encoded at `ultrafast` in 0.78 s, about 77x realtime. It does
  not suit karaoke, though: seeking within a live transcode is awkward, and song preview
  and medley modes seek constantly. Use it only as a fallback ("first play while the
  import job is still running"). I did not build or test playing a live transcode in
  Electron.
- Decide what to convert with ffprobe on the server rather than `canPlayType`. As the
  HEVC case shows, the browser's own answers can mislead.

### 2. How tight is audio/video/overlay sync? Is frame pacing smooth at 60 Hz?

- **Refresh rate:** the display ran at 59.96 Hz (xrandr). The measured rAF interval was
  p50 16.70 ms (≈59.9 Hz). On Wayland `screen.getPrimaryDisplay().displayFrequency`
  reports **0**. Under XWayland it reports 59.96. So measure the rate from rAF and don't
  trust the API on Wayland.
- **Frame pacing** with the overlay running was p50 16.70 / p95 16.80 / p99 16.80–17.0 ms
  in nearly every session on both Wayland and X11, including 1080p60 software decode.
  Typical sessions had 0–4 frames over 20 ms in 20 s, i.e. single missed vsyncs. The
  exceptions are the unexplained stalls described under risks.
- **Overlay:** Canvas 2D draw cost was p50 0.1 ms, p99 0.2–0.4 ms. That leaves ~16 ms of
  headroom, so there is no case for WebGL for the highway and lyrics. Keep Canvas 2D and add
  a WebGL layer only if particle or shader effects need it. The overlay draws for
  `songTimeMs(rAF time + measured compositor lead)`. The lead (`expectedDisplayTime − rAF
  time`, ~13–17 ms) comes from the video frame callbacks, so overlay and video aim at the
  same presentation instant. The screenshots taken on flash moments show the video flash
  frame, the lit beat marker and the note reaching the now line together.
- **Audio clock:** latency-compensated through `getOutputTimestamp()`. That value agreed with
  `baseLatency + outputLatency` within a few ms. Wander is 1.6–3.5 ms in most sessions,
  up to ~10 ms right after start-up.
- **Video vs audio, steady state:** see the presented drift columns. The video either locks
  cleanly or hunts:
  - Clean lock, typically 1080p60 and some 720p30 sessions: drift stays within about
    [−17, +1] ms with 0 rate nudges.
  - Hunting, some 720p30/25 fps sessions: the bias trim and the rate nudges chase
    Chromium's frame cadence. Most samples stay within ±20 ms, but excursions reach −50 to
    −64 ms with 40–140 nudges and 2–12 dropped frames per 20 s.

  Without the bias trim (an earlier iteration, `currentTime` control only) playback was
  always smooth, but in some sessions the shown frame sat a whole video frame (~30 ms) late.
  **This controller is the main unfinished piece.** Chromium's video renderer tolerates
  some drift to keep its cadence, so `video.currentTime` alone does not tell you which frame
  is on screen. Steering on presented frames fights that algorithm. Either way the error
  stays within about one to two video frames. Perceptually that is fine (lip-sync
  detection thresholds are ~45 ms audio-leading, ~125 ms audio-lagging), and background
  video in karaoke is far less sensitive than lips.
- **Seeking while playing** (jump to 30 s, then back to 5 s):
  - Audio is audible at the new position after 51–72 ms. That is a 10 ms scheduling lead
    plus the ~40–50 ms output pipeline.
  - The video `seeked` event fires after 10–175 ms for H.264/VP8/VP9 and 200–320 ms for
    AV1.
  - The video is back in sync (first of 5 consecutive frames within 45 ms) after typically
    130–200 ms. Worst cases were 560–760 ms for 1080p60 or long GOPs, and 1.0–1.9 s for
    AV1 with its 5 s GOP.
  - Seeking uses "park ahead and wait": pause, seek to target + 1.5× the learned seek
    latency + 30 ms, then play when the audio arrives. A plain seek-to-target always landed
    late by the seek latency and then needed ~1 s of nudging.

### 3. Wayland / Linux specifics

- **Native Wayland works.** Electron 45 already defaults to `--ozone-platform-hint=auto`,
  so nothing needs to be set. `chrome://gpu` shows "Ozone platform: wayland" with GPU
  compositing, GPU rasterization and WebGL enabled (ANGLE on OpenGL ES 3.2, NVIDIA
  proprietary driver).
- **Forcing X11 must be done on the command line** (`--ozone-platform=x11`).
  `app.commandLine.appendSwitch` in main is too late. The browser process stays on
  Wayland, the GPU process gets x11 and segfaults three times, and Chromium falls back to
  software compositing. Frame pacing was still fine in that broken state, which shows how
  much CPU headroom there is.
- **No hardware video decode** on NVIDIA. `chrome://gpu` claims "Video Decode: Hardware
  accelerated", but it lists **no decode profiles**, logs `vaapi_wrapper: Should skip
  nVidia device named: nvidia-drm`, and every player used `FFmpegVideoDecoder`,
  `VpxVideoDecoder` or `Dav1dVideoDecoder` with `kIsPlatformVideoDecoder=false`.
  `MediaCapabilities.powerEfficient` was false everywhere, which agrees. Intel and AMD
  (VA-API) were not tested. Chromium's VA-API path on Linux has historically needed
  feature flags (`AcceleratedVideoDecodeLinuxGL` etc.). Treat HW decode as a bonus, not a
  requirement. On this 2016-era GPU and CPU, software decode of 1080p60 H.264/VP9 held 60 fps.
- **Fullscreen:** `--fullscreen` gives a 1920x1080 viewport with clean pacing (rAF p50
  16.70, p99 16.80, max 16.80 over 300 frames) on both native Wayland and XWayland. The
  F11 handler (`before-input-event`) did *not* react to synthetic DevTools-protocol key
  events. I could not test a real key press without taking over the user's session, so F11
  is **unverified**.
- **Vsync:** rAF is locked to the 59.96 Hz display on both backends. I saw no tearing in
  screenshots, but that is not much evidence, and VRR was not tested.
- **Hidden windows distort everything.** With `show: false`, even with
  `backgroundThrottling: false`, rAF ran at **1 Hz** (frame time 1016 ms). Video frame
  callbacks almost stopped, seeks never completed, and the A/V numbers were nonsense
  (−927 ms). Report mode therefore shows the window unfocused (`showInactive`) by default.
  `--spike-window=hidden` is kept to demonstrate this.
- Harmless log noise on Wayland: "`--ozone-platform=wayland` is not compatible with
  Vulkan" (Vulkan is unused) and `wayland_wp_color_manager` "Unable to set image transfer
  function" (the compositor's color-management protocol). Neither had a visible effect.

### 4. Verdict

**Electron is a sound base for this game,** and I would continue with it:

- One clock drives everything, and that is easy and precise with Web Audio
  (`getOutputTimestamp`). Decoding through Symphonia/FFmpeg handled every audio format
  with sample-accurate gaps.
- The supported video formats cover modern libraries (H.264, VP8/9, AV1). The legacy
  formats can be handled once by ffmpeg in the Rust server we are building anyway.
- 60 Hz pacing with software 1080p60 decode and a Canvas 2D overlay has plenty of headroom.
- Native Wayland works.

Caveats, in order of importance:

1. **Import-time conversion is mandatory** for AVI, MPG, FLV, WMV and HEVC. These are a
   large share of old UltraStar libraries, so the server needs a conversion queue and a
   status UI from the start.
2. **Video sync is good but not exact.** Chromium does not let us choose which frame is on
   screen. We steer a black box through `currentTime`/`playbackRate`/seek and observe it
   via `requestVideoFrameCallback`. Expect ±1 video frame, with occasional transient
   excursions to ~60 ms while the controller hunts. The controller needs another iteration:
   probably drop the bias trim for frame rates below the refresh rate, or make it
   one-shot.
3. **Display/TV latency is not visible to the browser.** Every number here is up to
   `expectedDisplayTime`. A TV adds 20–100+ ms to video *and* overlay relative to audio.
   We need a user-facing A/V calibration offset, as USDX has. It fits naturally as a
   constant in `songTimeMs()` for visuals.
4. Software decode only on NVIDIA/Linux: fine on this machine, but weak laptops with
   1080p60 VP9/AV1 may struggle. Converting at import to H.264 (cheapest to decode) at
   most 1080p30 gives a safety margin.
5. The window must stay visible. A covered or minimized window loses frame callbacks and
   video stalls (see risks). For a fullscreen game that is acceptable.

**Should we consider libmpv instead?** Not based on this data. mpv would play every legacy
format and do display-synced frame timing (`video-sync=display-resample`), and that is
its real advantage. But embedding it under a web UI on Wayland means a native video
surface beneath a transparent Chromium window, or rendering mpv into a texture and
shipping frames across processes. Both are fragile on Wayland and add a native dependency
on Windows too. The import-conversion approach gets us the format coverage. The remaining
sync error (≤1–2 frames on a muted background video) doesn't justify the cost. Revisit
if the sync controller cannot be tuned to stay within one frame, or if users insist on
playing unconverted files instantly.

## What I could not verify / risks

- **Unexplained rendering stalls in two of the three full Wayland runs.**
  - Run 1: during the MKV session one frame took 13.3 s (fps 13.2).
  - Run 2: rAF stopped completely during the two AV1 sessions. Fps was 40 and 0, and
    seeks never completed.
  - Isolated reruns of the same files (2× MKV, 1× AV1) were clean, and so were the final
    Wayland run (quoted above) and the XWayland run.

  The desktop was in normal use during the runs. My best guess is that the compositor
  stopped sending frame callbacks to the unfocused window (covered, or desktop switch),
  which is the same symptom as the hidden-window test. I could not confirm this. Report mode
  now logs `visibilitychange`, but the compositor may not report occlusion that way. If this happens
  in fullscreen in the real game, it would be a serious bug. **Retest on an idle desktop
  and in fullscreen.**
- F11 with a real keyboard (see above).
- Hardware decode on Intel/AMD VA-API, and on Windows. Only NVIDIA on Linux was tested.
- Displays other than 60 Hz (120/144 Hz, VRR) and HiDPI scaling. Only 1920x1080 @ 1x,
  60 Hz was tested.
- Long songs: decoding 4–5 min of audio up front (expected ~1 s and ~90 MB of float PCM)
  was not measured. Only 60 s clips were tested.
- The remux/transcode outputs were timed but not played back in Electron. They are
  ordinary H.264 MP4 files like the tested ones, but that is still unverified.
- Perceptual sync. Everything here is the browser's own timing model, which covers neither
  speaker nor display latency. No external measurement (photodiode, microphone) was done.
- `MediaCapabilities.decodingInfo()` logged "Failed to parse video contentType …; codecs="
  for the containers without a codecs string. That is only a warning (Chromium says "not
  supported").

## Files

- Code: `shell/**`, `web/app/**`, `scripts/gen-test-media.sh`.
- Generated (gitignored): `testdata/generated/{video,audio}/`, and reports in
  `testdata/generated/spike-report*/`. Those are the final Wayland run, `-x11`, `-hidden`,
  and `-wayland-run2` (the run with the AV1 stall).

## Video sync controller, revisited (game UI task)

The spike's acceptance numbers came from synthetic clips. On real library videos the old
controller "hunted": 30–60 ms excursions on 29.97 fps material, and one song in a 230 ms
limit cycle. Measured with `--sync-check` (real songs through the real sing screen, Electron
on native Wayland, 60 Hz panel). Cause, from the per-frame traces:

- 29.97 fps on a 60 Hz display: Chromium holds a 2:2 cadence, so at `playbackRate` 1 the
  presented drift ramps by ~1 ms/s and drops back one frame (~33 ms) when Chromium repeats a
  frame. That sawtooth is correct behaviour and cannot be removed without resampling.
- The old controller treated it as error: continuous ±8 ms `playbackRate` nudges from a
  low-passed `currentTime` drift plus a bias trim from the presented drift. Each nudge
  broke the cadence, each bias step became a new `currentTime` error: a limit cycle.

New controller (`web/app/src/playback/video-sync.ts`): `playbackRate` stays exactly 1; the
median presented drift of 1.5 s windows is compared with a band around −refresh/2 (±
refresh/2 + 6 ms, widened by half a video frame when the video rate divides the display rate);
outside it, one timed corrective pulse at 1 ± 0.04, then a settle pause. Hard resyncs only
beyond 150 ms.

Before = old controller, 30 s from 40 s into each song; after = new controller, 60 s from
30 s. Reports: `testdata/generated/sync-check/{before,after,after-rerun}/report.md`.

| song (real library video) | fps | before: drift mean [min, max] ms, >30 ms %, rate changes | after: same |
| --- | --- | --- | --- |
| Song A | 25 | −11.2 [−28.1, 21.7], 0 %, 26 | −1.6 [−13.2, 14.7], 0 %, 0 |
| Song B | 25 | −6.4 [−19.1, 2.4], 0 %, 1 | −3.1 [−15.5, 6.0], 0 %, 0 |
| Song C | 29.97 | −9.1 [−41.2, 15.0], 6.6 %, 42 | −1.7 [−22.1, 20.0], 0 %, 1 |
| Song D | 25 | −7.8 [−17.0, 1.1], 0 %, 0 | −13.3 [−23.1, −1.1], 0 %, 0 (rerun¹) |
| Song E | 29.97 | −11.1 [−30.8, 8.3], 2.6 %, 12 | −3.3 [−24.4, 22.8], 0 %, 1 |
| Song F | 25 | −15.6 [−30.7, −4.3], 0.3 %, 4 | −2.8 [−35.3, 27.0], 0.7 %, 2 |
| Song G | 29.97 | −10.5 [−36.6, 6.8], 9.5 %, 23 | −11.1 [−30.6, 18.0], 1.9 %, 1 |
| Song H | 29.97 | −3.2 [−228.8, 126.3], 30.9 %, 328, 1 hard seek | −13.3 [−31.6, 5.7], 3 %, 0 |
| Song I | 30 | – | −9.1 [−11.7, −4.1], 0 %, 0 |
| Song J | 30 | – | −26.3 [−43.1, −9.6], 7.8 %, 1 (rerun¹) |

¹ In the main "after" run the whole renderer stopped producing frames for ~25 s (song D)
and for the full minute (song J): `requestAnimationFrame` stopped too, so it was the
compositor/session, not the player (the same happened once in an earlier run). Both songs
were rerun separately (`after-rerun`).

What remains: 29.97 fps videos keep the one-frame sawtooth (range ≈ ±20 ms around the band
centre). With the widened band a constant offset of up to about one video frame is not
corrected on cadence-locked videos (song J sits at −26 ms); that is the price of not
fighting the cadence. Only measured on this machine's 60 Hz Wayland panel.
