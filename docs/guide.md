# Player's guide

How to set up and use ultragecko. New here? Start with the [README](../README.md); this page has
the details.

- [Songs](#songs)
- [Players](#players)
- [Phones as microphones](#phones-as-microphones)
- [Keeping the library in order](#keeping-the-library-in-order)
- [Keys](#keys)
- [Updating](#updating)
- [Notes on the downloads](#notes-on-the-downloads)
- [Uninstalling](#uninstalling)
- [Merging song collections](#merging-song-collections)

## Songs

ultragecko plays songs in the UltraStar format: one folder per song, with a `.txt` file and its
audio, and optionally a cover, background and video. Choose the folder that holds your song
folders on the first start, or later under Settings → Song folder. New and changed songs are
found in the background at every start.

![Song select](screenshots/song-select.png)

## Players

Every microphone somebody sings with is a player. On the first start the game opens
**Microphones & players**, where you switch on and name the microphones of this computer.
Phones are players as soon as they connect, with the name entered on the phone.

There can be any number of players. Before each song up to nine of them join, on their phone or
with their number on the keyboard. Players with **Always sings** switched on are in every song
without being asked.

If notes light up too late or too early, use **Calibrate latency**: it plays test tones and
measures the delay of each microphone.

![Microphones and players](screenshots/mic-setup.png)

## Phones as microphones

Phones must be in the same Wi-Fi as the computer. Open **Microphones** in song select and scan
the QR code.

**Certificate warning.** The phone warns once that "Your connection is not private". Browsers
allow the microphone only on HTTPS pages, and nobody issues certificates for an address in a
home network, so the game makes its own. Accept it on the phone (Chrome: Advanced → Proceed).

**Firewall.** Phones connect to port **8443/tcp** of the computer, so a firewall must let that
port in from your network:

- Ubuntu with ufw: `sudo ufw allow 8443/tcp` (or only from your network, e.g.
  `sudo ufw allow from 192.168.1.0/24 to any port 8443 proto tcp`).
- Windows asks the first time the game starts whether `ultragecko` may use the network:
  allow it for **private networks** (your home Wi-Fi must be set to "Private").

If another program already uses port 8443, the game takes a free one and shows it in the QR code
and the address; allow that one instead.

## Keeping the library in order

Settings → **Library overview** lists the songs guests asked for, the songs somebody flagged, and
songs that cannot be sung, are there twice, miss a picture or have small faults, each with the
reason. "Show the file" opens the song's folder; the game itself changes nothing there.

Is something wrong with a song while you sing? Choose "Something's wrong" in the pause menu,
press Ctrl+E on the results, or tap the link under the song on a phone.

![Library overview](screenshots/library.png)

## Keys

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

## Updating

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

## Notes on the downloads

Everything the game needs is in the download. Each release has a `SHA256SUMS` file:
`sha256sum -c SHA256SUMS --ignore-missing` checks what you downloaded.

**Windows:** the game is installed for your user only, without administrator rights.

**`.deb`:** installs to `/opt/ultragecko`, with a menu entry and the `ultragecko` command.

**AppImage:** runs on most distributions with glibc 2.35 or newer (Ubuntu 22.04, Debian 12 and
later). It needs FUSE, which desktop distributions have; `libfuse2` is not needed. On Ubuntu 24.04
and later the AppImage runs its window without Chromium's sandbox (Ubuntu keeps the user
namespaces the sandbox needs for programs with an AppArmor profile, and an AppImage has
none). The game only shows its own pages, but it is a protection less: the `.deb` installs
that profile and keeps the sandbox.

## Uninstalling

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

## Merging song collections

The `ultragecko library plan/apply` merge tool merges several people's
song folders into a new one: duplicates are grouped and the best copy is kept, charts are
fixed (encoding, line endings, headers, media names), audio the game cannot play is
converted, and each song notes whose collection it came from. Your own folders are not
changed. See [library-api.md](library-api.md) for how it decides.

It is the server program inside the package: `/opt/ultragecko/resources/ultragecko library …` (`.deb`),
`"%LOCALAPPDATA%\Programs\ultragecko\resources\ultragecko.exe" library …` (Windows); for
the AppImage, extract it first (`./ultragecko-*.AppImage --appimage-extract`, then
`squashfs-root/resources/ultragecko`). It needs [FFmpeg](https://ffmpeg.org/download.html)
(`ffmpeg` and `ffprobe` on the PATH) and says so if they are missing; the game itself does
not need FFmpeg.
