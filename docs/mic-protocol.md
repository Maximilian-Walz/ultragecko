# Phone microphone protocol

Phones on the local network act as karaoke microphones. Each phone does pitch
detection itself and sends small timestamped pitch frames, not audio, to the
ultragecko server. The server passes them on to host UIs.

Source of truth for the message types is `crates/server/src/protocol.rs`.
`web/pitch/src/protocol.ts` (`@ultragecko/pitch`) mirrors it for the web pages (phone page and game UI).

## Transport

| Listener | Bind | Serves |
| --- | --- | --- |
| HTTPS, default port 8443 | `0.0.0.0` | `/mic` phone page, `/ws/mic`, static assets, `/guest/v1` (song search and queue for guests, see `docs/queue-api.md`) |
| HTTP, default port 8080 | `127.0.0.1` | `/` game UI, `/debug/mics` mic debug page, `/api/v1` (including `/api/v1/queue`), `/ws/host`, `/qr.svg`, `/mic`, `/ws/mic` |

Browsers only allow `getUserMedia` (and AudioWorklet and Wake Lock) in a
secure context. A page loaded from `http://<lan-ip>` is not one, so phones use
HTTPS with a self-signed certificate:

- The certificate is generated on the first run. It is ECDSA P-256 and valid
  for 800 days, with the serverAuth EKU, because Apple rejects certificates
  valid for more than 825 days or without that EKU. Its SANs cover
  `localhost`, `127.0.0.1` and every LAN IPv4 address.
- It is stored in `--cert-dir` (default `certs/` in the data directory)
  as `cert.pem` and `key.pem`, together with `cert-meta.json`, which lists
  the covered names and the expiry.
- The server reuses the certificate across restarts so the phone's one-time
  "accept the warning" decision sticks. It regenerates the certificate only
  when a current LAN IP is not covered or expiry is less than 30 days away.
  A new certificate keeps all previously covered names.

Everything works offline: there is no CA, no ACME and no internet access.

Each WebSocket message is one JSON text frame with a `"type"` field in
`snake_case`.

## Host clock

The server's clock counts milliseconds (as `f64`) since the server process
started. It is monotonic. All `*_ms` timestamps in the protocol use this clock
unless noted otherwise.

Clients estimate `offset = host_clock - local_clock` NTP-style:

1. The client sends `ping {id, t0}`, where `t0` is the local clock (`performance.now()`).
2. The server replies `pong {id, t0, t1, t2}`. `t1` is host-clock receive
   time and `t2` is host-clock send time.
3. On receipt at local time `t3`:
   `rtt = (t3 - t0) - (t2 - t1)` and `offset = ((t1 - t0) + (t2 - t3)) / 2`.

A sync round is 8 pings, 40 ms apart. The client keeps the sample with the
smallest RTT, since it was least delayed by queuing. Rounds repeat every 5 s.
After each round the phone reports its result with `sync`.

## `/ws/mic`: phone and server

Phone to server:

| type | fields | notes |
| --- | --- | --- |
| `hello` | `name`, `user_agent`, `sample_rate` (Hz), optional `device_id`, optional `gecko` | First message. The server ignores frames until it arrives. `device_id` is a random id the phone keeps in its localStorage (≤64 chars), so the game can recognise a phone across reconnects and restarts and keep its player and latency offset. `gecko` is how the player looks: `{color, pattern, patternColor, crest}` (`web/pitch/src/gecko/avatar.ts`); a malformed one counts as none, and the game then uses the gecko the name gets. |
| `gecko` | `gecko` | The singer changed their gecko. Hosts get the phone's `mic_connected` again. |
| `ping` | `id` (u32), `t0` (local ms) | Clock sync. |
| `sync` | `rtt_ms`, `offset_ms` | Best sample of the latest round, shown on hosts. |
| `frames` | `frames: [PitchFrame]` | One batch about every 20 ms. |
| `active` | `active` (bool) | The singer switched the microphone on or off. Off, the phone stays connected but records and sends nothing. The game keeps the setting and may change it too; the phone reads it back as `you.active` (`docs/queue-api.md`). |

`PitchFrame`:

| field | type | meaning |
| --- | --- | --- |
| `t_host_ms` | f64 | Capture time in host-clock ms. This is the centre of the analysis window. |
| `midi` | f32 or `null` | Fractional MIDI note (69.0 = A4 = 440 Hz). `null` means unvoiced: silence, noise or unclear. |
| `level` | f32 | RMS of the analysis window, linear full scale (0 to 1). |

Frames come at the detector hop of about 10 ms, so about 100 frames per
second and about 2 frames per batch.

Server to phone:

| type | fields | notes |
| --- | --- | --- |
| `welcome` | `mic_id`, `host_time_ms` | Sent on connect. Ids are unique per server run. |
| `pong` | `id`, `t0`, `t1`, `t2` | See above. |

### Limits

`/ws/mic` is open to every device on the network, so the server bounds what a
phone can send (`crates/server/src/relay.rs`, `Limits`):

- A message larger than 32 KiB closes the connection. A normal batch is about
  2 frames of at most about 90 bytes of JSON each, about 200 bytes; 32 KiB
  leaves room for a phone whose send timer was throttled for a few seconds.
- A batch keeps at most its newest 256 frames. Frames with a non-finite time
  are dropped, `midi` outside 0 to 160 becomes `null`, `level` is clamped to
  0 to 1.
- `name` is cleaned (control and invisible formatting characters removed,
  whitespace collapsed) and cut to 24 characters, `user_agent` to 256.
  `device_id` must be 8 to 64 characters of `[A-Za-z0-9_-]`; anything else
  counts as no id.
- A connection may send 120 messages per second on average, 300 in a burst;
  more are dropped, and more than 400 dropped in one second close it (close
  code 1008). A phone sends about 50 batches per second plus 8 pings every
  5 s.
- At most 32 mic connections in total and 4 per client address (`503` before
  the upgrade otherwise); loopback clients have no per-address limit.
- At most 256 distinct phones (`device_id`, else the name) per server run,
  16 per address. A new phone over the limit is closed with code 1008.
- A write to a phone or host that does not complete within 5 s closes that
  connection. A host that falls more than 512 events behind skips the oldest.
- Malformed messages are ignored; at most one log line per 10 s per
  connection.
- The HTTPS listener accepts at most 256 connections, 32 per address, and
  closes connections that send no complete request headers within 15 s.

If the server receives nothing on a connection for 15 s, it closes it.
Phones send frames continuously, so this only happens when a phone sleeps or
loses the network. On close, the phone reconnects with backoff (0.5 s
doubling to 5 s), sends `hello` again and gets a new `mic_id`.

### A phone that slept

A phone in a pocket stops the page, often without telling it. The phone page
(`web/mic/src/mic.ts`, `wake.ts`) recovers by itself, without a reload:

- **Connection:** when the page is shown again or the network returns, it
  connects at once instead of waiting for the backoff. An open connection on
  which nothing was heard for 12 s (6 s right after waking) is replaced: a
  sleeping phone's socket can look open long after it died. An attempt that
  does not open within 6 s is given up. After three attempts in a row that
  never opened it tries every 10 s. These use `Date.now`, because
  `performance.now` stands still while some phones sleep.
- **Microphone:** if the track has ended or is muted, the audio context is not
  running, or no frame came for 3 s, the microphone is opened again, at most
  every 10 s by itself. Some browsers only allow that in a tap; until it works
  the page shows "Tap to turn the microphone on again".
- **Queue and songs:** the event stream has its own check (`alive` events,
  `docs/queue-api.md`).

If the phone's system has thrown the page away altogether, the browser loads it
anew, and Start has to be tapped once more.

## `/ws/host`: host UI and server

Host to server: `ping {id, t0}`. This is the same clock sync as on phones, so
a host UI can compare frame timestamps with "now".

Server to host:

| type | fields |
| --- | --- |
| `snapshot` | `phone_url`, `host_time_ms`, `mics: [MicInfo]`. Sent on connect. |
| `mic_connected` | `mic: MicInfo`. Treat it as an upsert, because it may repeat a mic from the snapshot. |
| `mic_sync` | `mic_id`, `rtt_ms`, `offset_ms` |
| `mic_frames` | `mic_id`, `server_rx_ms`, `frames: [PitchFrame]` |
| `mic_active` | `mic_id`, `active` |
| `mic_disconnected` | `mic_id` |
| `pong` | `id`, `t0`, `t1`, `t2` |

`MicInfo` has these fields: `mic_id`, `name`, `user_agent`, `sample_rate`,
`remote_addr`, `rtt_ms`, `offset_ms`, `device_id` and `gecko` (null if the phone sent none). `rtt_ms` and `offset_ms` are `null` until the
phone's first sync.

## Timing on the phone

1. The AudioWorklet feeds 128-sample blocks to the wasm detector
   (`crates/pitch-wasm`). The detector uses a 2048-sample window (about 43 ms
   at 48 kHz) and a hop of about 10 ms.
2. Each frame's time is the window centre in AudioContext seconds. The
   worklet anchors sample 0 at `currentTime` of the first block it analyses.
3. The main thread maps context time to `performance.now()`. For every
   worklet message, it takes `arrival_time - ctx_time_at_end_of_block` and
   keeps the minimum over a sliding window of about 5 s.
4. It adds the clock-sync offset to get `t_host_ms`.

Not compensated: the input latency from the microphone hardware to the
worklet. The web platform does not expose it, and on phones it is probably
around 5 to 30 ms. A host that scores against song time should apply a
per-device or calibrated input latency.

Frame age is host-clock "now" minus `t_host_ms` when a host sees a frame. It
adds up to about half a window (21 ms), plus hop alignment (0 to 10 ms), plus
batching (0 to 20 ms), plus the network and relay time. The input latency
above comes on top of that.

## Running the spike

```sh
. ~/.cargo/env
pnpm install                                  # once
pnpm --dir web/mic build                      # builds the wasm and web/mic/dist
cargo run -p ultragecko-server                # or: cargo build --release -p ultragecko-server
```

Release builds embed `web/mic/dist` (and the game UI, `web/app/dist`), so the
binary runs on its own. Debug builds read the folders from disk on every
request. `--web-dir <dir>` serves the mic pages and `--ui-dir <dir>` the game
UI from any folder. Other flags: `--https-port`, `--http-port` (0 picks a free
port; the real ports are printed in the `ULTRAGECKO_READY {json}` line),
`--cert-dir`, `--advertise-ip` and `--exit-on-stdin-close`.

To test with a real phone:

1. Put the phone on the same Wi-Fi.
2. Open `http://127.0.0.1:8080/debug/mics` on the host and scan the QR code.
3. Accept the certificate warning. In Chrome that is Advanced → Proceed. In
   Safari it is Show Details → visit this website.
4. Enter a name and tap Start. The host page shows the pitch trail, RTT,
   clock offset and frame age.
5. If the phone cannot connect, the host firewall may be blocking TCP 8443.

Automated end-to-end test, using headless Chromium with a fake microphone
fed from WAV files generated by ffmpeg:

```sh
pnpm --dir web/mic build && pnpm --dir web/mic e2e
```
