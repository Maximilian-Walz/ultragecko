# Party song queue

Guests at a party join with their phone (the QR code in the game's microphone setup opens
`https://<lan-ip>:8443/mic`). Besides the microphone, the phone page has a **Songs** tab
(search the library, song details, "Add to queue") and a **Queue** tab (what plays now, what
comes next, who added it). The game UI shows the queue in song select, starts the next song
and offers it after the results screen.

Source of truth: `crates/server/src/queue/` (`mod.rs`: state, rules, persistence;
`routes.rs`: HTTP). The TypeScript mirror of the JSON types is `web/pitch/src/queue.ts`.

## Two listeners, two APIs

| Listener | Prefix | Who | Can do |
| --- | --- | --- | --- |
| HTTPS, all interfaces (phones) | `/guest/v1` | any device on the LAN | search the library, one song's summary and cover image; read the queue; add, move and remove **its own** entries; vote, request songs, join the line-up, choose its own duet part |
| HTTP, `127.0.0.1` only | `/api/v1/queue` | the game UI | everything: add without caps, move/remove any entry, clear, start/stop songs, report lane scores, settings |

The full `/api/v1` (song files including `.txt`, audio and video, settings, highscores, scan
control, problems, stats) is **not** served on the HTTPS listener. Everything the HTTPS
listener answers: `/` (redirect to `/mic`), `/mic`, the phone page's static assets, `/ws/mic`
and `/guest/v1/…` below. The mic debug page (`host.html`) is refused there. A server test
(`lan_listener_exposes_only_the_phone_surface` in `crates/server/src/main.rs`) requests the
loopback-only endpoints on the LAN router and expects every one to fail.

## Identity

Each phone page keeps a random device id in local storage (`ultragecko.deviceId`, 24 hex
characters; the server accepts 8–64 of `[A-Za-z0-9_-]`). It is the same id the microphone
sends in `hello`, so the game can tell which lane a guest sings. Guest requests send it in
the `X-Device-Id` header; the event stream, which cannot send headers, as `?device=`.

- The id is never sent to other guests. Views are rendered per guest with `mine` flags.
- The guest's name is sent with each add (1–24 characters after trimming, collapsing
  whitespace and dropping control and invisible formatting characters such as bidi
  overrides) and stored on the entry.
- This is identification, not authentication: on a home network that is enough to stop one
  guest from removing another's song by accident or casually. Anyone who can read another
  phone's local storage could act as that phone.

## Rules

- **Order:** arrival order; the host may move any entry anywhere. A guest may only swap one
  of their entries with their own previous or next entry (`up`/`down`), so nobody can jump
  ahead of other guests.
- **Ownership:** guests remove and move only their own entries (`403 not_yours` otherwise).
  The host can change everything.
- **Per-guest cap:** a guest may have at most `max_per_guest` songs waiting (1–20, set in the
  game's settings: "Songs & votes per guest"). 0 is "Auto", the game's default: about 12 waiting songs
  shared between the phones here, 1–5 each (a phone counts until 10 minutes after it was last
  seen). `you.max` is the cap now. Songs that were sung or removed no longer count; queued songs
  stay when the cap drops. `409 limit_reached`. The host has no cap.
- **Votes:** a guest has as many votes as their cap. A vote moves a song up one place; not for
  the next song, one's own song, or the same song twice. It is spent until that song was sung
  or removed, then it comes back. `you.votes_left` is never negative when the cap drops.
- **Requests:** songs the library does not have (`requests`), most wanted first. The same title
  and artist (ignoring case and punctuation) is one request: another guest only raises `count`,
  the same guest again gets `409 already_requested`. At most 200, 10 per guest, 80 characters a
  field. An optional `note` ("as a duet", "the live version") is kept per guest and shown with the
  request (`notes`, each text once); asking again with another note replaces one's own. One goes
  when the host ticks it off or the library has the song (`409 in_library` when asking for it).
  With a note neither applies: another version may be meant, so only the host removes it.
- **Flags** (`crates/server/src/queue/flags.rs`): songs somebody says something is wrong with
  (`flags`, only for the game), kept in `queue.json` until the host ticks them off; no song file
  changes. A report has an optional `reason` (`ends_early`, `timing`, `notes`, `lyrics`, `sound`,
  `video`; absent: something else or not said), a `note` (at most 200 characters) and `at_ms`, where
  in the song it was. The same person with the same reason replaces their note; a reason or note
  completes a report that had neither and keeps its `at_ms`. At most 300 songs (`409 flags_full`),
  20 reports a song (`409 already_flagged`) and 20 songs per guest (`409 limit_reached`).
- **No duplicates:** a song can be in the queue once (`409 already_queued`); guests also
  cannot queue the song that is playing.
- **Only playable songs** can be added (`422 not_playable`).
- **Queue size:** at most 100 entries (`409 queue_full`).
- **Queue off:** with "Song queue" off in the game's settings, guests get
  `403 queue_disabled` when adding; browsing still works.
- **Rate limit:** adds per client address are a token bucket (burst 5, one more every
  10 s): `429 rate_limited` with `Retry-After`. Different device ids from one address share
  the budget. Removes and moves have their own bucket per address (burst 20, one more every
  0.5 s). At most 4 guest library requests (search, song, cover) run at once; more wait.
- **Live streams:** at most 4 open event streams per address; a fifth closes the oldest
  (phones that slept or reloaded leave stale connections behind).
- **Input:** bodies must be `Content-Type: application/json` (`415` otherwise, so a plain
  HTML form on another site cannot post) and at most 4 KiB (64 KiB for the game's list of
  players; `413`, refused before the body
  is read); song ids must be 24 hex
  characters; search text at most 100 characters; page size at most 60.

## Now playing

The game reports what it plays:

- When a song starts, `POST /api/v1/queue/playing {song_id, entry_id?}`. With `entry_id`
  (started from the queue) that entry leaves the queue and becomes "now playing" with its
  "added by". Without, the first entry for the same song leaves the queue if there is one
  (a queued song started from song select counts as sung); otherwise the song plays
  without an entry.
- While singing, about once a second, `PUT /api/v1/queue/playing/lanes` with each lane's
  player name, colour, gecko, score and mic key. Guests see all lanes; the lane sung with their
  phone (`mic_key` = `phone:<device id>`) has `mine: true`. Lanes are not persisted.
- The game reports the **seats** of the players who sing every song (player number and
  microphone) and which phones are switched off (`inactive`) with
  `PUT /api/v1/queue/seats` whenever they change. A guest sees the latter as `you.active`
  (absent until the game has said): when it turns false the phone page lets go of the
  microphone, when it turns true it listens again. The switch on the phone goes the other
  way as `active` on `/ws/mic` (`docs/mic-protocol.md`); the game keeps the setting.
  A guest whose phone is a player's microphone (`mic_key` = `phone:<device id>`) gets
  `you.player` (the lowest player number if the phone is several players), so the phone
  page can say "Player 2" before a song starts; the gecko is the phone's own. Seats are not persisted.
- When the song ends (finished, finished early or quit), `DELETE /api/v1/queue/playing`.
  When the game UI starts, it calls `DELETE /api/v1/queue/playing?requeue=true`: a song
  still marked as playing was interrupted (UI reload or crash) and goes back to the front
  of the queue.

## Line-up

Who sings the next song (`crates/server/src/queue/lineup.rs`). It works the same with the
queue switched off and is not persisted.

- Before a song (and on the results screen, for the next queued one) the game opens the
  line-up with `PUT /api/v1/queue/lineup {song_id, entry_id?, players}`: `players` are all its
  players, `{mic_key, name, connected, place?}` each. One with a `place` (0–8) sings every
  song: it joins by itself, there, whenever it connects; the place is given to others last. Opening it again for the same song and entry
  keeps who joined; for another song it starts empty, under a new `id`. The entry stays in the
  queue until the song starts.
- The game sends the players again whenever one changes (`PUT /lineup/players`). A singer who
  is not connected keeps the place; one who is no player any more loses it.
- There are nine **places**. Joining takes the first free one, leaving frees
  it and moves nobody. The server hands them out, so of two simultaneous joins for the last
  place exactly one gets it (`409 lineup_full`).
- Only connected players can join (`409 not_a_player`). A guest can only be their own phone
  (`phone:<device id>`); the game can add and remove anyone.
- Joining names the line-up's `id`: once the song has started or another line-up is open, a
  late tap is refused (`409 lineup_closed`).
- The guest who queued the song joins by themselves, once, if their phone is a connected player:
  as `waiting`, until they say they are ready by joining again. They can leave. Waiting alone
  does not start the game's countdown.
- In a duet (`voices` has the voices' names) joining may name a `part` (0-based voice); joining
  again changes it. The game asks only when somebody has not chosen, see "Duet parts".
- `full`: every place is taken, or every connected player has joined. The game's countdown
  follows it.
- It ends when the song starts (`POST /playing`), when the game closes it
  (`DELETE /lineup`) or restarts, and when the library no longer has the song.

`QueueView.lineup` (absent when none is open):

```json
{
  "id": 12,
  "song": {"id": "…", "title": "…"},
  "entry_id": 11,
  "places": [{"name": "Anna", "connected": true, "mine": true, "waiting": false, "part": 1}, null, null, null, null, null, null, null, null],
  "slots": [0, 1],
  "full": false,
  "can_join": true,
  "voices": ["Anna", "Ben"]
}
```

`slots` are the places to show: the taken ones and as many free ones as connected players
could still take. `mine` and `can_join` (the game counts this phone as a connected player) are for guests; the
game's view has each singer's `mic_key` instead, which guests never see.

## Duet parts

The line-up is over once the song starts, but the game may still ask who sings which part before
the music plays. While it asks, `now_playing.parts` is there, and a singer can choose on their
phone too:

- The game opens the question with `PUT /api/v1/queue/playing/parts`, sets a part chosen on the
  computer with `POST` and ends it with `DELETE`. It follows the phones' choices through the
  event stream.
- A guest sets only their own part, with `POST /guest/v1/playing/part {part}`: `409 parts_closed`
  once the song runs, `409 not_a_singer` if their phone does not sing it.
- Not persisted; it ends with the song at the latest.

## Persistence

The state (entries with their owners, now playing, settings) is written atomically to
`<data-dir>/queue.json` after every change, so the queue survives a reload of the game UI
and a restart of the server. An unreadable file is renamed to `queue.json.bad` and the
queue starts empty.

When the song folder is switched at runtime (`PUT /api/v1/library`, see
`docs/library-api.md`), the queue follows the new library: once its first scan
ends, entries and the song playing now whose song id is not in it are dropped
(ids are content hashes, so a song present in both libraries stays).

## Guest API (`/guest/v1`, HTTPS listener)

Errors use the library API's body: `{"error": {"code", "message"}}`.

| Method and path | Purpose |
| --- | --- |
| `GET /songs?q=&sort=&order=&limit=&offset=&duet=&origin=&keyword=` | Search; same matching, sorts and `duet`, `origin` and `keyword` filters as `/api/v1/songs` (`origin` and `keyword` at most 100 characters; empty means all). `limit` 1–60 (default 30). Returns `Page<GuestSong>`. |
| `GET /origins` | Every origin with its song count, as `GET /api/v1/origins`: `{"items": [{value, count}]}`, empty when the library has none. The phone's filter sheet offers them ("Library") when there are two or more. |
| `GET /keywords` | Every `#TAGS` keyword with its song count, as `GET /api/v1/keywords`; empty when the library has none (the filter sheet then has no "Tag" choices). |
| `GET /songs/{id}` | One `GuestSong`. |
| `GET /songs/{id}/cover` | The cover image (index-resolved, like `/api/v1/songs/{id}/cover`; `Cache-Control: private, max-age=3600`); `?w=<px>` returns a cached thumbnail as described in `docs/library-api.md`, and the phone page adds `&v=<cover_version>` so a replaced cover gets a new URL. No other file kind exists here. |
| `GET /queue` | `QueueView` for the device in `X-Device-Id` (without the header: no `mine`, no `you`). |
| `POST /queue/{entry_id}/vote` | Vote a song up, see "Rules". Returns the `QueueView`. |
| `POST /requests` `{title, artist, name, note?}` | Ask for a song that is not in the library. Returns the `QueueView`. |
| `POST /flags` `{song_id, name, reason?, note?}` | Say that something is wrong with a song, see "Flags". Returns the `QueueView`. |
| `POST /playing/part` `{part}` | Choose one's own part (0-based voice) while the game asks, see "Duet parts". Returns the `QueueView`. |
| `POST /lineup` `{lineup_id, join, part?}` | Join (`true`) or leave (`false`) the open line-up with this phone, see "Line-up". Returns the `QueueView`; counts as an edit for the rate limit. |
| `GET /queue/events?device=ID` | Server-Sent Events: an event `queue` with the `QueueView` now and after every change; an event `alive` every 10 s, so a phone that slept notices a dead stream (it opens a new one after 25 s without any event). |
| `POST /queue` `{song_id, name}` | Add (needs `X-Device-Id`). `201` with the `QueueEntry`. |
| `DELETE /queue/{entry_id}` | Remove one of your entries. Returns the `QueueView`. |
| `POST /queue/{entry_id}/move` `{direction: "up" \| "down"}` | Swap with your own previous/next entry (no-op at the ends). Returns the `QueueView`. |

`GuestSong` is a reduced `SongSummary` (no paths, library ids, problem counts or codecs;
`cover_version`, `display_title`, `display_artist`, `keywords` and `tags` as in
`docs/library-api.md`, "Song tags"):

```json
{"id": "e1becfe1ca852dce46819223", "title": "Paper Moon Radio (Live)", "display_title": "Paper Moon Radio",
 "artist": "Otto Starling", "display_artist": "Otto Starling", "year": null,
 "languages": [], "genres": [], "editions": [], "origins": ["Juno", "Felix"], "keywords": [],
 "duet": false, "playable": true, "needs_conversion": false,
 "has_cover": true, "cover_version": "9f1c03ab", "has_video": true, "length_ms": 158072.9,
 "tags": [{"kind": "version", "text": "Live"}]}
```

`QueueView`:

```json
{
  "revision": 1797602477001,
  "config": {"enabled": true, "auto_advance": true, "max_per_guest": 3},
  "now_playing": {
    "entry_id": 1, "added_by": "Anna", "by_host": false, "started_at": 1797602477, "mine": true,
    "song": {"id": "1debc6d27fce22b450e95b55", "title": "Slow Blink [DUET]", "display_title": "Slow Blink",
             "artist": "Saffron Echo", "display_artist": "Saffron Echo",
             "year": null, "duet": true, "has_cover": true, "cover_version": "41d0e7c2",
             "tags": [{"kind": "duet", "text": "Duet"}]},
    "lanes": [{"player": 1, "name": "Anna", "color": "#4fe3c1", "score": 4320, "gecko": null, "mine": true}]
  },
  "entries": [
    {"id": 2, "song": {"id": "e1becfe1ca852dce46819223", "title": "Kettle Song", "display_title": "Kettle Song",
     "artist": "Atlas Kettle", "display_artist": "Atlas Kettle", "year": null, "duet": false, "has_cover": true, "tags": []},
     "added_by": "Ben", "by_host": false, "added_at": 1797602431, "mine": false, "votes": 2, "voted": true}
  ],
  "requests": [{"id": 5, "title": "Night Bus", "artist": "", "added_by": "Ben", "count": 2, "mine": false, "notes": ["the live version"]}],
  "you": {"queued": 0, "max": 3, "votes_left": 2, "player": 1}
}
```

A queue song keeps `cover_version`, `display_title`, `display_artist` and `tags` as they were
when it was added. A `queue.json` written by an older version still loads: a missing
`cover_version` reads as `null`, the old `variant` field is ignored, and the display title,
artist and the tags that depend on the chart alone (`Duet`, the title's version markers)
are derived from the stored title, artist and duet flag.

`by_host` (entries and now playing) marks songs added from the game UI; their `added_by` is
"Host" unless the game sent a name, and the clients show no name for them. Now playing has
`by_host: false` and `added_by: null` when the song was started directly, not from the queue.

`revision` increases with every change (seeded from the clock, so also across server
restarts); clients ignore views older than the one they have. `you` is present for guests
only; `you.player` (1-based) only when the game has seated the guest's phone as a player's
microphone (see `PUT /seats`).

## Host API (`/api/v1/queue`, loopback listener)

| Method and path | Purpose |
| --- | --- |
| `GET /` | `QueueView` (all `mine` false, no `you`). |
| `GET /events` | Server-Sent Events, as for guests. |
| `POST /` `{song_id, name?}` | Add (no cap; `added_by` defaults to "Host", `by_host: true`). `201`. |
| `DELETE /` | Clear the queue (now playing stays). |
| `DELETE /{entry_id}` | Remove any entry. |
| `POST /{entry_id}/move` `{to}` | Move to position `to` (0 = next; clamped). |
| `DELETE /requests/{id}` | Tick a song request off. |
| `POST /flags` `{song_id, reason?, note?, at_ms?}` | Flag a song. |
| `DELETE /flags/{id}` | Tick a flagged song off. |
| `GET /flags/{id}/file` | `{path}`: where its file is on this computer now; an edited file (another id) is found by title and artist. |
| `POST /requests/check` | Drop the requests the library has by now. |
| `PUT /config` `{enabled, auto_advance, max_per_guest}` | Settings (the game UI pushes its settings here). |
| `POST /playing` `{song_id, entry_id?}` | A song started (see above). Returns the now-playing view. |
| `PUT /playing/lanes` `{lanes: [{player, name, color, score, gecko, mic_key}]}` | Live lanes (max 9; `player` is the place, default: the position; colour must be `#rgb`/`#rrggbb`/`#rrggbbaa`, scores are clamped to 10000). `204`. |
| `PUT /playing/parts` `{voices: [name], singers: [{mic_key, part}]}` | Ask who sings which part, see "Duet parts" (`now_playing.parts`: the game sees `singers`, a guest only `mine`). |
| `POST /playing/parts` `{mic_key, part}` | A part chosen on the computer. |
| `DELETE /playing/parts` | Every part is settled. |
| `DELETE /playing?requeue=bool` | The song ended. |
| `PUT /seats` `{seats: [{player, mic_key}], inactive?: [mic_key]}` | Players who sing every song and their microphones, and the phones switched off (max 256; seats: max 9, `player` 1–9, `mic_key` at most 96 bytes). Bumps the revision only when they changed. `204`. Not persisted. |
| `PUT /lineup` `{song_id, entry_id?, players}` | Open the line-up for a song (max 64 players), see "Line-up". |
| `PUT /lineup/players` `{players}` | The players now; ignored while no line-up is open. |
| `POST /lineup/singers` `{lineup_id, mic_key, join}` | A player joins or leaves. |
| `DELETE /lineup` | Close it. |

## Clients

- Phone page (`web/mic`): `src/guest/` (tabs, Songs, Queue, sheets), `src/identity.ts`
  (device id and name, shared with the microphone in `src/mic.ts`). Switching tabs only
  hides sections, so the microphone keeps streaming (and keeps its wake lock and reconnect
  logic) while the guest browses.
- Game UI (`web/app`): `src/queue/`, see `docs/game-ui.md`.
- Tests: `crates/server/tests/queue_api.rs` (rules, caps, validation, rate limit,
  persistence, live events), the LAN exposure test in `crates/server/src/main.rs`, and
  `pnpm queue-e2e --library DIR` (`shell/e2e/queue-e2e.mts`: the real app in Electron and
  two headless Chromium phones) and `pnpm join-e2e` (the line-up, duet parts, a phone that slept).
