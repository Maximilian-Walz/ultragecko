# Song library index and API

The `ultragecko` binary indexes UltraStar song folders into a SQLite database
and serves them over HTTP under `/api/v1`. The same API backs the local game
UI and, later, other ultragecko instances that use this machine as a song
server. The JSON types are defined in `crates/server/src/api/types.rs`; that
module is the source of truth, and this document describes it. The web pages'
TypeScript types (`web/pitch/src/api-types.ts`) are generated from it with ts-rs
(`crates/server/src/api/types_ts.rs`; `cargo test` fails while that file is stale,
`UG_WRITE_API_TYPES=1 cargo test -p ultragecko-server api_types` rewrites it).

## Running

```sh
# Scan once, print a summary of how well the songs parse, exit.
ultragecko scan --library ~/Songs --library /mnt/nas/Karaoke

# Run the server (`serve` is the default subcommand). The library is
# rescanned in the background; the API answers from the previous index
# state at once.
ultragecko --library ~/Songs
ultragecko serve --library ~/Songs --http-port 8080

# Without --library: the song folder saved on this device (chosen in the
# game, or with PUT /api/v1/library) is used.
ultragecko
```

| Option | Meaning |
| --- | --- |
| `--library <DIR>` | Library root, repeatable. Overrides the folder saved on this device for this run only; the saved folder is not changed. |
| `--data-dir <DIR>` | This device's data: `settings.json`, `highscores.sqlite`, `queue.json`, `library.json` (the saved song folder), `index/` (library indexes), `cache/covers/` (cover thumbnails; safe to delete), `certs/` (the phone certificate, unless `--cert-dir`). The default is the per-user data directory: `$XDG_DATA_HOME/ultragecko` or `~/.local/share/ultragecko` on Linux, `%APPDATA%\ultragecko` on Windows (indexes and the thumbnail cache there go to `%LOCALAPPDATA%\ultragecko` instead, out of the roaming profile), `~/Library/Application Support/ultragecko` on macOS. |
| `--index <FILE>` | Index file of the startup library. The default is `<data-dir>/index/<hash>.sqlite`, one per library (the hash is of the canonical folder path(s)), so two libraries never share an index. Given alone (no `--library`, nothing saved), the roots stored in that index are used. |
| `--examples <N>` | `scan` only: the number of example files shown per diagnostic kind (default 3). |

Which folder is used: `--library`, else the saved folder
(`<data-dir>/library.json`, `{"path": "…"}`), else none. Without one, every
library endpoint gets `503` with error code `no_library` and
`GET /api/v1/library` says `not_configured`. A configured folder that cannot be
opened (not there, not a folder, unreadable) does not stop the server: the
library endpoints answer `503 no_library` and `GET /api/v1/library` says
`unavailable` with the reason, until `POST /api/v1/library/retry` finds it.

The API is served on the plain-HTTP host listener only (`127.0.0.1`, default
port 8080), not on the HTTPS listener for phones. That listener answers only
requests whose `Host` is `127.0.0.1`, `localhost` or `[::1]` with its port
(against DNS rebinding) and refuses requests, including WebSocket upgrades,
whose `Origin` is not its own (`http://127.0.0.1:<port>`, or another origin
given with `--allow-origin`, e.g. the UI dev server): `403` with code
`forbidden`. Clients that send no `Origin` (curl, scripts) are served. Phones get a reduced,
read-only view of the library (search, song summary, cover image) under
`/guest/v1` on the HTTPS listener, together with the party song queue; see
`docs/queue-api.md`.

## Scanning

- The scanner walks every root recursively and follows symlinks (so song
  folders on other drives can be linked into the library). A link back to
  one of its own parent folders is a loop: it is listed as a scan error and
  not followed. The walk stops 32 folder levels below the root. Whole drives
  (`/`, `C:\`) are refused as a library folder (`too_broad`). It skips hidden entries (names that start with `.`, such as
  macOS `._*` AppleDouble files).
- Every `*.txt` file (any case) is a candidate. A candidate counts as a song
  if its decoded text starts with `#` and one of its first lines is a core
  header (`#TITLE`, `#ARTIST`, `#BPM`, `#MP3`, `#AUDIO`, `#GAP` or
  `#VERSION`). Other `.txt` files, such as readmes, and files over 4 MiB are
  counted as "not songs". A folder can hold several song files (for example
  a solo and a duet version). Each file is its own entry.
- Media is resolved relative to the folder of the `.txt` file.
  `#AUDIO`/`#MP3`, `#VIDEO`, `#COVER`, `#BACKGROUND`, `#VOCALS` and
  `#INSTRUMENTAL` all count as media references.
  - Each path component is matched exactly first. If that fails, it is
    matched case-insensitively after Unicode NFC normalization, so headers
    written on Windows, or file names written on macOS in decomposed form,
    still match.
  - Both `/` and `\` work as separators.
  - References containing `..`, absolute paths, drive letters and URLs are
    never resolved. They are reported as `outside_folder`.
- **Incremental rescans:**
  - A `.txt` file whose size and mtime are unchanged is not read again.
  - Media references of every song are re-resolved against the directory
    listings from the walk. These come with no extra I/O, so a cover added
    later appears after the next scan even if its `.txt` file did not change.
  - Songs whose files are gone are removed.
  - New and changed files are parsed in parallel (rayon) and written in
    batches of 1000, so during a long first scan songs appear batch by
    batch.
- **Unavailable roots:** if a root cannot be read, or it lists no `.txt` files
  although the index has songs for it (an unmounted NAS share, for example),
  its songs are kept. The root is reported as unavailable, both in
  `ScanReport.unavailable_libraries` and as `available: false` in the stats.
- **The index is a cache.** Deleting it is always safe. A schema change
  rebuilds it on the next start, except where an upgrade in place is known:
  the index of 0.1.0 (schema 4) gains the loudness columns and keeps
  everything else, so no full rescan is needed; schema 5 gains the song tag
  columns (display title and artist, featured artists, same-song key, version
  tags; see "Song tags") computed from the stored headers in place, and the
  next scan re-reads every chart once (for `#TAGS` and `#ULTRAGECKO-FROM`),
  keeping media, codec sniffs and loudness (schema 7; schema 6 existed only in
  development builds and is upgraded the same way); schema 8 adds the two
  indexes for the list by year, in place; schema 9 adds the audio length, which the
  next loudness pass fills in (the loudness stays meanwhile).

### Loudness

After every background scan (`serve`, not `ultragecko scan`) the server
measures the loudness of each audio file that is new or changed since it was
last measured (keyed by the file's size and mtime, like the codec sniff), so
the game can play every song at about the same volume:

- **What:** integrated loudness per ITU-R BS.1770-4 / EBU R128 (K-weighting,
  400 ms blocks, gates at −70 LUFS and −10 LU) and the true peak (4×
  oversampled, dBTP), over the whole file (at most its first 20 minutes). A
  mono file counts as dual mono, since both speakers play it. The server
  decodes the files itself with pure-Rust decoders (no ffmpeg needed): MP3,
  AAC-LC and HE-AAC (in MP4/M4A or ADTS), Vorbis, Opus (Ogg, WebM), FLAC and
  PCM WAV, also when an MP4 or WebM file carries video. A file whose decoding
  breaks off at a damaged stretch is measured up to there if that is at least
  30 s. Files it cannot decode (most MP3-inside-WAV files, MPEG Layer I/II,
  badly damaged files) and silent or shorter-than-0.4 s files get no
  measurement; such songs play unchanged (1,359 of the 1,361 test songs are
  measured).
  ReplayGain, `R128_*` and iTunes Sound Check tags are ignored: the
  measurement is the same for every format and authoritative.
- **When:** in the background, a quarter of the logical CPUs (1 to 3
  threads) at low priority (Linux: nice 10 per thread; Windows: lowest
  thread priority), one file per thread at a time. It waits while a song is
  being sung (the game reports songs it starts and ends to the queue,
  `POST`/`DELETE /api/v1/queue/playing`) and stops when the library is
  switched or the server shuts down; what was measured is kept, the rest is
  done after the next scan. Each result is written as it comes, so songs
  gain their measurement one by one. Progress is in the scan status
  (`loudness`, below). On the test library of 1,361 songs the first pass
  takes 5.6 minutes with 3 threads (`docs/performance.md`); later passes
  only measure new or changed files.
- **Where:** `loudness_lufs` and `peak_db` in every `SongSummary` (and so in
  the song detail and queue entries); the game turns them into a playback
  gain (`web/app/src/playback/loudness.ts`, `docs/game-ui.md`).

### Song ids

A song id has 24 lowercase hex characters: the first 96 bits of a SHA-256
hash over the song's normalized text. The id depends only on content, so the
same song has the same id on every machine. Moving or renaming the folder
does not change the id.

Normalization before hashing:

1. Decode the bytes as the parser does. A Windows-1252 file and its UTF-8
   conversion get the same id.
2. Drop the BOM.
3. Turn CRLF and CR line endings into LF.
4. Drop `#ENCODING:` header lines, since they describe storage, not the song.
5. Treat whitespace-only lines as empty, and drop trailing empty lines.

Everything else is significant, including trailing spaces in lyrics, which
mark word boundaries. So **editing a song (even one header) gives it a new
id.** That was the trade-off chosen over path-based ids, which would break
when folders are reorganized or differ between machines. Higher layers that
keep per-song data, such as highscores, should store artist and title next
to the id so they can re-match after an edit.

When several files have identical normalized content, they share one id.
Listings show one of them (the primary): the one with the fewest missing
media files, then the lowest library id, then the lowest path. The song
detail lists the other files under `duplicates`, and `/problems` reports
them with `duplicate: true`.

## Conventions

- Responses are JSON with `snake_case` fields. Enum values are `snake_case`
  strings.
- Times inside a song are milliseconds (float) from the start of the audio
  file. Timestamps (`added_at`, `modified_at`, `started_at`) are Unix seconds.
- Paths are relative to their library root and `/`-separated. **Absolute
  local paths never appear in responses**, and libraries are identified by
  `library_id` and their directory `name`.
- Errors have a non-2xx status and the body
  `{"error": {"code": "...", "message": "..."}}`. Codes:

  | Code | Status | Meaning |
  | --- | --- | --- |
  | `not_found` | 404 | No such song, file or endpoint. |
  | `bad_request` | 400 | Invalid query parameters. |
  | `stale` | 409 | The song file changed or vanished since the last scan; rescan. |
  | `no_library` | 503 | The server runs without a library. |
  | `internal` | 500 | Server error. |

## Endpoints

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/songs` | List and search songs |
| `GET /api/v1/songs/{id}` | Song detail with the chart |
| `GET /api/v1/songs/{id}/{file}` | Media or raw `.txt` file |
| `GET /api/v1/stats` | Library statistics and scan status |
| `GET /api/v1/origins` | Every origin with its number of songs |
| `GET /api/v1/keywords` | Every `#TAGS` keyword with its number of songs |
| `GET /api/v1/scan` | Scan status |
| `POST /api/v1/scan` | Start a rescan |
| `GET /api/v1/problems` | Songs with errors, warnings, missing media or duplicates |
| `GET`, `PUT /api/v1/library` | The song folder in use; switch it (local only) |
| `POST /api/v1/library/retry` | Try an unavailable song folder again (local only) |
| `GET /api/v1/library/file` | Where a song's file is on this computer (local only) |
| `GET`, `PUT /api/v1/settings` | The game UI's settings (local, not part of the library API) |
| `GET`, `POST /api/v1/highscores` | Highscores (local, not part of the library API) |
| `/api/v1/queue/…` | The party song queue, host side (see `docs/queue-api.md`) |

### `GET /api/v1/songs`

Query parameters (all optional):

| Parameter | Meaning |
| --- | --- |
| `q` | Search text. Every word must match, as a word prefix, the title (as written, markers included), artist, edition, genre, language, year, creator, `#TAGS` keywords, duet singer names, the version tags, the "known from" name or the word `Duet` (duets only). Matching ignores accents and case (`koln` finds `Köln`, `strasse` finds `Straße`). Special characters are treated as text, not query syntax. |
| `sort` | `relevance` (default with `q`), `artist` (default without `q`: artist, then title), `title`, `year` (songs without a year come last), `added` |
| `order` | `asc` (default) or `desc` |
| `limit`, `offset` | Paging. `limit` is clamped to 1..500 (default 50). |
| `language`, `genre`, `edition` | Exact value of one of the song's comma-separated values. Comparison ignores accents and case. |
| `origin` | Songs with this origin (one of the `#ULTRAGECKO-ORIGIN` values, see below). Comparison ignores accents and case. |
| `year`, `year_from`, `year_to` | Year filters (inclusive). |
| `keyword` | Songs with this `#TAGS` keyword (see `GET /api/v1/keywords`). Comparison ignores accents and case. |
| `duet` | `true` (two or more voices) or `false`. Served by the `(is_primary, is_duet, artist_key, title_key)` index, so it costs nothing extra in the default sort. |
| `has_video` | `true` or `false` (whether the video file exists) |
| `playable` | `true` or `false` |

A song is **playable** when the parser reported no error, its audio file
exists, and the audio is not in a format the game cannot decode. The scan
sniffs every resolved audio file's codec from its first bytes (after an ID3v2
tag; re-probed only when size or mtime change): `mp3`, `mp2`, `mp1` (MPEG
audio, two consecutive frame headers required), `aac` (ADTS), `mp4`, `ogg`,
`flac`, `wav`, `webm`, else `unknown`. MPEG Layer I/II (`mp1`/`mp2`, often
found in old `.mp3` files) is `needs_conversion` and not playable.

Response, `Page<SongSummary>`:

```json
{
  "total": 1, "offset": 0, "limit": 50,
  "items": [{
    "id": "acc1c25f4e3ff06f6853544b",
    "title": "Paper Lanterns (Live) [DUET]", "display_title": "Paper Lanterns",
    "artist": "The Placeholder Band", "display_artist": "The Placeholder Band", "year": 2024,
    "languages": ["English", "German"], "genres": ["Pop", "Synthwave"], "editions": ["Test Edition"],
    "origins": [], "keywords": ["Christmas"],
    "duet": true, "playable": true, "has_video": false, "has_cover": false,
    "cover_version": null,
    "tags": [{"kind": "duet", "text": "Duet"}, {"kind": "version", "text": "Live"}],
    "preview_start_ms": 12250.0, "notes_end_ms": 4000.0,
    "problems": {"errors": 0, "warnings": 0, "missing_media": 5},
    "library_id": 1, "path": "A/clean_modern.txt", "added_at": 1797593328,
    "audio_codec": "mp3", "needs_conversion": false,
    "loudness_lufs": -11.4, "peak_db": 0.8
  }]
}
```

`loudness_lufs` is the audio file's integrated loudness in LUFS and `peak_db`
its true peak in dBTP (above 0 for clipped masters), both measured by the
server after a scan (see "Loudness" above); both are `null` until the file
was measured, and stay `null` when it cannot be decoded or is silent.

`origins` lists whose library a song came from when libraries were merged
with `ultragecko library apply` (see below): the comma-separated values of
the application-specific header `#ULTRAGECKO-ORIGIN`, e.g. `["Juno", "Felix"]`
for a song that was in both libraries. Empty when the header is absent.

`cover_version` changes whenever the cover file changes: 8 hex characters
hashed from its size and mtime, which the scan records for every resolved cover
(one `stat` per cover per scan, so a cover replaced next to an unchanged `.txt`
is noticed too). `null` without a cover, or before a scan has looked at it.
Clients append it to thumbnail URLs (`?w=…&v=<cover_version>`, see below); the
server ignores `v`.

`keywords` are the chart's `#TAGS` values (format specification v1.1,
section A.11: "any reasonable keyword", comma-separated, compared without
case), e.g. `Christmas`. They are searchable, a filter (`keyword`) and shown
in the game's details panel, but are not song tags.

#### Song tags

Titles show only the song's name; everything that describes a chart's version
is a **tag**, shown the same way everywhere (game and phone). Computed by
generic rules (`crates/server/src/library/tags.rs`), at scan time where they
depend on the chart alone (stored in the index) and per request where they
depend on other charts. Files are never changed.

- `display_title`: `#TITLE` without trailing markers in `()` or `[]`: duet
  markers (`[DUET]`, `(Duett)`), version markers (below), junk (`[VIDEO]`,
  `(Karaoke)`, `[HD]`) and featured artists (`(feat. X)`, `[ft. X]`, and an
  unbracketed ` feat. X` tail). Any other bracket text stays (`(Part II)`,
  `(500 Miles)`); a title that is nothing but markers stays as written. The
  original `title` stays searchable.
- `display_artist`: `#ARTIST`, plus ` feat. X` when the title named featured
  artists (as written when the artist names them already).
- `tags`, in this order, each `{kind, text}`:
  1. `duet` — `Duet` on every chart with two or more voices (not from the
     title: a `[DUET]` marker on a solo chart is hidden and adds nothing).
  2. `version` — `#RENDITION` if the chart has one (format specification
     v1.1, section A.16: "allows a song to be precisely associated with a
     specific recording", with examples such as `live`, `live (Malmö 2024)`,
     `radio edit`, `extended version`), in sentence case; else the title's
     version markers: `Live`, `Unplugged`, `Acoustic`, `Radio edit`,
     `Extended`, `Demo`, `Instrumental`, `A cappella`, `Remix`, `Remaster(ed)`
     (also `Remastered 2011`), `Live at/in/from …`, and `… remix|mix|version|
     edit|remaster|unplugged|demo` of at most five words (`Club Mix`,
     `Acoustic Version`), in sentence case (`(LIVE)` → `Live`).
  3. `from` — `Known from <name>` from the application-specific header
     `#ULTRAGECKO-FROM:<name>` (the film, musical, show or event a song is
     known from), unless `#ARTIST` is that name. "Known from" rather than
     "From", which used to name whose library a song came from.
  4. `language` — the `#LANGUAGE` names (`Deutsch` → `German`), only when a
     same-song chart (below) with the same duet flag, versions and "known
     from" has another known language. `Other`, `Unknown` and empty values
     count as unknown.
  5. `length` — the sung length (`m:ss`, the end of the last note), only when
     such a same-song chart is not told apart by language or by its featured
     artists (those show on the artist line).

`#EDITION` is never a tag: in real libraries it names game discs and song
packs. It stays in the details (`Edition: …`) and searchable.

**Same song**: charts whose artist and display title match after folding case
and accents, ignoring punctuation and apostrophes (`&` = `and`), a leading
"The" and featured artists. The key is stored per chart (`songs.group_key`,
indexed with `is_primary`); the language and length tags cost one indexed
lookup per listed song.

Not done (where it would go): a language tag on songs without a same-song
chart in another language (a rule in `tags::song_tags`).

If `#TITLE` is missing, `title` is the file name without extension. If
`#ARTIST` is missing, `artist` is `""`. In both cases the diagnostics report
the missing header.

### `GET /api/v1/songs/{id}`

Returns every `SongSummary` field, plus the fields below. The server
re-reads and re-parses the `.txt` file for this request, which takes well
under 1 ms. If the file no longer matches the id, the response is `409 stale`.

| Field | Content |
| --- | --- |
| `format_version` | `#VERSION` as written, or `null` for unversioned files. |
| `encoding` | `utf8`, `utf8_bom`, `utf16_le`, `utf16_be`, `windows1252` or `windows1250`. |
| `parse_ok` | `true` if there is no error diagnostic. Unlike `playable`, this ignores media. |
| `headers` | Every header value in the units written in the file. Multi-value headers are lists, `voice_names` is keyed by voice number, and `extra` holds unknown, duplicate or unparsable headers as `[KEY, value]` pairs. |
| `diagnostics` | `[{line, severity, kind, message}]` in file order. `severity` is `info`, `warning` or `error`. `kind` is core's `DiagnosticKind` in `snake_case`, such as `missing_end_marker`, `notes_out_of_order` or `unparsable_line`. |
| `media` | Keyed by `audio`, `video`, `cover`, `background`, `vocals`, `instrumental`; only declared kinds are present. Each entry is `{declared, available, url, missing_reason, codec}`, where `missing_reason` is `not_found` or `outside_folder` and `codec` (audio only, else `null`) is the sniffed format as in `audio_codec`. |
| `txt_url` | URL of the raw `.txt` file. |
| `duplicates` | `[{library_id, path}]`: other files with the same content. |
| `modified_at` | Modification time of the `.txt` file. |
| `chart` | The parsed song, ready to play (see below). |

`chart` contains (example: `testdata/songs/clean_modern.txt`):

```json
{
  "time_units": "legacy",
  "bpm": 300.0, "ms_per_beat": 50.0, "gap_ms": 2000.0,
  "start_ms": 1500.0, "end_ms": 30000.0, "video_gap_ms": 500.0,
  "preview_start_ms": 12250.0,
  "medley": {"start_ms": 2800.0, "end_ms": 4000.0},
  "notes_range": {"start_ms": 2000.0, "end_ms": 4000.0},
  "voices": [{
    "number": 1, "name": null,
    "lines": [{
      "start_beat": 0, "end_beat": 14, "start_ms": 2000.0, "end_ms": 2700.0,
      "break_beat": 14, "break_ms": 2700.0, "text": "Paper lanterns",
      "notes": [{"kind": "normal", "start_beat": 0, "duration": 4, "pitch": 0, "midi": 60,
                 "text": "Pa", "start_ms": 2000.0, "end_ms": 2200.0}]
    }]
  }]
}
```

- All `*_ms` values come from core's timing helpers, so the UI does not
  need to know the unit rules. Legacy and 1.x files count `#BPM` in
  quarter beats and give `#START`, `#PREVIEWSTART` and `#VIDEOGAP` in
  seconds; the 2.x draft uses milliseconds.
- `video_gap_ms` follows USDX: the video frame shown at audio time `t` is
  the one at video time `t + video_gap_ms`, so a positive gap skips into the
  video (its first `video_gap_ms` are never shown) and a negative gap holds
  the first frame until the audio reaches `-video_gap_ms`.
- `preview_start_ms` falls back to the medley start.
- Without a valid `#BPM`, every millisecond value is `null`, and such a
  song is not playable.
- Note `kind` is one of `normal`, `golden`, `freestyle`, `rap` or
  `rap_golden`. `pitch` is UltraStar pitch (0 = C4), and `midi` is
  `pitch + 60`.
- Lines without notes are omitted. Voices are sorted by number: solo songs
  have one voice, and duets have voices 1 and 2 with names from `#P1` and
  `#P2`.

### `GET /api/v1/songs/{id}/{file}`

`file` is `audio`, `video`, `cover`, `background`, `vocals`, `instrumental`
or `txt`.

- **Only index-resolved files are served.** The server looks the path up in
  the index by id and kind, and the client never supplies a path. Indexed
  paths are re-checked to contain only plain components before joining them
  to the root.
- **Content type** comes from the extension and the kind: `.ogg` is
  `audio/ogg` for audio and `video/ogg` for video, `.mp4` is `audio/mp4` or
  `video/mp4`. `.txt` is served as
  `text/plain; charset=<utf-8|windows-1252|windows-1250|utf-16>`, using the
  detected encoding, with the raw bytes unchanged.
- **Ranges:** single-range requests are supported: `bytes=a-b`, `bytes=a-`
  and `bytes=-n` return `206` with `Content-Range`; unsatisfiable ranges
  return `416`. Multi-range requests get the whole file with `200`.
  `If-Range` is honoured.
- **Cover thumbnails:** `GET …/cover?w=<px>` (the width the cover is drawn at, in
  device pixels) returns a scaled copy instead of the original: the short side is
  `w` rounded up to 128, 256, 384, 512, 768 or 1024 px, JPEG (quality 88) for opaque
  images and PNG for images with transparency, with the EXIF orientation applied and
  the ICC profile kept. Thumbnails are made on the first request and cached in
  `<data-dir>/cache/covers/` (keyed by the source's path, size and mtime; never
  written into the library). After each scan a background pass makes the tile
  size of every cover that has none yet: one cover at a time on one thread at
  low priority (like the loudness pass: nice 10 on Linux, lowest thread
  priority on Windows), idling as long as each cover took, and waiting while a
  song is being sung; progress is in the scan status (`thumbnails`, below). `w` above 1024, covers already that small and images
  that cannot be decoded (only PNG and JPEG are) get the original file. The game and
  the phone page request covers this way (`docs/performance.md`: the originals
  averaged ~800 KiB and up to 6 MB for tiles 240 px wide). Thumbnail responses carry
  `Cache-Control: private, max-age=86400`, so clients add the song's `cover_version`
  (`&v=`): a replaced cover gets a new URL instead of showing the old one for a day.
- **Caching:** responses carry a strong `ETag` (from file size and mtime),
  `Last-Modified` and `Cache-Control: no-cache`. `If-None-Match` and
  `If-Modified-Since` return `304`.
- `HEAD` works on the same URLs.
- A file that is not declared or not found returns `404 not_found`.

### `GET /api/v1/stats`

Counts below count distinct songs (primaries) unless they say otherwise.

| Field | Content |
| --- | --- |
| `songs` | Distinct songs. |
| `files` | Indexed song files, duplicates included. |
| `duplicate_files` | Files that duplicate another file's content. |
| `playable`, `duets`, `with_video`, `with_errors`, `with_warnings` | Song counts. |
| `needs_conversion` | Songs whose audio is MPEG Layer I/II. |
| `missing_media` | Songs missing a declared file, per media kind. |
| `encodings` | Files per detected encoding. |
| `languages`, `genres`, `editions`, `origins` | The top 20 values as `[{value, count}]`. |
| `diagnostics` | `[{value: "severity/kind", count}]` (songs affected), most severe first. |
| `libraries` | `[{id, name, files, available}]`. |
| `scan` | The scan status, as returned by `GET /api/v1/scan`. |

### `GET /api/v1/origins`

Every origin (`#ULTRAGECKO-ORIGIN` value, see `GET /api/v1/songs`) with its
number of distinct songs, sorted by name (accent- and case-folded). Unlike
`stats.origins` it is not cut at 20 and runs one small query, so the game UI
uses it for its origin filter. `items` is empty when no song carries the
header.

```json
{"items": [{"value": "Juno", "count": 600}, {"value": "Rosa", "count": 400}]}
```

### `GET /api/v1/keywords`

Every `#TAGS` keyword with its number of distinct songs, sorted by name
(accent- and case-folded; `christmas` and `Christmas` are one keyword, shown
as one of its spellings). The game's tag filter cycles through them; `items`
is empty when no song has the header (the game then hides the filter).

```json
{"items": [{"value": "Christmas", "count": 15}]}
```

### `GET /api/v1/scan` and `POST /api/v1/scan`

`GET` returns `ScanStatus`:

```json
{"running": true, "phase": "parsing", "started_at": 1797593328,
 "files_found": 5000, "to_parse": 5000, "parsed": 1234,
 "last": null, "last_error": null,
 "loudness": {"running": false, "total": 0, "done": 0},
 "thumbnails": {"running": false, "total": 0, "done": 0}}
```

- `phase` is `idle`, `walking`, `parsing`, `writing` or `finishing`.
- `last` is the `ScanReport` of the last finished scan.
- `loudness` is the loudness measurement that follows a scan: `running`,
  `total` (audio files this pass measures; one per file, so songs sharing an
  audio file count once) and `done` (measured or found unmeasurable). The
  game shows "Measuring loudness: 312 of 1,339" in Settings while it runs.
- `thumbnails` is the cover thumbnail pass that follows a scan (it makes the
  song-select tile size of every listed song's cover that has none yet):
  `running`, `total` (covers it looks at) and `done`. Like the loudness pass
  it runs at low priority and waits while a song is being sung.

`ScanReport` has these fields:

- timing: `started_at`, `finished_at`, `duration_ms`, `walk_ms`, `parse_ms`,
  `write_ms` (writing parsed songs to the index), `probe_ms` (sniffing audio formats)
- file counts: `txt_files`, `parsed`, `unchanged`, `removed`, `not_songs`,
  `unreadable`
- `unavailable_libraries`: library names

`POST` starts a background rescan and returns `202` with
`{"started": bool, "status": ScanStatus}`. `started` is `false` when a scan
was already running.

The server scans once at startup. It does not watch the file system; to pick
up changes, call `POST /scan`.

### `GET /api/v1/problems`

Song files that need attention, for a library-doctor screen. These include
duplicate files that listings hide.

| Parameter | Meaning |
| --- | --- |
| `filter` | `all` (default: errors, warnings, missing media, duplicates or audio that needs conversion), `errors`, `warnings`, `missing_media`, `duplicates`, `unplayable`, `needs_conversion`, `same_song` (every file of a song there is more than once, identical or not; a duet, another version such as live or radio edit, or another language is another song). `warnings` leaves out files with nothing but old notations (`deprecated`) and includes songs whose notes go on more than 2 s after the audio has ended |
| `playable` | `true` or `false`: only songs that can or cannot be played |
| `kind` | Only files with a diagnostic of this kind (e.g. `missing_end_marker`) |
| `missing` | Only files missing this media kind, or `any` |
| `limit`, `offset` | Paging, as in `/songs` |

Response: the `Page` fields (`total`, `offset`, `limit`, `items`) plus
`unreadable`.

- Items are sorted with unplayable files first, then by number of errors,
  then by path; with `same_song` by song, the listed file first; with `warnings` songs cut short first.
- Each item is `{id, title, artist, library_id, path, playable, needs_conversion, problems,
  diagnostics, missing_media, duplicate, cut_short_ms}`. `cut_short_ms` is how long the notes
  go on after the audio has ended, `null` when they do not (or the length is not known: the
  loudness pass measures it). Its `diagnostics` hold warnings
  and errors only; `missing_media` entries are `{kind, declared, reason}`.
- `unreadable` lists files the last scan could not read or index, such as
  permission errors or non-UTF-8 file names. It is only filled on the first
  page (`offset=0`).

### `GET` and `PUT /api/v1/library`, `POST /api/v1/library/retry`

The song folder this device uses (source:
`crates/server/src/library_host.rs`). Local paths, so only on the loopback
listener; the HTTPS listener never serves it. `GET` returns:

| Field | Meaning |
| --- | --- |
| `status` | `ready`, `not_configured` (no folder chosen) or `unavailable` (the folder cannot be opened). |
| `source` | `command_line` (`--library`, this run only), `saved` or `index` (`--index` alone); `null` without a folder. |
| `path` | The folder (the first one if several `--library` were given), absolute; `null` without one. |
| `roots` | All folders, absolute. |
| `problem` | `{code, message}` when `unavailable`: `not_found`, `not_a_folder`, `too_broad` (a whole drive) or `unreadable`, with one plain sentence naming the folder. |
| `songs` | Distinct songs in the index (`null` without a library). |
| `scan` | The scan status as in `GET /api/v1/scan` (`null` without a library). |
| `can_change` | `PUT` is possible. |

`PUT` with `{"path": "<absolute folder>"}` switches the library while the
server runs: the folder is checked (`422` with code `not_found`,
`not_a_folder`, `too_broad` or `unreadable` and the reason otherwise; `400`
for a relative or empty path), its own index is opened (created on first
use; `422` `index` if that fails) and swapped in for every route that reads
the library: this API and its media files, the host queue API and the
phones' `/guest/v1`. Only then is the folder saved to `library.json`. The
previous library's scan (and thumbnail pass) is cancelled and awaited. A scan
of the new folder starts at once; when it ends, if the folder is still the
active one, queue entries (and the song playing now) whose song id is not in
the new library are dropped. Switching back to an earlier folder reuses its
index (and its open instance, if one is still in use). Returns the new
state.

`GET /api/v1/library/file?library_id=1&path=<path as in /problems>` returns
`{"path": "<absolute>"}` for a file the index knows (`404` otherwise), so the
game can show it in the file manager. Local only, like the rest of this section.

`POST /api/v1/library/retry` tries the configured folder again (after an
external drive was connected) and returns the state; it does not change the
saved folder.

### `GET` and `PUT /api/v1/settings`

The game UI's settings, stored as one JSON object in
`<data-dir>/settings.json` (source: `crates/server/src/settings.rs`). The
server does not interpret the object; the UI owns the schema and fills in
defaults (`web/app/src/settings.ts`). `GET` returns `{}` until something was
saved, and also when the file is not a JSON object. `PUT` replaces the whole
object; the body must be a JSON object of at most 64 KiB (else `400
bad_request`) and is written atomically. This endpoint works without a
library too. It is stored on the server rather than in the browser because
the desktop shell runs the server on a free port, and browser storage is per
origin (port included).

### `GET` and `POST /api/v1/highscores`

Highscores, in `<data-dir>/highscores.sqlite` (separate from the library
index, which is a cache and may be rebuilt). Source:
`crates/server/src/highscores.rs`. Works without a library.

`GET /api/v1/highscores?song_id=…&artist=…&title=…&limit=10` returns
`{"items": [Highscore]}`, best first (ties: earlier first). Entries match the
song id **or** the folded (case/accent-insensitive) artist + title, so scores
survive edits of the `.txt` (which change the content-derived id); each
entry's `same_chart` says whether it was sung on this exact id. `limit`
1–100.

```json
{"id": 3, "song_id": "acc1c25f4e3ff06f6853544b", "artist": "The Placeholder Band",
 "title": "Paper Lanterns", "player": "Anna", "score": 8740, "notes": 7120,
 "golden": 840, "line_bonus": 780, "difficulty": "medium", "cents": null, "voice": null,
 "played_at": 1797593328, "same_chart": true}
```

`POST /api/v1/highscores` with
`{"song_id", "artist", "title", "entries": [{"player", "score", "notes",
"golden", "line_bonus", "difficulty", "cents", "voice"}]}` (1–9 entries, scores
0–10000, difficulty `easy`/`medium`/`hard`, cents: the limit 25–250 that counted instead with
"Precise difficulty", or null, voice: 1-based duet voice or null) stores one
round and answers `201` with `{"items": [{"id", "rank"}]}` in entry order,
`rank` being the entry's place among the song's scores (1 = best; ties
share a rank). Invalid
bodies are `400 bad_request`.

## Merging libraries (`ultragecko library`)

```sh
# Analyse; writes PLAN_DIR/plan.json, report.md, charts/ and a hash/probe cache.
ultragecko library plan --source ~/Songs=Juno --source ~/Songs/.songs_rosa=Rosa \
    --source /mnt/usb/Ultrastar=Felix --into ~/Karaoke --out PLAN_DIR \
    [--policy quality|source-order|newest|keep-all] [--no-combine] \
    [--rule NAME=on|off ...] [--rule eol=lf|crlf|keep]
# Execute exactly that plan into the empty (or absent) destination.
ultragecko library apply PLAN_DIR [--duplicates] [--keep-originals] [--jobs 2] [--quick-verify]
```

- Sources are only read. A hidden directory can be a source; a source root
  inside another source is excluded from the outer one. Earlier `--source`
  arguments win ties.
- `plan` groups copies of a song by chart id, by normalised artist + title
  (case, accents, punctuation, `feat.`/`ft.`/`&`, neutral suffixes such as
  `[VIDEO]` ignored; duet, live, acoustic, remix and language versions are
  different songs) and by identical audio/video files. Copies of one song
  are `identical`, `same chart, different media` or `different chart of the
  same recording` (audio lengths within 2 s); different lengths or variants
  are kept side by side. The policy picks the winner; with combining on, the
  winner may take another copy's cover/background, or its video (with its
  `#VIDEOGAP`) when the audio files are identical or their lengths agree
  within 0.1 s. Every loser is listed with the reason.
- Every song gets `#ULTRAGECKO-ORIGIN:<origins>`. The format specification
  reserves names with a hyphen for application-specific headers and requires
  readers to ignore unknown headers; UltraStar Deluxe loads such files and
  ignores the header, and this parser keeps it.
- Fix rules (each switchable, each reported per song as before/after):
  `utf8`, `eol`, `mojibake`, `language`, `metadata_case`, `explicit_duet`,
  `invalid_version`, `media_case`, `drop_missing_media`,
  `parser_corrections`, `naming`, `junk`, `highscores`, `origin_header`,
  `drop_unreferenced` (off by default), `convert_media`.
- `convert_media` is the only lossy step: video that Chromium cannot play
  becomes H.264 (libx264 `-preset slow -crf 18`, yuv420p) + AAC 192k in MP4
  (H.264 in another container is only remuxed); MPEG Layer I/II and other
  undecodable audio becomes MP3 LAME V0. Everything else is copied bit for
  bit.
- `apply` copies by reading and writing (no links), checks each file's hash
  against the plan, writes under a temporary name and renames, journals
  progress (resumable, idempotent), then verifies every file and chart and
  writes `PLAN_DIR/apply/apply-log.md`.

## Using the API from another instance

The API is designed to be consumed remotely:

- Ids are content-derived and stable across machines.
- No response of the library API contains an absolute path (only the local
  `/api/v1/library` does).
- Media URLs are relative to the server (`/api/v1/songs/{id}/audio`).
- Media supports ranges and caching.

There is no authentication yet, and the listener binds to `127.0.0.1` only,
so exposing a library to other machines needs a reverse proxy for now.
