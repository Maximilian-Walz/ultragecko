# Game UI (web/app) and desktop shell

How the game's own screens and the desktop app around them work.

## Processes

```
electron (shell/)  ──spawn──▶  ultragecko serve --http-port 0 --https-port 8443|0
                                 --exit-on-stdin-close [--library …] [--data-dir …]
                                 [--ui-dir web/app/dist] [--allow-origin <vite>]
     │  reads "ULTRAGECKO_READY {http_port, https_port, http_url, phone_url, library, data_dir}"
     └─ BrowserWindow ──▶ http://127.0.0.1:<port>/        game UI (web/app build)
                                         /api/v1/…        library, media, settings
                                         /ws/host         phone mic frames
                                         /debug/mics      mic debug page (web/mic)
```

- The shell resolves the binary (`--server-bin`, `$ULTRAGECKO_BIN`; in a packaged app the
  one bundled in its resources folder, `process.resourcesPath`, else the newest of
  `target/{release,debug}` in the checkout), passes `--library`/`--data-dir` through, prefers HTTPS port
  8443 for phones (falls back to a free port) and always takes a free HTTP port. On exit it
  closes the child's stdin (`--exit-on-stdin-close`: a clean shutdown on every platform, and
  the server also exits if the shell crashes), then sends SIGTERM (handled cleanly on Unix)
  and SIGKILL only if the server has not exited within 3 and 5 s; the shell itself exits
  after 8 s at the latest. Nothing may block a quit: write errors on the shell's own
  stdout/stderr (EPIPE once whoever started it is gone, e.g. an ended test driver) are
  ignored, and an uncaught error while quitting is logged; either used to end in Electron's
  modal "A JavaScript error occurred" dialog, which kept the process (and the server) alive.
- If the server dies while the game runs, the shell shows a dialog with the reason (exit
  code or signal, last lines of its error output) and offers Restart or Quit. A server that
  fails to start is reported with an error box.
- One instance per data directory (`app.requestSingleInstanceLock`): a second launch focuses
  the running window. With `--data-dir` the Electron profile goes to `<data-dir>/electron`,
  so test runs with their own data directories do not block each other.
- No application menu (and no Ctrl+W, Ctrl+R, zoom or devtools shortcuts) unless `--dev`;
  F11 toggles full screen. IPC from the page is accepted only from the UI origin's main
  frame; navigation, redirects and subframe navigation away from it are blocked.
  `--server-url` must be a loopback `http://` URL.
- Data: without `--data-dir` the server uses the per-user data directory (Linux
  `$XDG_DATA_HOME/ultragecko` or `~/.local/share/ultragecko`, Windows `%APPDATA%\ultragecko`,
  macOS `~/Library/Application Support/ultragecko`): `settings.json`, `highscores.sqlite`,
  `queue.json`, `library.json` (the chosen song folder), `index/<hash>.sqlite` (one index per
  song folder), `cache/covers/` (cover thumbnails) and `certs/` (the phone certificate). On
  Windows `index/` and `cache/` go to `%LOCALAPPDATA%\ultragecko` (not roaming). State
  files are replaced atomically (temporary file, fsync, rename).
- Song folder: chosen in the game (first start, Settings → Library) through the native folder
  dialog: `window.ultragecko.chooseFolder()` (preload, context-isolated) → IPC
  `library:choose-folder` → `dialog.showOpenDialog`. `ULTRAGECKO_TEST_FOLDER_PICK=FILE`
  replaces the dialog with the path written in FILE (tests). `--library` still works and wins
  for that run without changing the saved folder.
- Running from the repo, the shell serves `web/app/dist` and `web/mic/dist` from disk
  (`--ui-dir`/`--web-dir`) so a release binary never shows a stale embedded UI. A packaged
  app (`app.isPackaged`: AppImage, deb, Windows installer; see `docs/releasing.md`) always
  uses the UI embedded in its server and starts the server in the home folder (the app's
  own folder may be read-only). On Windows a packaged app keeps its Electron profile in
  `%APPDATA%\ultragecko\electron`, because Electron's default profile folder would be the
  server's data directory itself. The server is spawned with `windowsHide` (no console
  window on Windows).
- Library overview (`web/app/src/screens/library.ts`, Settings → Library overview): six lists with
  their counts: the guests' song requests and the flagged songs (both from the queue) and, from `/api/v1/problems`, songs
  that cannot be sung (plus unreadable files), songs there more than once (`same_song`; duets and other versions are songs of their own), missing
  pictures and small faults (`playable=true`). `library-problems.ts` puts the reasons in plain
  words. It changes no song; "Show the file" gets the absolute path from `/api/v1/library/file`
  and the shell shows it in the file manager (IPC `library:show-file`, `showItemInFolder`; files
  are never opened). Ctrl+R rescans; the lists reload when a scan ends.
- Updates. The game passes its setting (Settings → Updates: `auto`, `notify`, `off`) and
  whether the sing screen is open to the shell (`setUpdates`, `setSinging`); the shell answers
  through `onUpdate` with `available`, `downloading` (percent) or `ready`.
  `updateSupport` says whether this copy can replace itself (`self`) or why not (`package`: .deb,
  `folder`: an AppImage in a folder the game cannot write, `dev`); then Settings offers only
  "Only tell me" and Off, and its tip says why.
  - Check (`shell/src/update-check.ts`): unless `off`, the shell GETs
    `https://api.github.com/repos/<repo>/releases?per_page=10` with the User-Agent
    `ultragecko-update-check`, no credentials, cookies or identifiers, a 10 s timeout and no
    redirects, once at every start (the answer is kept in the Electron profile,
    `update-check.json`, and counts when a later request fails). The newest non-draft release
    (pre-releases count: ours are) is compared with `app.getVersion()` by semantic-versioning
    precedence. Any failure without a kept answer means "no update known". Only packaged apps
    ask GitHub; a checkout, `--automation` and `--sync-check` never do, except with the test
    hooks `ULTRAGECKO_TEST_LATEST_VERSION=X.Y.Z` (that is the newest release, no request) or
    `ULTRAGECKO_TEST_UPDATE_API=<loopback URL>` (asks that instead).
  - When (`shell/src/updates.ts`, no Electron, unit-tested): `auto` downloads at once, aborts
    while somebody sings and starts again afterwards; a failed download falls back to
    `available` until the next start. Quitting with `ready` installs, after the server has
    stopped; a signal (the computer shutting down) does not.
  - How (`shell/src/update-install.ts`): electron-updater reads `latest.yml` /
    `latest-linux.yml` of exactly that release and verifies the SHA-512. Its random id per
    installation is overridden. Windows runs the NSIS installer silently. An AppImage is
    replaced by our own code (`appimage.ts`): copy next to the old file, then rename, so there
    is a complete game at any moment; electron-updater deletes the old file first. The `.deb`
    and folders without write access have no installer: `auto` is `notify` there.
    `ULTRAGECKO_TEST_UPDATE_FEED=<loopback URL>` replaces the release's files.
  - Restarting an AppImage needs `startAfterExit` (`appimage.ts`) instead of `app.relaunch`,
    whose helper runs from the mounted image and dies with it.
  - "Update available" opens the fixed `https://github.com/<repo>/releases` with
    `shell.openExternal` (IPC `update:open`).
- `--dev` starts Vite (HMR) for web/app on port 5173 with `/api`, `/ws` proxied to the
  spawned server (`UG_SERVER_URL`); the server is started with
  `--allow-origin http://localhost:5173`, because the loopback listener refuses other
  origins (`docs/library-api.md`).
- The spike's `ugmedia://` protocol is gone; all media comes from `/api/v1/songs/{id}/…`.
- The spike's `--spike-report` (codec matrix on synthetic clips) was replaced by
  `--sync-check`, which measures sync on real library songs through the real sing screen.
  The spike's results stay in `docs/spike-shell-playback.md`.

## Screens and input

`web/app/src/main.ts` shows one `Screen` at a time: song select → sing → results → song
select; settings and "Microphones & players" from song select (toolbar) and settings.
Without a usable song folder the game starts on "Choose your song folder" instead. Screens receive `Action`s from `input.ts`
(up/down/left/right/confirm/back/menu/…, plus `text` for type-to-search), never key codes.
A gamepad source only needs to call `dispatch()` with the same actions.

The keyboard comes first, but everything works with the mouse too: a key hint is a button that
does what its key does (`ui/keys.ts`: `key()`, and `backButton()` / `goButton()` for the visible
"‹ Back" and "Enter Continue"; they call `dispatch()` and never take the focus). The results
screen is left only by its button or a key, never by a click anywhere else.

- **Choose your song folder** (`screens/library-picker.ts`): shown at start when
  `GET /api/v1/library` is not `ready`: no folder chosen yet, or the saved folder cannot be
  opened (drive not connected, synced folder not there yet; the server's reason is shown
  with "Try again" first). One line says what the folder should hold (UltraStar songs, one
  folder per song with its `.txt`). "Choose folder…" opens the native dialog; a refused folder
  shows why; after a choice it waits until the scan finds songs, and if it finds none it says
  so and stays. ↑/↓ and Enter, or the mouse; Esc quits.
- **Song select** (`screens/song-select.ts`, its parts in `select/`: grid, details,
  toolbar, filters, keys, hints, scan refreshes): virtualised cover grid (only visible rows
  plus a margin are in the DOM; `select/song-list.ts` fetches pages of 120 on demand; while
  the library is scanned the list is refreshed in place at most every 4 s and once when
  the scan ends, keeping the focused song (found by id near its old place) where it is on
  screen and the toolbar focus; covers
  are requested as server-side thumbnails at the tile's device-pixel width, `api.coverUrl`),
  details panel (with the song's top 3 highscores), song tags (below), toolbar (search, sort,
  random, Filter, preview on/off, microphones, settings, quit; reached with ↑ from the first
  row, or from anywhere in the list with Esc once there is nothing left to clear: Esc clears
  the search, then every filter at once, then focuses the last used toolbar item; Esc or ↓
  there returns to the same song; Home/End first/last song, PageUp/Down
  a screenful; the hint line names Home/End and "Esc Menu"). At start (and after the song
  folder changes) the search field has the focus and no song is selected: nothing previews,
  no tile is lit and the details panel shows "Pick a song" with how to search or browse.
  Typing in the list searches and selects the first match (as before); typing in the
  toolbar fills the search field, which keeps the focus: the matches are listed, nothing is
  selected or previewed. ↓ or Enter on the search field goes into the list (onto the selected
  song, or the first one when none is); Esc there clears the search, then the filters.
  Ctrl+R and the other shortcuts work from there too. A song that was sung (from here or the
  queue) is selected when song select returns (found near the old selection; a search or
  filter that excludes it leaves the state as it was); returning from Settings or the mic
  setup keeps the selection and focus as they were,
  search-as-you-type against `/api/v1/songs?q=` (160 ms debounce; an active search shows
  a × button and the Esc hint), sort by artist, title, year, recently added (and best
  match while searching). Preview (`select/preview.ts`):
  `<audio>` streaming from the preview start (`#PREVIEWSTART`/medley, else the chorus guessed from the lyrics, else 40 % into the
  notes), 450 ms debounce, 1.2 s fade-in, 0.35 s fade-out, 30 s, at the preview volume times
  the song's loudness gain (see "Song volume"). Ctrl+M (or the toolbar
  toggle) mutes it, remembered in `previewMuted`; while muted nothing is fetched. Unplayable songs are
  greyed with "Can't play" ("Needs conversion" for MPEG Layer I/II audio) and the reason
  from the song detail.
  - Scrolling is animated per frame by the screen itself, never with
    `scrollTo({behavior: "smooth"})`: Chromium restarts that animation from its slow start
    on every call, so with key repeat (30 calls/s) the view barely moved while the cursor
    ran dozens of rows ahead. Every frame the view is clamped so the focused tile is fully
    visible. Holding ↑/↓ moves the focus continuously, one row per key repeat for 1.2 s,
    then accelerating to 2.5× over 2 s, with the focused row centred; covers of tiles that
    fly by are requested only when the view stops. Holding ↑ stops at the first row (a
    fresh ↑ goes to the toolbar). `node shell/e2e/scale.mts --generate 5000 --from DIR`
    and the smoke test hold keys with real repeat events and check every frame.
  - Song tags (`docs/library-api.md`, "Song tags"): titles show only the song's name
    (`display_title`), the artist line names featured artists from the title ("Mona
    Glasswing feat. Kip Moonwater"), and what describes a version (Duet, Live, Known from
    …, a language or length only to tell same-song charts apart) is a tag: small quiet
    chips after the artist (dim violet, borderless, keycap-sized; no new colours; nothing
    for an untagged song), the same everywhere (`ui/tags.ts`; the phone's `guest/dom.ts`):
    the grid tile (chips keep up to 70 % of the line and a long tag set ends in an
    ellipsis, a long artist is cut instead; the line never wraps, so the tile never
    grows), the details panel, the game's queue card and list, the phone's search rows,
    song sheet and queue, and the results header. The sing screen's title card stays
    title + artist (with the tags as one quiet line beneath, with the year), and its
    corner label is one plain line "Title – Artist · Duet · Live" (`songLine` in
    `web/pitch/src/queue.ts`). The details panel's quiet meta line also names
    `#TAGS` keywords ("Tags: Christmas"; never chips on tiles), `#EDITION` ("Edition:
    …", never a tag) and the origins ("Library: Juno & Felix").
  - Filters: one toolbar control after Random. Idle it reads "Filter"; with filters on it
    names them plainly, in panel order, "Filter: Duets · Christmas · Library: Juno",
    on one line cut with an ellipsis, lit like an active search. The control has a fixed
    width and the song count after it fills the rest of the row (tabular digits), so
    choosing, combining or clearing filters never moves or resizes anything in the bar
    (the smoke e2e compares every box). Enter or a click on it, or
    Ctrl+F anywhere, opens a small glass panel anchored under it (the pause menu's
    glass): rows "Duets: All / Only duets / No duets", "Tag: All / each `#TAGS` keyword"
    (only when the library has keywords, `GET /api/v1/keywords`), "Library: Everyone's /
    each origin" (only with two or more origins: a library merged with `ultragecko
    library apply` names whose collection each chart came from, `#ULTRAGECKO-ORIGIN`;
    "Library" rather than "Added by", which the queue uses for who queued a song) and
    "Clear filters". ↑/↓ rows, ←/→ (or ‹ › or a click) change a row and Enter steps it
    forward, Enter on Clear filters clears them all (refused with none on); changes
    apply live to the list behind it; Esc, Ctrl+F or a click outside closes it (typing
    closes it and searches). Direct keys cycle one filter without opening anything,
    and the control's text follows: Ctrl+D duets (All → Only duets → No duets → All),
    Ctrl+T the tags (All → each keyword → All), Ctrl+O the libraries; Ctrl+T without
    keywords and Ctrl+O with fewer than two origins are refused. Filters combine with
    the search, the sort and Random (Ctrl+R picks inside them); the server filters
    (`duet`, `keyword`, `origin`). Esc on the list: the first clears the search, the
    next every filter in one step (the hint line says "Esc All songs"), the next goes to
    the toolbar. The choices are fetched on mount and while the first scan runs; a
    filter whose choice disappears is cleared.
  - Update note: "Update available: 0.7.0", "Downloading 0.7.0: 40 %" or "Restart to update to
    0.7.0", with the key cap Ctrl U where there is something to do, sits at the right end of
    the key hint line, as quiet as the hints, with one small pink tube dot. Ctrl+U or a click
    opens the releases page or restarts. Hidden while Settings → Updates is Off; nothing shows
    offline or on any error.
  - Random song (Ctrl+R or the toolbar): a random playable song of the current list
    (search, filters and sort apply); the highlight hops over the tiles in view (0.3 s), then the
    view travels to the pick (0.4 s) and it lands with a small pop. Again rerolls.
- **Shortcut scheme** (keys per screen: the table under Keys in `docs/guide.md`; singing: Space
  pause, Esc pause menu, Enter skip intro / break / outro, ←/→ seek): plain printable keys always type (search, names); commands are
  named keys (arrows, Enter, Esc, Tab, Space where nothing is typed, F3/F10/F11) or
  Ctrl+letter (Ctrl+R random, Ctrl+M preview, Ctrl+F the filter panel, Ctrl+D duets,
  Ctrl+T tags, Ctrl+O libraries, Ctrl+U open the download page of an available update;
  the queue uses Ctrl+A/N/L). input.ts consumes these Ctrl combinations so the shell's
  menu never reloads or minimises. The game runs without an application menu, so Ctrl+F
  (find) and Ctrl+T (new tab) have no Electron default; in a plain browser tab (UI
  development only) Ctrl+T stays the browser's.
- **Microphones & players** (`screens/mic-setup.ts`): a player is a microphone, there is no
  other list of players. Calibrate latency on top, above the table and not scrolling with it, then the mics: phones first (own "Phones"
  section), then "Inputs on this computer", **one row per device** with a line per used
  channel: live level and note, the *Active* switch and, for an active mic, *Name* (type; a
  phone's is the one entered on it), *Gecko* (Enter, or a click on "Change ›" or on the picture,
  opens its look, `screens/gecko.ts`; a phone's is chosen on it), *Difficulty* and the *Always sings* switch. An active
  mic is a player: its line is lit in its gecko's colour. Inputs of this computer are inactive until switched
  on, phones active as soon as they connect; a phone has the same switch on its page
  (`docs/queue-api.md`, seats). *Always sings*: in every song without being asked, always in
  the same place (the first nobody else has, nine at most); the others join the places left.
  Switching a mic off gives its place back.
  The difficulty's help states its meaning from
  `Difficulty::tolerance` (the sung pitch is rounded to the nearest semitone first): Easy
  "Up to 2 semitones off still counts" (±2), Medium "Up to 1 semitone off still counts"
  (±1), Hard "Only the right note counts"; higher or lower, the octave never matters. With
  *Precise difficulty* (Settings, off by default) the field is a limit in cents instead
  (±25–250 in steps of 25, `mics[].cents`, at first the one the level comes to: 250, 150, 50);
  the exact pitch is compared with it, without rounding, by scorer, bars and dot alike. Per
  device: a *Channel* value for stereo inputs (Left / Right / Both; Both = two mics, e.g. a
  karaoke receiver; stored per device name in `settings.micChannels`; switching to
  Left/Right moves the device's player to the chosen channel, and the second mic of Both is a new
  player with a name and gecko of its own) and, per mic, *Latency* (←/→ 25 ms, with Shift 5 ms; a phone also shows its
  connection, `LinkMeter`). Order: players' devices, likely microphones (name pattern),
  the rest; "Monitor of …" loopbacks and "Default" / "Communications" aliases wait behind a
  "Show all inputs (n more)" row unless one is a player (expanding opens them too). The list
  scrolls in its own box with a Glowtank scrollbar (`ui/glass-scroll.ts`: no native bar; a
  slim unlit glass track with a small glowing violet thumb, draggable, the track pages on
  click; the list fades at an edge where more is hidden) and keeps the whole focused row in
  view (the first and last rows scroll fully to the edge); the help text and the phone QR
  sit in the right column, so nothing covers the list. Keyboard: each mic is one line; ↑/↓ go line by line
  (keeping the field), no wrapping; Tab / Shift+Tab go field by field, wrapping; ←/→ only
  change the focused value (‹ › shown; nothing on a name or Calibrate); typing edits a
  focused name; on a switch ← is off, → on, Enter, Space or a click flips it; Enter starts
  the calibration (visible inputs only); Esc or "‹ Back" leaves. The key hint
  line shows the keys of the focused control. *Identify*: a mic's row lights up while it
  hears a voice. While no mic is active the game starts on this
  screen. The
  smoke test walks the screen by keyboard and checks a mocked list of 14 inputs.
- **Who's singing?** (`queue/join-panel.ts`): an overlay on the sing screen before a song,
  while it loads behind it. It shows as many places as there are
  active microphones (nine at most); who always sings is in from the start. Skipped when
  nobody else could join, and when no player is connected (the song then plays unscored). Everyone connected can join: on their phone, with their number
  (1–9, in the order the players appeared; it never moves to somebody else), ↑/↓ + Space, or
  a click; the game can also add or take out phones. Geckos go by the order of joining: a
  new singer gets the first free one, the others keep theirs when someone leaves; a phone
  that drops out keeps its place. Enter or the button starts the song once somebody joined.
  Countdown (`queue/countdown.ts`): *full* means nine singers, or every connected player
  joined.

  | | after auto-advance | song picked by hand |
  | --- | --- | --- |
  | nobody joined | waits | waits |
  | some joined | 15 s, again with each join | waits |
  | full | 5 s (or less, if less was left) | 5 s |
  | not full any more | 15 s | waits |

  Any key or click except joining and leaving stops a running countdown for good (Enter
  starts at once instead); Esc then goes back to song select. A queued song leaves the queue
  when it starts, so going back keeps it. The results card for the next queued song already
  takes joins (number keys and clicks, which do not cancel its countdown, and phones); the
  overlay still opens, with those who joined. Nobody can join a song that has started.
- **Sing** (`screens/sing.ts`), see below. Duets ask who sings which voice (←/→,
  Enter), starting from what singers chose on their phones, and only if somebody has not chosen.
  While it asks, a singer can also choose on their phone ("Which part do you sing?"); both
  sides show the change at once (`queueParts` in `queue/index.ts`). A mouse movement while the
  song plays shows a small "Esc Menu" button at the top. Space pauses in place (a small "Paused" chip; Space resumes, Esc opens the
  menu). Pause menu: Esc/F10; Resume, Restart, Finish song (results with the scores as
  they stand; highscores are saved), Something's wrong (`queue/flag-panel.ts`: choosing it saves
  a flag with the place in the song; then a reason and a typed note are optional, and the menu
  is back; Ctrl+E does the same on the results, phones have a link at the song), Quit; the menu is the same glass card as results and
  settings (neon "Paused" heading, glass rows, the usual cyan focus, key hints). Title
  card: big while the song loads and for up to 2.8 s in all (never later than 4 s before
  the first note); its title is a neon sign that strikes on from unlit glass tubes
  (effects on) with the "connect" buzz (Interface sounds level; the only interface sound
  while the song plays, played only before playback or with the next note > 2 s away, so it
  is never scored; the duet parts panel and the pause menu sound like every menu, see
  `ui-sounds.ts`). Then it switches off where it is (the sign goes dark, the card fades;
  nothing moves or scales) and a small, quiet "title · artist" label (plain text on a
  soft scrim) fades in at the top left, in the band above the lanes, and stays for the
  whole song so latecomers see what is sung; the practice tag sits after it. Enter skips a long instrumental pause (a quiet "Enter Skip intro/break" hint at the
  top right, in the band above the lanes, opposite the song label; intro or
  mid-song, next note > 10 s away) to 3 s before the next note. Enter also skips a long
  outro ("Enter Skip outro", same place): from 2.5 s after the last note of every voice
  (the last line is decided and its popup has played) while more than 10 s of the song
  are left (`sing/skip.ts`); the song then ends exactly as if it had played to its end
  (final scores, highscores saved, results, the queue moves on), not as "Finish song". The
  outro needs the song's end: `#END`, else the decoded audio's end; while only the audio's
  head is decoded (the first seconds, quick start) and there is no `#END`, it is not
  offered. No skip while paused (the hint hides; Enter belongs to the menu). ←/→ seek 10 s (practice:
  the run is marked and saves no highscores). `#START`/`#END` are honoured. The end of the
  song (or `#END`) shows results.
- **Results** (`screens/results.ts`): per player the gecko, total, end title (a neon sign,
  see "Look and sound"), notes / golden / line bonus, a per-line accuracy strip, highscore
  rank; the song's top 5 below. Scores of a completed, non-practice run with a mic are
  saved first (`/api/v1/highscores`). With effects on, the totals race first: every card
  has a vertical neon tube in the player colour on one 0–10,000 scale (a notch at each
  title threshold; a tube passing one lights it briefly in the player colour, the next
  title unlocked, and it stays faintly lit) that fills while its score counts up, all at the same rate
  (10,000 points in 2.6 s, subtle 1.4 s), so higher scores keep climbing after lower
  ones stop; the leader's tube flares when it stops, then the signs light up and the
  winner (2+ scored players, highest total, never hibernating) gets a crown hovering a
  little above its gecko's head (placed from the art, `HEAD_X` in results.ts;
  all stages keep room for it; a gentle bob with effects on). Poses: triumph for the
  winner and for Neon legend / Ultragecko, asleep when hibernating, idle otherwise; with
  2+ scored players, last place (lowest total; everyone tied for it, unless all players
  are tied: then nobody) stands sheepishly in the disappointed pose instead (hand behind
  the head; a hibernating player stays asleep, and last place with Neon legend or
  Ultragecko keeps the triumph pose; `lastPlace` / `resultPose` in theme/ranks.ts). Solo: never.
  End titles and sublines are unchanged by it. Effects off: the final state at once. Enter, Esc
  or the Continue button goes on at any time; a click elsewhere does nothing. After
  the race and its chord (1.4 s after the reveal) the song plays again quietly
  (`screens/results-music.ts`): a third of the song's (evened-out) volume, fading in from the song's
  highlight and looping a 30 s passage, fading out on leaving; not while the song select
  preview is muted or the song has no audio; Ctrl+M (or clicking the "Ctrl M Music
  off/on" hint) toggles the same persisted mute on the results screen too (the Settings preview plays it for
  the focused song). The highlight is the same start as the song select preview
  (`previewStartMs` in `select/preview.ts`): the server's `preview_start_ms` =
  `#PREVIEWSTART`, else the medley start, else a chorus guess from the lyrics (core
  `Song::chorus_start_ms`: the first time the most repeated lyric line of voice 1 is sung,
  moved back to the start of its block, 1 s lead-in; index schema 4 so existing indexes
  rescan once), else 40 % into the sung part. Cards have a thin neon outline in the player colour
  (lit on reveal, the winner's stronger; no-mic and hibernating cards stay dim). The
  highscore board ("Highscores · Top 5 for this song") has rank, player, difficulty,
  score and date columns; this run's entries are highlighted in place with a "New" tag,
  entries below the top 5 are listed as "Not in the top 5" chips with their rank, and an
  empty board says why (no highscores yet; practice; no mic). With 1–2 players the board
  sits beside the cards, with more below them.
- **Preview results** / **Preview sounds** (Settings → Advanced;
  `screens/results-preview.ts`, `screens/sound-preview.ts`): the real results screen with
  synthetic players for the focused song; ←/→ (or ‹ ›) step through Hibernating and every
  end title, replaying the count-up and sound; ↑/↓ (or 1–4) set the players (they get
  neighbouring titles); Enter replays; Esc returns to Settings. Nothing is saved. The
  sound list plays each interface sound and each results resolve; ←/→ change the
  Interface sounds level there.
- **Geckos** (`screens/gecko.ts`): one gecko in every pose, with its colour, pattern, pattern
  colour, crest and Shuffle. Opened from *Gecko* in the mic setup, for players on this computer; saved
  as it changes. "From the name" goes back to the one the name gets.
- **Settings** (`screens/settings.ts`), in groups: *Library* (song folder: Enter opens the
  native dialog and switches at once; song count or scan progress; Rescan now), *Game* (A/V
  offset, 5 ms steps, Shift for 1 ms; preview volume; even out song volume, with "Measuring
  loudness: 312 of 1,339" in its help (and the song count's) while the server measures; pitch
  dot on/off, see "Pitch dot"; link to microphones & players), *Look & sound* (effects, interface sounds),
  *Party queue* (song queue on/off, auto-advance, songs & votes per guest), *Advanced* (check for
  updates, preview results, preview sounds). The list scrolls; the focused row's help is shown beside it.
  Changing the folder tells song select to drop its list, search and origin filter.
- **Diagnostics**: F3 on the sing screen toggles the timing / sync overlay (A/V offset,
  clock drift, mic frames, draw cost). It is not a setting: it stays on for the session and
  starts hidden next time.

## Look and sound ("Glowtank")

A blacklight terrarium at night: night violet, neon-tube light, glass. Code in
`web/app/src/theme/`:

- `fonts.ts`: bundled OFL fonts (no CDN): Tilt Neon (signs: wordmark, end titles, line
  popups, count-in), Atkinson Hyperlegible Next (all text, lyrics, numbers). `loadFonts()` before the
  canvas draws text. Atkinson's zero is slashed (scores can read like "Ø"); the bundled
  `@fontsource-variable/atkinson-hyperlegible-next` 5.3.1 subsets have no unslashed
  alternate (GSUB features only `ccmp`, `frac`, `locl`, `pnum`, `tnum`; `zero.tf` is the
  same slashed glyph), and neither has the full upstream font (Google Fonts build: no
  `zero`, `ssXX` or `cvXX` feature), so no `font-feature-settings` can change it.
- `look.ts`: classes on `<html>` from the Effects setting: `fx-off` / `fx-subtle` /
  `fx-full`. `style.css` scopes every animation under them.
  Score numbers use tabular figures (`.tnum`), so counting scores do not jiggle.
- Unlit neon tubes (signs, wordmark, end titles, the song title card): an opaque glass
  fill (`--tube-off`) painted over a doubled `-webkit-text-stroke` (`paint-order: stroke
  fill`), so only the outer edge shows; Tilt Neon's overlapping strokes would otherwise
  draw lines inside letters such as a, n, g, e.
- Key caps (`kbd`, everywhere): a quiet, borderless dim violet chip (12 % violet fill),
  the key name in soft lavender (softer than the hint's words), no cyan; the hint line is
  the quietest thing on screen. On the song's Sing button they take the button's colour.
- The players' geckos (shared with the phone page: `web/pitch/src/gecko/`). Every player has
  their own: colour, pattern, pattern colour and crest (`GeckoAvatar`). Until they choose one,
  their name decides (`avatarFromName`; a phone keeps the one its first name got). A phone's is
  chosen and kept on the phone and sent with its microphone (`docs/mic-protocol.md`); that of a
  player on this computer is `mics[].gecko` in the settings. `MicManager.players()` is the one
  place that decides; everything else gets it from there. The gecko's colour is the player's
  colour everywhere (lanes, cards, results). Two players may have the same: names, and a shape
  per place (`theme/geckos.ts`: nine of them, circle, diamond, triangle, square, …) tell them apart, also without
  colour; the rows of the song overview are in the order of the lanes.
  `svg.ts` draws them as SVG; `picture.ts` turns each look and pose into an image once, since the
  blurs behind the glow are too slow per frame (the sing screen waits for its singers'). The
  shapes, one file per pose in `art/`, come from the illustrations in `assets/geckos/` with
  `node scripts/draw-geckos.mjs`; listening, singing and streak share one body and frame, so
  swapping them never moves the figure.
  The sing screen loads and decodes its players' lane pictures
  (`loadGeckos`) alongside the audio and creates the lanes only then, and starts loading
  the results poses at the same time.
- `glow.ts`: pre-rendered glow sprites (capsules, dots, neon text, image halos): a blur
  is rendered once per colour/size into an offscreen canvas and then only `drawImage`d.
  The sing renderer prewarms all of them on layout, so no frame during singing renders a
  blur. The caches are nested maps keyed by the values themselves, so a lookup (many per
  frame) builds no key string. No CSS blur / backdrop-filter is used over video.
- `ranks.ts`: wording. Line popups by scorer rating (0 and 1 → level 1): "Points for
  courage", "Love the confidence", "Great energy", "That's the spirit", "Look at you go",
  "Now we're singing", "Show-off", "Unreal". End titles by total: < 2010 "Terrarium
  decor", < 4010 "Hatchling", < 5010 "Tail dropper", < 6010 "Night crawler", < 7510 "Wall
  climber", < 8510 "Ceiling walker", < 9010 "Neon legend", else "Ultragecko". Every title
  gets an encouraging line (tone: positive, at most so
  positive it is almost a hidden insult, never negative), and no two titles share one:
  Terrarium decor "We know you can do it once you start trying." or "The important thing
  is you had fun." (picked by a hash of song, player, score and slot, so stable for a
  result), Hatchling "Loud is also a quality.", Tail dropper "Nobody can say you held
  back.", Night crawler
  "Respectable. The neighbours agree.", Wall climber "You have clearly done this in the
  shower.", Ceiling walker "Somebody has been practising.", Neon legend "The original
  artist is getting nervous.", Ultragecko "Please leave some points for the others.",
  Hibernating "A bold artistic silence." (all in one table, `SUBLINES` in `ranks.ts`).
- **Hibernating** (special end title, asleep gecko, sign switched off with a "zzz"):
  total below 300 points **and** voice heard in less than 5 % of the player's mic frames
  that fell inside the player's notes (`PlayerScoring.voicedShare()`: a frame counts as
  voiced when it has a pitch and its level is at least the scorer's silence level; a
  player with no such frames at all counts as 0 %). So someone who sang badly but sang
  gets "Terrarium decor"; only a mic that stayed (almost) silent hibernates. A player
  without a microphone gets no title.
- `sfx.ts`: interface sounds synthesised with Web Audio (no files) on the playback
  context, levels off / subtle (default) / normal, independent of the preview mute. Cursor
  tick (pitch varies ±6 %; on key repeat a softer purr, at most every 75 ms), confirm
  (glass ping), back (softer, lower ping), random (a run of rising ticks over a buzz),
  connect (a neon tube buzzing on, then a ping: a mic or phone appears; also the start
  splash's sign, whose flicker follows the buzz), spark (new highscore), deny ("can't do
  that": two muted, low taps a minor third apart, E♭4 then C4, 100 ms apart, the second
  softer and longer; each a sine with a faint octave that bends down ~7 % into its pitch
  over 30 ms, through a 900 Hz low-pass, 5 ms attack and a 75 / 110 ms decay: a dull tap
  on glass, no buzz, no noise, so it never sounds like "connect"). Results:
  `startCountUp(seconds, rank, race?)` climbs a pentatonic ladder over a soft rising
  hum, in the race one step per 1,000 points of the leading score with a soft low knock
  when another player's tube stops (without `race`: 3 + rank steps), then `resolve(rank)` lands on a chord that grows with the rank (two notes
  for Terrarium decor up to an eight-note spread for Ultragecko; from Wall climber on the
  neon flicker buzz of the sign striking on, from Neon legend sparks); Hibernating gets a
  short power-down. The "connect" sign sound plays where a sign lights: the start
  splash (and the sing screen's title card), and a mic or phone connecting (a local input only the first time it is seen in a session, so inputs reopening after singing stay quiet); never as an input sound.
- `ui-sounds.ts`: which sound goes with which input, one place for every screen and
  overlay (so a new menu sounds like the others): keys by action (arrows, Page, Home/End,
  Tab, Ctrl+M/O and changing a value: move; Enter, F10 and the queue commands: confirm;
  Esc: back; Ctrl+R: random; typing is silent), a screen or input layer may pick another
  sound for an input it handled (`inputSound`: Esc opening the pause menu pings, closing
  it pings back; Backspace removing a queue entry and any key stopping the results
  hand-off countdown: back; Enter on the toolbar's Random: random); clicks by the element: the nearest `[data-sfx]` (a sound
  name, `focus` for rows a first click focuses and a second activates, `none`), button
  (‹ ›: move, others: confirm) or menu row (confirm); `data-sfx-self` for a backdrop.
  Preview screens play their own (`quietInput`). Blocked during latency calibration; on
  the sing screen gated (`sfx.gate`): silent while the song plays, menus sound before it
  (duet parts) and while paused (the song is stopped, its mic frames map to no song time).
  Resuming or restarting pings only when no note sounds there or starts within 1.5 s, so
  a tail never reaches a scored note; the title sign plays despite the gate
  (`sfx.playDespite("sing", "connect")`, only with no note within 2 s).
- "Can't do that": `refuse()` in `ui-sounds.ts` is the one way to say an input was refused
  or cannot do anything. Called while a key is handled it plays "deny" instead of the key's
  usual sound; called from a click handler it replaces the click's sound; called later (an
  answer from the server) it just plays. Thinned in `sfx.ts`: presses less than 180 ms
  apart sound once, and a held key refuses once (its repeats stay silent while they keep
  coming less than 600 ms apart). Same level setting and blocks as every sound, so never
  while a song plays or during calibration. A click on a disabled control refuses too.
  Used for: Enter (or a second click) on an unplayable song, and Enter with a search that
  finds nothing / an empty library; Ctrl+R with no songs in the list, or when no playable
  song is found (after the shuffle sound); Ctrl+O with fewer than two origins, Ctrl+T with no
  `#TAGS` keywords, Enter on "Clear filters" with no filter on; Ctrl+U
  with no update shown; Ctrl+A with no song focused, an unplayable song, or the server
  refusing it (already queued, limits); Ctrl+N with an empty queue (song select, and on
  results when the queue is on); in the queue list Enter or Backspace with nothing there
  (an empty queue, Backspace on "Clear queue") and Shift+↑/↓ that cannot move the entry;
  Settings ←/→ (or ‹ ›) where nothing changes (a value at its limit, links, actions, the
  song count), Song folder when the library is fixed or a folder is being opened, the
  server refusing a folder, Rescan while one runs or with no library; Microphones ←/→
  where nothing changes (players 1 or 4, difficulty Easy/Hard, the only microphone
  choice, latency at ±limit, channel at its end), ←/→ on a name or Calibrate, Tab with
  one player inside a card, Calibrate with no connected microphone (no test tones then;
  the panel says "No connected microphone."); the song folder picker: a folder refused,
  "Try again" that still cannot open it, a folder with no songs, Enter/Esc/clicks while
  a folder is being opened; Preview sounds ←/→ at Off / Normal.
  Deliberately not: the end of a list or menu (↑/↓/←/→/Page/Home/End there keep their
  tick, as before: a "no" on every list end would nag), typing and Backspace in the
  search, keys a screen does not use at all, the queue keys while the queue is off,
  Ctrl+L with an empty queue (it opens the list, which shows the guests' QR code), the sing
  screen (nothing is refused there while the song plays; Enter with nothing to skip stays
  silent; paused, Enter belongs to the menu), the results preview (its keys play results
  sounds), and the phone page (it has no interface sounds). Starting a song with no
  microphone is allowed (results show "no mic"), so it is not refused.

Effects (setting *Effects*: off / subtle / full):

| Effect | Where | Off | Subtle | Full |
| --- | --- | --- | --- | --- |
| Glass-tube notes fill with the singer's light | sing lanes | yes | yes | yes |
| Gecko sings / belts it out on a run (pose) and glows with the voice (lane state, not decoration) | sing gutter | yes | yes | yes |
| Golden-note fireflies carry the points to the score (score pulses gold) | sing | no | 2 | 5 |
| Spark burst / light ring at the popup | sing lanes | no | ring for level 8 | burst for 8, ring for 7 |
| Line popup sign flickers on | sing | no | no | yes |
| Glow head / trail on the live sung pitch | sing | no | head | head + trail |
| Glow around the pitch dot on the playhead (the dot itself is always drawn) | sing lanes | no | softer | yes |
| Golden-note star twinkles | sing | no | no | yes |
| Ticking score counters | sing gutter | jumps | yes | yes |
| Title sign strikes on (unlit tubes → full glow), switches off at the hand-over | sing title card | no (lit, fades) | shorter | yes |
| Results race (tubes fill, scores count up, leader flares), signs lighting, crown, zzz, sparks | results | final state | shorter | yes |
| Neon flicker-on of a connecting mic / phone | mic setup | no | yes | yes |
| Start splash: the large wordmark strikes on (with the connect buzz), holds, switches off in place while the toolbar wordmark strikes on (once per start, silently; not again on returning to song select); no movement; any key or click skips (never blocks input) | start | no | shorter | yes |
| Tank light drift | song select | static | static | yes |

Effects never cover the lyrics (canvas effects are clipped above the lyric panels).
`node shell/e2e/sing-perf.mts --library DIR [--effects full|subtle|off] [--pitch-dot on|off]` (after
`pnpm --dir shell build`) measures the sing screen's frame interval and draw time with
four players and a synthetic perfect singer.

## Party queue (`queue/`)

Self-contained module; the server owns the queue (`docs/queue-api.md`). `main.ts` calls
`installQueue(app)` once and three hooks: `queueSongStarted(songId, entryId?)` in
`App.sing`, `queueSongEnded()` when a song finishes or is quit, `queueHandoff(results)`
for the results screen. Everything else lives in `queue/`:

- `client.ts`: `/api/v1/queue` client with the live view over Server-Sent Events.
- `indicator.ts`: the song select card (count, next song, who added it, nothing for songs
  added here, open song requests; it sets
  `--queue-card-h` and the `has-queue` class on the select screen so the details column
  stays clear of it) and the queue manager overlay. The manager plays the preview of the
  focused song (Ctrl+M: on/off) and lists the songs guests asked for, with
  their notes (Backspace or ✓ ticks one off). A row under the mouse shows ▲ ▼ ✕. An input layer on song select
  (`addInputLayer`, `screens/screen.ts`: layers see a screen's input first and are told
  when it unmounts) lets the queue keys (input actions `queueAdd`/`queueNext`/`queueOpen`
  = Ctrl+A/N/L) and the open overlay see input first; the results hand-off uses one too.
  The client sends the host's commands one at a time, in order (a quit right after a
  start can never overtake it and leave a stale "now playing" on the phones).
- `handoff.ts`: "Next in the queue" on the results screen, with a countdown (if
  auto-advance is on; *Time between songs*, 25 s by default, from when the scores are shown) that any key cancels; Ctrl+N starts it.
- `index.ts`: wiring; pushes the queue settings to the server, reports the sing screen's
  lanes (name, colour, score, mic key) once a second for the phones, and on start puts a
  song left "playing" by a reload back in front of the queue.
- `join-session.ts`: a song's line-up as the game uses it (opens it on the server, keeps its
  players current, number keys), shared by `join-panel.ts` ("Who's singing?") and the
  hand-off; `countdown.ts`: the overlay's countdown rules, without a clock.
- `queue.css`: styles, using only the theme variables of `styles/base.css`.

## Settings

`settings.ts`, persisted through `PUT /api/v1/settings` into `<data-dir>/settings.json`.
Not localStorage: the UI origin includes the server's port, which the shell picks freely,
so browser storage would be lost between runs; the server is also where future mic
configuration lives (`mics`: per mic whether it is a player ("Active"), its place if it always
sings (`place`), name, gecko, difficulty, limit in cents, offset and calibration result). Settings of version 1, with four player
`slots`, are migrated on load. The UI owns the schema (sanitised, defaults filled in, unknown
keys kept except those of retired settings, `RETIRED_KEYS`, which are dropped on load) and saves
debounced (400 ms), one PUT at a time with the latest state (the last change wins). Nothing
is saved until a load succeeded: if the settings cannot be loaded the game runs on
defaults, says so in a banner with Retry (`ui/notice.ts`) and never writes the defaults
over the file; a failed save shows the same banner. The song folder is not part of it: the server keeps it
(`library.json`, `GET/PUT /api/v1/library`, see `docs/library-api.md`).

## Song volume ("Even out song volume")

Songs are mastered at very different levels (the test library: −33.5 to −2.7 LUFS, median
−11.9), so without help the volume knob moves between songs. With **Even out song volume**
on (Settings → Game, default on) every song plays at about the same loudness:

- **Measurement**, on the server after each scan: integrated loudness (ITU-R BS.1770 / EBU
  R128, LUFS) and true peak (dBTP) of each audio file, decoded by the server itself
  (`crates/server/src/library/loudness.rs`, `docs/library-api.md` "Loudness"). Songs
  carry `loudness_lufs` and `peak_db`; both are null until measured or when the server
  cannot decode the file.
- **Gain** (`playback/loudness.ts`): target − loudness with the target at **−16 LUFS**;
  a boost never lifts the true peak above −1 dBTP (no limiter or compressor, so no
  clipping is added), cuts are not limited by the peak (a clipped master turned down
  clips less, never more); the result is kept within −12…+9 dB. Unmeasured songs play
  unchanged (gain 1): unity is the safe default for a file the server could not read,
  and too few songs lack a measurement (2 of 1,361 in the test library) for a library
  average to be worth guessing. ReplayGain/R128 tags in the files are ignored.
- **Why −16 LUFS**: in the test library (1,359 measured songs) the loudness is
  p5 −19.7, p25 −14.3, median −11.9, p75 −10.1, p95 −7.3 LUFS (histogram in 2 LU steps:
  −34…−22: 30 songs, −22…−20: 34, −20…−18: 52, −18…−16: 110, −16…−14: 137, −14…−12: 294,
  −12…−10: 376, −10…−8: 218, −8…−6: 94, −6…−2: 14); the median true peak is −0.1 dBTP and
  646 songs peak above 0 dBTP. At −16, 1,133 songs are turned down (median −4.6 dB) and
  226 boosted, 138 of them by 3 dB or less; the peak limit holds back 58 boosts by more
  than 0.5 dB; 1,315 songs (96.8 %) end within 1 LU of the target. −14 (the streaming
  norm) would boost 363 songs, and peak limits would leave 107 more songs more than 1 LU
  off (88.9 % within); −18 gets 98.8 % within 1 LU but turns the typical song down by
  6.3 dB instead of 4.6.
- **Where it applies**, chosen when the song (or preview) starts and never changed while
  it plays; the setting takes effect from the next song or preview:
  - the sing screen: `AudioEngine.setGain`, one GainNode between every source and the
    output, so the head and the whole buffer of the quick start play through the same gain
    and the hand-over stays seamless. It only scales samples: the clock, scheduling and
    playback history are untouched, and the microphones never pass through it; scoring
    uses only the mics' pitch, so it does not depend on the output level
    (`pnpm audio-head-e2e` checks every output sample bit-exactly with the gain applied,
    once with the setting off, and that a quiet and a loud song come out within 1 dB);
  - the song select preview: preview volume × gain, as the `<audio>` element's volume, which
    cannot exceed 1: at the default preview volume (0.7) a boost stops at +3.1 dB (74 songs of
    the test library would get more in the song itself);
  - the results screen's replay: a third of the evened-out level (× gain, up to 1);
  - background videos are always muted, and phones never play song audio, so nothing else
    needs it.

## Sing screen timing model

- `AudioEngine` (decoded AudioBuffer, Web Audio) is the master clock: `songTimeMs(perfNow)`
  is the song position audible at that `performance.now()` time.
- Quick start (`AudioEngine.load`, `playback/head.ts`): the audio file is streamed in and
  its first ~20 s (the "head") are decoded on their own, so the song starts after
  50–200 ms instead of after a whole-file decode (0.5–3.5 s). The whole file decodes in the
  background; when it is done, playback hands over to the whole buffer at an exact sample
  frame (the head's source stops and the whole buffer's source starts at the same
  frame-exact context time, at the position the head had reached). The clock's playback
  segment simply continues, so scoring, mic mapping and video never see the hand-over. A
  decoded prefix is bit-identical to the start of the whole decode for every format the
  library has; `pnpm audio-head-e2e` proves it per format and, with `--library DIR --all`,
  for every song, and records the engine's output across the hand-over sample by sample.
  The two are compared again at every hand-over; a mismatch (never seen) continues
  correctly with the whole buffer and decodes that format whole for the rest of the
  session. Short songs, a start the head does not reach (`#START` late in the file),
  unknown formats (ADTS AAC is sniffed as "unknown"), an MP4 with its index at the end
  (the head decode fails) and any head failure decode the whole file first, as before.
  Until the whole file is decoded `durationMs` is `Infinity` (the song's end is unknown;
  the song overview shows the chart's end for those first seconds, then the real one),
  seeks and resumes the head does not reach wait for the whole buffer, and should the
  head run out first (a very slow machine) playback pauses and resumes at the exact
  position. Quitting meanwhile drops the background decode (`release()`).
- `OffsetClock` = audio clock + A/V offset setting. Everything *visual* (note highway,
  lyrics, video target) uses it, evaluated for the frame's display time (rAF time +
  compositor lead measured from video frame callbacks). **Scoring must use the unshifted
  `engine` clock**; mic latency is a separate concern.
- Scoring and the end-of-song check run in the frame loop; when no animation frame came
  for 250 ms (a minimised or hidden window: the compositor withholds frames, timers keep
  running), a 100 ms timer runs them without drawing, so scores stay current and a song
  that ends while hidden goes to the results.
- `Background` (`sing/background.ts`): video slaved by `VideoSync` with `#VIDEOGAP`
  (USDX semantics: video time = song time + gap); `playbackRate` stays 1 except for short
  timed correction pulses, see "Video sync controller, revisited" in
  `docs/spike-shell-playback.md` for why and for before/after measurements. Fallback to `#BACKGROUND`, then the cover
  (blurred), then a plain backdrop when the container is known-unsupported (AVI, MPG,
  FLV, WMV, …; decided from the file name), on a media error, or when no frame is
  presented within 4 s of playing (HEVC plays 0 frames instead of failing). The title card
  says why.
- Audio that Chromium cannot decode: the library scan sniffs every audio file's codec;
  MPEG Layer I/II (two songs of the test library are Layer II inside `.mp3`) is flagged
  `needs_conversion` and not playable, so song select explains it instead of failing at
  start. Other decode failures still end in an error card; Esc returns to song select
  (with the quick start a file whose whole decode fails after its head played shows the
  card then).

## Note highway and lyrics

`sing/chart.ts` turns the API chart into `Track`s (one per voice) of `Line`s with
millisecond note times, the line switch time (the line break, clamped to the next line's
start) and the silence before each line. Pitch layout is per line: notes keep their real
intervals in a 15-semitone window centred on the line; wider lines fold outliers by
octaves around the median. Absolute pitch values never matter (some charts in the wild use
MIDI-like pitch numbers, others are centred near 0).

`sing/renderer.ts` draws everything that moves on one Canvas 2D per frame: the song
overview (`sing/overview.ts`, a slim strip along the bottom edge below the lyrics: every
sung line as a block on the timeline, pauses as gaps, a playhead, elapsed/remaining time;
one row per voice in use;
one thin lane per scored player in lane order; a finished line is drawn in that player's own
colour, how well it was sung shown by brightness and fill height (share of beats hit <35 %,
<65 %, <90 %, ≥90 %: dim and low → bright, full and white-hot), no separate hue scale;
lines to come, the current one and unscored ones stay neutral; a line that is at least
80 % freestyle by note time (not graded) is a thin, dimmer neutral band centred in the lane,
never in a player's colour, and any other line is one ordinary block (nothing is drawn per
note, so charts with hundreds of tiny freestyle notes stay calm); blocks are snapped to whole
device pixels; the playhead is a thin
white line with a dark edge drawn over everything; neutral colours are CSS custom
properties read on resize), one lane per player (player gutter with name/score, the current line's notes laid out by
time across the lane, time cursor), and one lyric panel per voice in use (current line with
per-syllable wipe, next line below; freestyle syllables are italic and, ahead of the
playhead, the same white as scored ones; they wipe left to right like scored syllables, but
to a calm periwinkle instead of the pink or gold of scored singing). Notes are glass tubes; golden notes a double amber
tube with a white-hot core when hit and a 4-point star at the start (shape, not only
colour), freestyle dashed outlines, rap slanted bars. After a gap longer than 4 s a bar runs out
above the coming line and a 3-2-1 count-in appears left of it. Draw cost is reported in
the sync overlay (F3). A line's syllable positions are measured once (cached per line and
size) and measured again after a resize or when a font face has finished loading: the
fonts' subsets load on first use, so a lyric with a letter outside latin was first
measured in the fallback face (`fontGeneration()` in `theme/fonts.ts`).

## Microphones and scoring

See `docs/mic-timing.md` for clocks, latency and calibration.

- `mics/manager.ts` (`mics()`): one `MicManager` for the app, combining `LocalMics`
  (input devices, opened on demand: the players' mics, which stay open so their calibrated
  latency holds, and all of them while the mic setup shows; leaving it closes the ones no
  player uses, and a closed device's pitch worklets end; after a device change, plugged in,
  out or back, the players' devices are opened again at once) and `PhoneHub` (`/ws/host`;
  disconnected phones no player uses are forgotten after 10 minutes, at most 24 are
  kept). Frames are `MicFrame { refCtx, midi, level }`.
- `sing/singers.ts`: who sings when nobody has to be asked. `sing/players.ts`: `PlayerState`
  per lane from the song's singers (place, name, mic, difficulty; duet voice chosen on the
  parts panel).
- `sing/scoring.ts`: `MicPitchSource` maps a mic's frames to song time;
  `PlayerScoring` wraps the `Scorer` of `@ultragecko/game-wasm` (parsing the song's
  `.txt` with the same parser as the server), fills `sung` (decided segments),
  `provisional`, `score` and line-rating popups; `micIndicator` gives the lane's live
  input state.
- `sing/sung-display.ts`: what the lanes draw of the singing, built from the newest pitch
  frames, not from the scorer's segments (those are per beat and decided 60 ms after the next frames
  arrive, and the provisional ones are re-evaluated every frame, so the fill trailed the
  cursor by the frame delivery delay, ~180–210 ms p50/p95 for local mics in the e2e
  setup, ~25–80 ms for phones, and jumped between rows). One bar per run of voiced frames
  on a note; the open bar is drawn up to the cursor while the voice is fresh (the delivery
  delay is measured continuously), bars never shrink; pitch median-smoothed (70 ms),
  octave-folded to the target with hysteresis, on the note's row within the difficulty's
  tolerance, else on a whole-semitone row with
  hysteresis; in a note's first 120 ms (scoops) its first bar moves to the settled row
  rather than leaving a stub. The scorer only colours bars (hit/miss) once it has decided them; scoring is
  unchanged. `pnpm sing-e2e --library DIR --display` measures cursor-to-fill gap and row
  stability for local and phone mics with a sine and a voice-like singer (vibrato, scoops,
  breath noise).
- `sing/pitch-dot.ts`: the **pitch dot**, see below.
- `sing/renderer.ts`: sung pitch over the target notes: hits as lit tubes in the
  player's colour (golden: white-hot core in an amber halo), misses as thin hollow
  outlines (hit vs miss differ by brightness and fill, not only colour). Lanes are light,
  see-through glass without a coloured outline, with a scrim only behind the gutter's
  text. Who is singing shows in the gutter, from before the first note and while paused:
  the gecko switches from listening to singing (mouth open, held 140 ms so consonants do
  not flicker it; asleep without a mic or after 4 s of silence) and glows in the player's
  colour. On a run it belts it out (streak pose, `sing/streak.ts`): while the voice is on
  and either the last 4 scored notes were all hit (a note is hit when the scorer's
  decided beats were on pitch for ≥ 80 % of its time; counted once the whole note is
  decided, so ~0.3 s late; freestyle notes neither build nor break a run) or a golden note
  is being hit right now (the lane's own bar on it is on pitch). It drops back to singing
  / listening when the run breaks or the voice stops, but not before it has shown the
  streak pose for 400 ms (no flicker; asleep at once). No sound; on at every effects
  level, like the singing pose. The mic level is a column of five small round pips beside the gecko,
  lighting bottom-up in the player's colour, every lit one glowing, the top one most (round and
  vertical, so it never reads as a note). The gutter also shows name, score and the mic
  state (no mic / silent / disconnected). Layout: 1–3 players are full-width rows; four
  to nine stand in two columns (P1 P2 / P3 P4 / …; in a duet the players of a voice come
  together), each line drawn across half the width. A tube is exactly as long as its note and
  at most 2.8 % of the notes' width thick; the fill is a smaller tube inside it. `pnpm
  party-e2e` plays nine singers on ten simulated phones (`--looks`: pictures of every layout).
- The shell grants microphone access (`media`, audio only) to the game's own origin and
  nothing else (`shell/src/main.ts`).

### Pitch dot

A small glowing dot in the player's colour on each lane's playhead, at the pitch the
player sings right now (Settings → Game → *Pitch dot*, default On), so singers can find
their starting tone during an intro or a break and see their voice go up and down. Code:
`sing/pitch-dot.ts` (pure, unit-tested in `web/app/test/pitch-dot.test.ts`), drawn by
`renderer.ts` (`drawPitchDot`), fed in `screens/sing.ts` (`followLivePitch`).

- **When**: whenever the detector hears a pitch in the player's mic, from about −50 dBFS on. That
  is softer than what scoring counts (`SILENCE_LEVEL`): people hum softly to find a note. From
  the moment the lanes show (under the title card, before playback starts, intros, breaks,
  between lines, during notes, practice runs, restarts, quick pause with Space). Hidden
  behind the pause menu and the duet parts panel, and when the setting is Off.
- **Size**: core radius 28 % of a tube's height, at least 4.5 and at most 9 reference px
  (≈ 7 px at 1080p with one player, ≈ 6 px in the 2×2 grid; 4 px minimum), a dark rim and a
  white centre; the glow sprite (2.8 core radii, made once per layout) follows the Effects
  setting (full / softer / none). The white playhead line stays visible above and below it.
- **Smooth pitch dot** (setting, default On): the dot is at the exact pitch (`trueLanePitch`);
  only its octave follows the reference note, as in scoring. So on Easy and Medium it can be
  beside a tube whose note counts. Off: the mapping under "Folding and the tube" (`dotLanePitch`).
- **Reference note** (what the dot is folded to): the pitched note (normal or golden) under
  the playhead, else the player's next pitched note: during intros, breaks and between lines
  it is placed against the first note to come, so you can pre-tune to it; a note of the next
  line is placed in the shown line's window. Freestyle and rap notes are never the
  reference (they score no pitch). Each player uses their own voice's notes (duets).
- **Folding and the tube**: the pitch is moved by octaves to the one nearest the reference
  (0.5 semitone hysteresis at ±6, so it does not flip between top and bottom), like the
  scorer, which ignores the octave and rounds to the nearest semitone. Every pitch the
  player's difficulty accepts (|Δ| < tolerance + 0.5: Easy ±2.5, Medium ±1.5, Hard ±0.5
  semitones) is drawn inside the tube (within ±0.4 semitone of its centre; the tube is ±0.6),
  so the dot is on the tube exactly when the note would score; a rejected pitch starts just
  outside it (±0.75) and blends back to its true distance over the next semitone, beyond
  that it is drawn at its true distance. Continuous, not snapped to semitones: slides and
  vibrato show. The dot may go up to 1.1 semitones past the window's outermost rows (into
  the lane's padding, so a rejected pitch next to a note at the edge still shows off its
  tube); further out it is clamped there, drawn dimmer with a small arrowhead pointing out.
- **Smoothing**: each voiced frame is first moved by octaves next to the previous one (a
  detector octave error then changes nothing), then a median of the last 3 frames (≈ 30 ms
  at the 10 ms hop) drops single-frame outliers, then a one-pole filter with τ = 35 ms, run
  per drawn frame, glides to it (63 % in 35 ms, 95 % in ~105 ms). A tone after ≥ 250 ms
  without voice starts where it is (no glide from the last one). Shown after the first
  voiced frame (30 ms fade in); hidden after 4 unvoiced frames in a row (≈ 40 ms of silence)
  or when no voiced frame arrived for 80 ms (local) / 200 ms (phones), fading out in 80 ms.
- **Phones**: frames arrive in ~20 ms batches; the filter turns each batch's step into a
  glide, the 200 ms hold bridges batches and Wi-Fi jitter, and the dot fades out when they
  stop (disconnects).
- **Live, not scored, so it can lead the fill**: the dot uses the newest frame as it arrives
  (a manager subscription, arrival time) and compares it with the note under the playhead
  *now*, with no latency offset and no scoring delay. The scorer and the sung bars
  (`sung-display.ts`) put the same frame at its compensated song time, capture time minus
  the mic's latency offset (speaker/TV delay, unreported buffering; docs/mic-timing.md),
  which is earlier than the playhead by that offset plus the frame's delivery delay. So at
  a note change the dot already judges the voice against the new note while the fill still
  credits it to the previous one: the dot leads the fill by the mic latency (with a 150 ms
  offset, the dot lands on a new tube up to ~150 ms before the fill starts there). Singers
  who hear the music late (the reason for the offset) also reach each note that much after
  the playhead, so the dot shows when they really arrive; scoring is unaffected. It never
  changes scoring, the sung fill or the level pips.
- **Cost**: no allocation per frame (a fixed 3-frame median buffer, a reused placement
  object, the glow sprite cached per lane); sing-perf (4 players, 1080p, full effects):
  canvas draw p50 0.6 → 0.7 ms, p99 1.1 → 1.2 ms, frame intervals unchanged
  (16.7 / 16.8 / 16.8 ms p50 / p95 / p99), `--pitch-dot off` to compare.
- **Checks**: `pnpm sing-e2e` hums in the intro fixture (dot on the waiting playhead at
  the hum folded to the first note, gone in silence, Off hides it, hidden behind the pause
  menu), and samples every frame of the 4-, 2- and phone 3-player runs: on the playhead,
  inside the lane, small, folded to the sounding note, on the tube when the scorer accepts
  the singing (perfect on Hard, a semitone sharp on Medium / Easy) and off it when it does
  not (a semitone sharp on Hard).

## Verification tools

Every e2e suite runs against the generated demo library (`testdata/generated/demo-library`,
made-up songs from `scripts/gen-demo-library.py`, which every suite runs first: it only adds
songs that are missing, so an older demo library gets new ones; needs Python with Pillow,
Node and ffmpeg) unless `--library DIR` names another one, which is only read. Each
run uses a temporary data directory, never the user's. Pass options through pnpm with `--`,
e.g. `pnpm e2e -- --library ~/Songs`. Shared helpers are in `shell/e2e/lib.mts` (options,
condition waits that fail with what they waited for, Chromium for simulated phones).

Test hooks: the game exposes `window.ugApp`, `ugMics`, `ugSettings`, `ugQueue` and
`ugPitch`, the phone page `ugGuest` and `ugMic`, only when the page runs for automation
(`web/pitch/src/automation.ts`): `?automation=1` in its URL, or `globalThis.__ugAutomation`
set before its scripts run. The e2e, perf and screenshot scripts launch the shell with
`--automation`, which loads the UI with `?automation=1` (`gameWindow()` in `lib.mts` checks
it); simulated phones get the flag from an init script (`automate()`). Normal runs have no
hooks.

- `pnpm test`: unit tests with `node --test` (no build needed): clock sync and the pitch
  worklet's stream timestamps, re-anchored after an input gap (`web/pitch/test`), and in `web/app/test` the calibration maths, the song timeline,
  settings sanitising, migration and the settings store (no save before a successful load,
  serialised saves), the preview start, the line-quality mapping of the song overview and
  results strip, phone pruning, the ordering of queue commands and the pitch dot (reference note, octave folding, tolerance mapping, smoothing); in `shell/test` the
  update check (version precedence, newest release, the kept answer, offline and errors →
  nothing), when updates are downloaded and installed, and replacing and restarting an AppImage. `web/app/test/setup.ts` lets Node load the app's extensionless imports. The scoring wasm has its own tests
  (`pnpm --dir web/game-wasm test`, after `pnpm wasm`).
- `pnpm e2e` (`shell/e2e/smoke.mts`): launches the real app via playwright's Electron
  support with an unfocused window, drives it with the keyboard and saves screenshots to
  `testdata/generated/e2e-shots/`. It builds a small fixture library in a temp dir
  (symlinks into the library plus edited copies of one `.txt`) for a song whose `#VIDEO`
  names an AVI (the folder's own, or a few seconds of MPEG-4 made with `ffmpeg`), for an
  unplayable song, and a song with MPEG Layer II audio in an `.mp3` (3 s generated with
  `ffmpeg`), so these cases are covered whatever media the library has. It also checks
  Home/End/PageUp/PageDown and Esc→toolbar in song select, Tab player switching, the
  results/sound previews (no highscores written), the results music stopping when the
  results are left as it starts, the mic setup with 14 mocked inputs, and resources: live
  capture tracks, AudioContexts and pitch worklets are counted (an init script wraps
  `getUserMedia` and `AudioContext`) and must be the same after repeated mic setup visits
  and songs; song tags (tiles and details show exactly the server's tags, a featured
  artist on the artist line, a noisy `#EDITION` never as a tag, `#TAGS` only in the
  details), the filters (Ctrl+D/T/O cycles with counts against the API, the panel, random
  inside them, the Esc order) and the toolbar's geometry at 1024×640, 1280×720, 1366×768
  and 1920×1080 (idle, one filter, long filters with a long count and the update note:
  no child overlaps another or leaves the bar; screenshots `02t-toolbar-*`). Song choices: `--song`
  (with video), `--duet-song`, `--search`, `--legacy-folder`; the defaults exist in the demo
  library. Every suite closes the app like a user quits (`closeApp` in `lib.mts`); an app
  still running 10 s later is killed and fails the run.
- `pnpm library-e2e` (`shell/e2e/library-e2e.mts`): generates small libraries in a temp dir
  and stubs the folder dialog (`ULTRAGECKO_TEST_FOLDER_PICK`). First start without a folder
  (cancel, a file refused, a folder chosen and saved), a missing saved folder (reason, Try
  again before and after it appears), Settings → Library (switching between two libraries
  with queue cleanup, Rescan now), song select during a long scan (the game is told a scan
  runs while songs are added in batches and rescanned: refreshes keep the focused song in
  place and the toolbar focus), the demo library (or `--library`) opening with every
  song listed, and the update note (not shown without a newer release, shown for one given
  by the test hook, hidden while the setting is Off, Ctrl+U opening the releases page; the
  real request against a local releases API: one plain GET, cached; an error answer, a
  closed port or an older release show nothing). Screenshots in
  `testdata/generated/library-e2e-shots/`.
- `shell/e2e/update-e2e.mts` (Linux, about half a minute): a packaged AppImage updates itself to
  a newer one from a local server (how to build the two: see the file).
- Packaged builds: `pnpm --dir shell package-check -- --app PATH` (`shell/e2e/package-check.mts`)
  checks an AppImage, `linux-unpacked/ultragecko` or installed `ultragecko.exe` with a
  throwaway data directory: songs listed (and the start time), the bundled server, the
  version, the phone page on HTTPS, a song starting, a clean quit leaving no process, nothing
  written next to the app. `--app PATH` also runs `smoke.mts` and `library-e2e.mts` against
  a packaged build (`gameLaunch` in `lib.mts`). See `docs/releasing.md`.
- `pnpm queue-e2e` (`shell/e2e/queue-e2e.mts`): the party queue with the real app and two
  headless Chromium phones (phone viewport), including the song tags in the phone's search
  and queue and in the game's queue list, and the phone's Filter sheet; screenshots in
  `testdata/generated/queue-e2e-shots/`.
- `pnpm join-e2e` (`shell/e2e/join-e2e.mts`): joining a song in the game (keys, mouse,
  countdowns, results, queue) and on four headless phones, who always sings, and switching phones on and off; screenshots in
  `testdata/generated/join-e2e-shots/`. The other suites start with one player
  (`seedPlayer`) and set who sings (`setSingers` in `lib.mts`), so nobody is asked.
- `pnpm sing-e2e` (`shell/e2e/sing-e2e.mts`): sings a song with a synthesized singer
  through fake microphones (local: Chromium's fake capture device with a stereo WAV; phone:
  a headless Chromium on the phone page through the server relay) and checks scores,
  calibration, seeking/practice, finish song, duet parts, highscores, the pitch dot, and that scoring and
  the end of the song keep going while the window is hidden. Playback is aligned to marker
  tones in the recordings, measured in audio context time; each run also reports where the
  sung tones start against their notes (≈0 ms when aligned). The suite plays an inaudible
  tone first, because the session's first sound can set the context clock back by
  150–250 ms against the still running fake capture, which would misalign the first song.
  Screenshots in `testdata/generated/sing-e2e-shots/`. About 10 minutes.
- `pnpm --dir web/mic e2e` (`web/mic/e2e/mic-e2e.ts`, after `pnpm --dir web/mic build`):
  the phone mic path (pitch frames relayed to a host) with Chromium's fake microphone
  playing generated WAVs, against a server on free ports with a throwaway data directory.
- `pnpm sync-check --library DIR` (`shell/src/sync-check.ts` +
  `web/app/src/synccheck/`): plays songs through the sing screen and writes
  `testdata/generated/sync-check/report.{md,json}` with presented-drift statistics.
- `pnpm perf --library DIR` (`shell/e2e/perf.mts`): start-up, song select, song start,
  memory across songs, background behaviour, server API and phone relay; see
  `docs/performance.md`.
- `node shell/e2e/scale.mts --library DIR` (after `pnpm --dir shell build`): frame-time
  statistics for scrolling, paging and searching the song grid of a big library (used with
  a generated 5000-song library).
