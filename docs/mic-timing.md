# Microphones: timing model

How a sung pitch ends up at the right song time, for local microphones and for phones,
and what the per-mic latency offset and its calibration cover. Code: `web/app/src/mics/`
(capture, phones, calibration), `web/app/src/sing/scoring.ts` (song time, scorer), the
shared detector in `web/pitch/` (`@ultragecko/pitch`, also used by the phone page).

## One reference clock

Every pitch frame, local or phone, is converted on arrival to a `MicFrame`
(`mics/types.ts`) stamped with **`refCtx`: the AudioContext render time of the music
that was audible when the sound was captured.** Song playback (`AudioEngine`) renders
into the same AudioContext, so song time follows directly:

```
songMs = engine.songMsAtCtx(refCtx)
```

`songMsAtCtx` looks the time up in the engine's playback history (the last few
start/seek/pause segments: song position `songMs` was rendered at `ctxStart` until
`ctxEnd`). So a frame that arrives late (phones) or was captured just before a seek or a
pause still maps to the song position that was playing when it was sung, and frames
captured while nothing was playing map to nothing. Arrival time never enters scoring.
The quick start's hand-over from the decoded head to the whole buffer
(`docs/game-ui.md`, "Sing screen timing model") adds no segment: it happens at an exact
sample frame on the same context timeline, so the segment just continues. Start times
and offsets are whole sample frames, so playback copies samples without interpolation.

The display clock (A/V offset) is not involved: it shifts what is *drawn*, not what is
heard.

### Local microphones

`getUserMedia` with echo cancellation, noise suppression and auto gain off, captured in
the playback AudioContext (`mics/local.ts`). Stereo devices are split into L and R mics.
Each channel runs the pitch-detector AudioWorklet, which stamps each frame with the
context time of its analysis window's centre (`frameCtx`). Then

```
refCtx = frameCtx − inputLatency − (baseLatency + outputLatency)
```

- `inputLatency`: `track.getSettings().latency`, the capture delay the browser reports
  (Chromium on Linux: 10 ms for most devices). The samples in a block were captured this
  long before the block reached the graph.
- `baseLatency + outputLatency`: how long after rendering a sample is heard, as the
  browser reports it for the context.

So "the frame was captured at render time X" becomes "the singer was hearing the music
rendered at X − output latency".

### Phones

Phones run the same detector and stamp frames in **host time** (server clock, ms),
`t_host_ms`, using their own clock sync with the server (`docs/mic-protocol.md`). The
game keeps a second clock sync on `/ws/host` (`ClockSync`, resynced every 3 s), which
gives the offset between host time and the page's `performance.now()`:

```
perf   = t_host_ms − hostOffset
refCtx = audibleCtxAtPerf(perf)
```

`audibleCtxAtPerf` (`playback/clock.ts`) uses `getOutputTimestamp()` (context time
audible at a known `performance.now()`), so it already includes the output latency: the
result is the render time of the music audible at that moment. A phone's own capture
latency is not reported by its browser; it is part of the calibrated offset.

Phones send ~20 ms batches; frames may arrive out of order or after a reconnect. The
scorer does not care about arrival order (next section). On a disconnect the phone
drops frames produced while offline; the lane indicator shows "Phone disconnected"
and the phone reconnects with the same `device_id`, so it keeps its key, its player
and its offset.

## The per-mic latency offset

What the reported numbers cannot see goes into one number per mic, `offsetMs` in
settings (`mics.<key>.offsetMs`, keyed by a stable mic key, so it survives restarts):

- the speakers/TV/AV receiver delay beyond what the browser reports (HDMI audio, TV
  sound processing and Bluetooth are often 50–250 ms);
- the sound's way from speaker to singer and from singer to mic (≈3 ms per metre);
- capture buffering the browser does not report (USB mics, wireless receivers, phones);
- the singer's own reaction to the music (not calibrated: the calibration measures the
  equipment, not the person).

It is given to the scorer as `latency_ms`, which subtracts it from every frame's song
time. Range ±1000 ms, adjustable in mic setup (25 ms steps, 5 ms with Shift). All
channels of one input device get the same offset.

Mic keys: local `local:<device label>#mono|L|R` (labels, not deviceIds: Chromium salts
deviceIds per origin, and the UI's origin includes the port the shell picks freely);
phones `phone:<device_id>` (a random id the phone keeps in its localStorage), else
`phone-name:<name>`.

## Calibration

Mic setup → "Calibrate latency" (`mics/calibration.ts`, tone schedule in
`mics/calibration-schedule.ts`):

1. An 11.65 s recording of 12 tones (160 ms, alternating E5/A5, irregular gaps of
   720–1060 ms) is played **through an `AudioEngine`**, like a song, so every tone has
   a song time and frames map to it exactly like singing does.
2. For every connected, active mic (a player), frames are collected for the whole
   recording plus 600 ms.
3. Per tone: in a window from 150 ms before to 850 ms after the tone, find where its pitch
   class (±0.6 semitone) starts: the first matching frame from which at least 70 % (and at
   least 5) of the frames in the next 80 ms match. The measured delay is that frame's time
   plus 6 ms (the detector reports a tone slightly early) minus the tone's start. Only the
   start counts: a room's echo changes a tone's end, length and centre.
4. Result: the median delay over the tones heard; spread = 1.4826 × the median absolute
   deviation (a robust standard deviation).
5. Applied only if at least 9 of 12 tones were heard and the spread is at most 10 ms;
   otherwise the screen shows the measurement and why it was not applied (too quiet,
   inconsistent: echo, noise, a mic that hears another mic's speaker…).

Alternating pitches and uneven gaps mean a late echo is never mistaken for a later tone
(same pitch tones are ≥1.4 s apart, more than the 850 ms searched).

## Scoring clock

`PlayerScoring` (`sing/scoring.ts`) feeds frames to one `Scorer` per player
(`@ultragecko/game-wasm`, crates/core) as `(songMs, midi, level)`, and each animation
frame calls

```
scorer.advanceTo(engineSongNow − offsetMs − slack)
```

with `slack` = 250 ms for local mics and 440 ms for phones (a stalled Wi-Fi). A beat is
decided `max_lateness_ms` (60 ms) after that, or as soon as a frame that much newer than the
beat has arrived. One mic's frames come in order, so while they flow the bars turn into
hit/miss one delivery delay + 60 ms after singing (phones: usually 100–200 ms); until then they are drawn as "provisional". Frames older than
the decided horizon are rejected (counted as `too_late`), which is also what makes
seeking safe:

- **forward**: advancing decides the jumped-over beats; nothing was sung there, so they
  count as not sung;
- **backward**: the replayed part is already decided; its frames are too late and
  ignored, so nothing scores twice;
- **pause**: song time stops, frames captured during the pause map to no song time
  (the engine's history ends at the pause), resume continues;
- **restart**: new scorers, and frames from before the restart are dropped
  (`notBeforeCtx`).

Free seeking (←/→, 10 s) marks the run as practice (no highscores). Skipping a long
instrumental pause (Enter) jumps to 3 s before the next note, skips no notes and keeps
the run eligible.

## Measured

`shell/e2e/sing-e2e.mts` (fake capture devices, see CONTRIBUTING.md) checks the whole path.
With fake devices nothing is acoustic, so the test cannot measure a real room's loop
latency; it checks that the model is consistent (marker-aligned perfect singing scores
~10000 on Hard, a 300 ms delay is measured as 300 ms and compensated), and logs the
latencies the browser reports and how old frames are when they arrive. Real hardware
needs the calibration (Microphones & players → Calibrate latency).
