<p align="center">
  <img src="docs/hero.png" alt="ultragecko: the wordmark as a pink and cyan neon sign, with four singing neon geckos" width="100%">
</p>

**ultragecko** is a free karaoke party game for your living room. It plays your
[UltraStar](https://github.com/UltraStar-Deluxe/USDX) songs on the big screen, scores up to
nine singers at once, and turns your guests' phones into microphones. They just scan a QR
code; there is no app to install.

**[Download for Windows and Linux](https://github.com/Maximilian-Walz/ultragecko/releases)** ·
[Install](#install) · [Player's guide](docs/guide.md) · [Contributing](CONTRIBUTING.md)

<p align="center"><img src="docs/screenshots/sing.gif" alt="A few seconds of singing" width="880"></p>

## What it does

- **Phones as microphones.** Over your own Wi-Fi, in the phone's browser. USB, analog and
  wireless microphones work too, mixed as you like.
- **A queue for the whole party.** Guests search your songs on their phone, queue them, vote,
  and ask for songs that are missing.
- **Up to nine singers at once,** duets included, each with their own difficulty and their own
  neon gecko.
- **Scores you know** from UltraStar Deluxe, with highscores for every song.
- **Made for big collections.** Fast search and filters for thousands of songs, all at about the same
  volume. The game shows which songs are broken or doubled, and you can flag one while you sing.
- **Easy from the sofa.** Everything works with a keyboard, most things with the mouse.

| | |
| --- | --- |
| ![Song select](docs/screenshots/song-select.png) | ![Nine players singing](docs/screenshots/sing-9-players.png) |
| Choosing a song | Nine singers at once |
| ![Phone page](docs/screenshots/phone.png) | ![Results](docs/screenshots/results-4-players.png) |
| On a guest's phone | The results |

<sub>The pictures show a demo library with made-up songs.</sub>

## What you need

- A computer with **Windows** or **Linux** (64-bit), ideally connected to a TV.
- **Your own songs** in the UltraStar format: one folder per song with a `.txt` file and its
  audio, and optionally a cover, background and video. No songs are included.
- Something to sing into: microphones, or **Android** phones in the same Wi-Fi. iPhones have
  not been tried yet.

ultragecko is young and changes quickly, but it has already carried real karaoke nights with
ten people.

## Install

Get the newest version from the
[releases page](https://github.com/Maximilian-Walz/ultragecko/releases). All versions are still
marked "Pre-release".

| System | File | How |
| --- | --- | --- |
| Windows | `…-setup-x64.exe` | Run it. Windows warns about an unknown publisher, because the installer is not signed: click **More info**, then **Run anyway**. |
| Ubuntu, Debian | `…_amd64.deb` | `sudo apt install ./ultragecko_*_amd64.deb` |
| Other Linux | `…-x86_64.AppImage` | `chmod +x ultragecko-*.AppImage`, then start it. |

On the first start, choose the folder with your songs. To use a phone as a microphone, open
**Microphones** and scan the QR code. The phone shows a certificate warning once; that is
expected. If a phone cannot connect, it is usually the firewall. The guide
[helps with both](docs/guide.md#phones-as-microphones).

**Updates:** on Windows and with the AppImage the game updates itself. With the `.deb` it tells
you when there is a new version. Versions up to 0.5.0 need to be updated by hand once. More in
the [guide](docs/guide.md#updating), also on what is sent and how to turn it off.

## Learn more

- **[Player's guide](docs/guide.md):** players and microphones, all keys, updating, uninstalling,
  merging song collections
- **[Release notes](https://github.com/Maximilian-Walz/ultragecko/releases):** what is new in each version
- **[Contributing](CONTRIBUTING.md):** building from source, how it works, tests
- **[Issues](https://github.com/Maximilian-Walz/ultragecko/issues):** report a problem or suggest something

Planned next: a shared song library that several ultragecko computers can sync from.

## Licence and credits

ultragecko is free software under the [GNU GPL v3.0 or later](LICENSE).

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
- Third-party code: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
