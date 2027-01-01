<p align="center">
  <img src="docs/hero.png" alt="ultragecko: the wordmark as a pink and cyan neon sign, with four singing neon geckos" width="100%">
</p>

**ultragecko** is a karaoke party game for your living room: it plays your UltraStar song
library on the big screen, scores up to nine singers, and turns guests' phones into
microphones and song request remotes.

## What it does

- **Plays UltraStar songs.** Reads UltraStar `.txt` charts with their audio, video,
  cover and background, including duets, golden notes, freestyle and rap notes, legacy
  1.x and 2.x-draft files and the usual encoding quirks.
- **Phones as microphones.** Guests scan a QR code, and their phone becomes a
  microphone over Wi-Fi, without installing an app. A phone that was locked or lost the
  Wi-Fi comes back by itself. Pitch detection runs on the phone (WebAssembly in the
  browser), and only pitch frames are sent to the game. USB, analog and wireless
  receiver mics work as well, with each stereo channel usable as a separate mic.
- **Party queue.** Guests search the library on their phone, queue songs, vote others up and
  keep favourites. Is a song missing? They request it, with a note such as "the live version".
  The game shows who is next, asks who sings, and starts the next song after the results.
- **Up to nine singers at once, duets included.** Join on the phone or at the computer before
  each song, and choose your part of a duet. Each player has their own difficulty: Easy, Medium,
  Hard, or an exact limit in cents. Latency is calibrated per microphone with test tones.
- **Your own gecko.** Every player has one, with its own colour, pattern and crest, chosen on
  the phone or in the game.
- **Find your note.** A small dot on each lane's time line shows the pitch you are
  singing right now, also in intros and breaks (a setting, on by default).
- **Scoring like UltraStar Deluxe.** 10,000 points split into notes, golden notes and
  line bonus, with Easy/Medium/Hard pitch tolerance. Each song keeps local highscores.
- **Large libraries.** Songs are indexed in SQLite and rescanned in the background. The
  virtualised song grid is tested with 5,000 songs. You can search as you type, sort,
  filter (duets, `#TAGS` such as Christmas, whose library), pick a random song and
  preview audio.
- **Clean titles, plain tags.** Titles show only the song's name; duets, live and other
  versions, the film or show a song is known from, and (when the same song exists twice)
  its language or length show as small tags after the artist, the same everywhere.
- **Even song volume.** The server measures every song's loudness, and the game plays
  them all at about the same volume (a setting, on by default).
- **Library tools.** `ultragecko library plan/apply` merges several people's libraries
  into one: duplicates are grouped and the best copy is kept, charts are fixed
  (encoding, line endings, headers, media names), unplayable media is converted, and
  each song records whose collection it came from. A separate research prototype
  (`tools/sync-analysis`) finds charts that are out of sync with their audio.
- **Library overview.** In the settings: the songs guests asked for, and songs that cannot be
  sung, are there twice, miss a picture or have small faults, each with the reason.
  Something off while you sing? Flag the song in the pause menu, on the results (Ctrl+E) or on
  a phone; it waits there until it is fixed.
- **Updates itself** on Windows and as an AppImage, never while somebody sings. You can choose
  to only be told, or turn it off.
- **Keyboard first.** Every screen works with arrows, Enter and Esc, from the sofa. The mouse
  works for menus, queue and singers, too.

## Screenshots

All screenshots use a generated demo library: made-up songs, synthesized music and
generated covers.

| | |
| --- | --- |
| ![Song select](docs/screenshots/song-select.png) | ![Two players singing](docs/screenshots/sing-2-players.png) |
| **Song select**: cover grid, song details with highscores, the party queue | **Singing**: glass-tube notes fill with each singer's light |
| ![Nine players singing](docs/screenshots/sing-9-players.png) | ![Results](docs/screenshots/results-4-players.png) |
| **Nine players** at once | **Results**: score race, end titles, highscores, next song in the queue |
| ![Title card](docs/screenshots/sing-title-card.png) | ![Microphones and players](docs/screenshots/mic-setup.png) |
| **Title card**: the song title strikes on like a neon sign | **Microphones & players**: local inputs, phones, levels, latency |
| ![Phone page](docs/screenshots/phone.png) | ![Settings](docs/screenshots/settings.png) |
| **On a guest's phone**: microphone, song search, queue | **Settings** |
| ![Library overview](docs/screenshots/library.png) | |
| **Library overview**: what guests asked for, and songs that need attention | |

<p align="center"><img src="docs/screenshots/sing.gif" alt="A few seconds of singing" width="880"></p>

## Status

ultragecko is early and under active development.

- It is played on **Linux** and **Windows**, at real karaoke parties with up to ten people.
  Development happens on Linux.
- Phones as microphones work on **Android** (tried with Chrome and Firefox). iPhones have not
  been tried yet.
- Planned: a hosted song library and offline sync between ultragecko instances.

## Install

Downloads are on the [releases page](https://github.com/Maximilian-Walz/ultragecko/releases).
All releases are early test versions (marked "Pre-release"). Everything the game needs is in
the download; there is nothing else to install. Each release has a `SHA256SUMS` file:
`sha256sum -c SHA256SUMS --ignore-missing` checks what you downloaded.

**Linux, AppImage** (one file, runs on most distributions with glibc 2.35 or newer, e.g.
Ubuntu 22.04, Debian 12 and later):

```sh
chmod +x ultragecko-*-x86_64.AppImage
./ultragecko-*-x86_64.AppImage
```

It needs FUSE, which desktop distributions have; `libfuse2` is not needed. On Ubuntu 24.04
and later the AppImage runs its window without Chromium's sandbox (Ubuntu keeps the user
namespaces the sandbox needs for programs with an AppArmor profile, and an AppImage has
none). The game only shows its own pages, but it is a protection less: the `.deb` installs
that profile and keeps the sandbox.

**Linux, Debian/Ubuntu package** (`.deb`, x86-64): it installs the game to `/opt/ultragecko`
with a menu entry and the `ultragecko` command.

```sh
sudo apt install ./ultragecko_*_amd64.deb
```

**Windows** (64-bit): run `ultragecko-*-setup-x64.exe`. It installs for
your user only, without administrator rights. The installer is not signed yet, so Windows
SmartScreen says "Windows protected your PC" and names an unknown publisher: click
**More info**, then **Run anyway**. (Signing needs a paid certificate; until then this
warning shows for every download of an unsigned program. Check the file against
`SHA256SUMS` if you want to be sure it is the one from this page.)

**First start:** the game asks for your song folder (the folder that holds your UltraStar
song folders, see [Adding songs](#adding-songs)); you can change it later under Settings →
Library.

**Players:** every microphone somebody sings with is a player. On first start the game opens
**Microphones & players**, where you choose and name the players of the microphones on this
computer; phones are players as soon as they connect, with the name entered on the phone.
There can be any number of players. Before each song up to nine of them join, on their phone
or with their number on the keyboard. Players with **Always sings** switched on are in every
song without being asked. Microphones of this computer are inactive until you switch them
on; phones are active at once and have the same switch on their page.

**Phones as microphones:** phones must be on the same Wi-Fi network as the computer. Open
**Microphones** in song select and scan the QR code. Phones connect to port **8443/tcp** of
the computer, so a firewall must let that port in from the local network:

- Ubuntu with ufw: `sudo ufw allow 8443/tcp` (or only from your network, e.g.
  `sudo ufw allow from 192.168.1.0/24 to any port 8443 proto tcp`).
- Windows asks the first time the game starts whether `ultragecko` may use the network:
  allow it for **private networks** (your home Wi-Fi must be set to "Private").

If port 8443 is in use by another program, the game takes another free port and shows it in
the QR code and address; allow that one instead, or free 8443. The phone shows a certificate
warning once ("Your connection is not private"): browsers allow microphone access only on
HTTPS pages, and no certificate authority issues certificates for a home network address,
so the game makes its own (self-signed) certificate. Accept it on the phone (Chrome:
Advanced → Proceed). The certificate stays the same between runs.

### Updating

The Windows version and the AppImage update themselves: a new version is downloaded in the
background, never while somebody sings, and installed when you quit the game. Once it is
downloaded, song select shows "Restart to update to 0.7.0" at the end of the key hints;
Ctrl+U (or a click) does that at once. The AppImage keeps its file name and place, so
shortcuts go on working.

The `.deb` cannot do that without your administrator password, so there the game only shows
"Update available: 0.7.0", and Ctrl+U opens the download page. Install it with
`sudo apt install ./ultragecko_<version>_amd64.deb`. The same note appears if a download
fails, or if the AppImage is in a folder you cannot write to. Updating by hand always works
too: replace the AppImage, or run the new Windows installer.

**0.5.0 and older do not update themselves:** install the next version by hand once.

Settings, highscores and the song index are kept. Settings → Advanced → **Updates** has
*Automatic*, *Only tell me* and *Off*.

What is sent: at every start the installed game asks GitHub's public API for this
repository's list of releases (`https://api.github.com/repos/Maximilian-Walz/ultragecko/releases`)
and, if there is a newer one, downloads it from there. These are plain requests without an
account, cookies or anything that identifies you, your computer or your songs (the
User-Agent is just `ultragecko-update-check`). GitHub sees your IP address, as with any web
request. With *Off* no request is made. Every download is checked against the checksum in
the release before it is used. The files are not signed yet, so that protects against damaged
downloads, not against somebody who takes over this repository.

### Uninstall

- AppImage: delete the file.
- `.deb`: `sudo apt remove ultragecko`.
- Windows: Settings → Apps → Installed apps → ultragecko → Uninstall.

Uninstalling keeps your settings, highscores and song index (your songs are never touched).
To remove them too, delete these folders:

| | Linux | Windows |
| --- | --- | --- |
| Settings, highscores, queue, chosen song folder, phone certificate | `~/.local/share/ultragecko` (or `$XDG_DATA_HOME/ultragecko`) | `%APPDATA%\ultragecko` |
| Song index and cover thumbnails (rebuilt when missing) | same folder (`index/`, `cache/`) | `%LOCALAPPDATA%\ultragecko` |
| Window profile (browser cache, last update check) | `~/.config/ultragecko` | `%APPDATA%\ultragecko\electron` |
| Downloaded updates | `~/.cache/@ultrageckoshell-updater` | `%LOCALAPPDATA%\@ultrageckoshell-updater` |
| The program | the AppImage file, or `/opt/ultragecko` (`.deb`) | `%LOCALAPPDATA%\Programs\ultragecko` |

### Library tools in the packages

The `ultragecko library plan/apply` merge tool (see [What it does](#what-it-does)) is the
server program inside the package: `/opt/ultragecko/resources/ultragecko library …` (`.deb`),
`"%LOCALAPPDATA%\Programs\ultragecko\resources\ultragecko.exe" library …` (Windows); for
the AppImage, extract it first (`./ultragecko-*.AppImage --appimage-extract`, then
`squashfs-root/resources/ultragecko`). It needs [FFmpeg](https://ffmpeg.org/download.html)
(`ffmpeg` and `ffprobe` on the PATH) and says so if they are missing; the game itself does
not need FFmpeg.

## Build from source

Prerequisites:

- Rust (stable, edition 2024) with the `wasm32-unknown-unknown` target and
  `wasm-bindgen-cli` 0.2.130 (it must match the pinned crate version)
- Node 24 and pnpm
- ffmpeg (with ffprobe), only for `ultragecko library plan/apply`, the tests and the demo
  library

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked

git clone <this repository> ultragecko && cd ultragecko
pnpm install
pnpm game      # builds everything, then starts the desktop app
```

`pnpm game` runs `pnpm build` (the two WebAssembly modules, phone page, game UI, release
server, desktop shell) and then `pnpm start`. After that, `pnpm start` is enough. On first start the game
asks for your song folder; you can change it later under Settings → Library. Settings,
highscores and the song index are kept in your user data folder
(`~/.local/share/ultragecko` on Linux), not in the repository. `--library DIR` overrides
the saved folder for one run.

Phones need to be on the same Wi-Fi network. Open **Microphones** in song select and scan
the QR code. The phone shows a certificate warning once, because the certificate is
self-signed.

No songs yet? `python3 scripts/gen-demo-library.py` generates the made-up demo library
used for the screenshots into `testdata/generated/demo-library` (needs Pillow, Node and
ffmpeg). You can then run `pnpm start --library "$PWD/testdata/generated/demo-library"`.

## Adding songs

No songs are included. ultragecko plays songs in the UltraStar format: one folder per
song, with a `.txt` chart and its audio, and optionally a cover, background and video.
Choose the folder that holds your song folders when the game asks on first start, or later
under Settings → Library. `--library DIR` (repeatable) overrides it for one run. New and
changed songs are picked up in the background on every start.

## Controls

| Where | Keys |
| --- | --- |
| Everywhere | Arrows move, Enter confirms, Esc goes back, F11 toggles fullscreen |
| Song select | Type to search; F10 settings; Tab sort; Ctrl+R random song; Ctrl+M preview on/off; Ctrl+F filter panel; Ctrl+D duets / no duets; Ctrl+T songs with one tag; Ctrl+O songs from one person's library; Esc clears the search, then the filters; Home/End, PageUp/PageDown |
| Party queue | Ctrl+A add the focused song; Ctrl+N sing the next queued song; Ctrl+L open the queue list |
| Library overview (Settings) | ←/→ choose a list (requests, flagged songs, songs that can't be sung, doubles, missing pictures, small faults); Enter show the file; Backspace tick off a request or a flagged song; Ctrl+R rescan |
| Update note | Ctrl+U restart into the new version, or open the download page (song select, only while the note shows) |
| Singing | Space pause/resume; Esc pause menu (also to flag a song when something is wrong with it); Enter skip a long intro, break or outro; ←/→ seek 10 s (practice, no highscores); F3 sync overlay |
| Results | Enter continue; Ctrl+E something is wrong with the song; Ctrl+M music on/off |
| Who's singing? (before a song, and for the next song on the results) | 1–9 join / leave; ↑/↓ and Space too; Enter start the song; any other key stops the countdown; Esc back |
| Microphones & players | ↑/↓ choose a player; Tab next field; ←/→ change a value (Shift: smaller latency steps); Enter or Space flip a switch; Enter on the gecko changes it, on **Calibrate latency** starts that; type to rename |

Plain letters always type. Commands use named keys or Ctrl+letter. With the mouse, click the
key hints at the bottom of a screen: they do what the key does.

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

## Documentation

- [docs/game-ui.md](docs/game-ui.md): screens, input, timing model, look and sound, scoring
- [docs/mic-protocol.md](docs/mic-protocol.md): phone microphone protocol and relay
- [docs/mic-timing.md](docs/mic-timing.md): mic latency, clocks and calibration
- [docs/library-api.md](docs/library-api.md): library index, HTTP API, merging libraries
- [docs/queue-api.md](docs/queue-api.md): party queue API and rules
- [docs/spike-shell-playback.md](docs/spike-shell-playback.md): audio/video playback measurements in Electron
- [docs/releasing.md](docs/releasing.md): packages, the release workflow, cutting a release

## Development

```sh
pnpm dev --library ~/Songs       # wasm + phone page, debug server + Vite (HMR) for the game UI + Electron
pnpm typecheck                   # web/pitch, web/app, web/mic, shell
pnpm test                        # unit tests (node --test), no build needed
cargo clippy -p ultragecko-server --all-targets && cargo test -p ultragecko-server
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

The e2e suites need `pnpm build` first and use the generated demo library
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

Run the server on its own with `cargo run -p ultragecko-server -- --library ~/Songs`,
then open `http://127.0.0.1:8080/`. The game UI runs in a normal browser too, but
autoplay needs a click there.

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

## Roadmap

- A hosted song library and offline sync between ultragecko instances (the library API
  is already designed to be used from another instance)

## Credits

- Song format: UltraStar and [UltraStar Deluxe](https://github.com/UltraStar-Deluxe/USDX) defined the `.txt`
  chart format and the scoring model that ultragecko follows. ultragecko is an
  independent project and is not affiliated with UltraStar Deluxe.
- Fonts (bundled through [Fontsource](https://fontsource.org/), SIL Open Font License 1.1):
  [Tilt Neon](https://github.com/googlefonts/Tilt-Fonts) (The Tilt Project Authors),
  [Atkinson Hyperlegible Next](https://github.com/googlefonts/atkinson-hyperlegible-next)
  (The Atkinson Hyperlegible Next Project Authors).
  [Big Shoulders Display](https://fonts.google.com/specimen/Big+Shoulders+Display) (same
  licence) is only used to draw the demo library's covers.
- Gecko artwork: generated with ChatGPT image generation. The geckos in the
  game are vector drawings made from it by `scripts/draw-geckos.mjs`.

## Licence

ultragecko is licensed under the [GNU General Public License v3.0 or later](LICENSE)
(GPL-3.0-or-later). You may use, study, change and share it, and if you distribute a
changed version, you must share its source under the same licence.

No songs are included. The bundled fonts and artwork have their own terms, listed under
[Credits](#credits); the fonts' licence texts ship next to them in the built pages
(`licenses/`). Third-party code compiled into the program (Rust crates, Electron) is
listed with its licences in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
(regenerate with `pnpm licenses`).
