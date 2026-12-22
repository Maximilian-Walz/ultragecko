# library-compare

A listening/reading aid for the duplicate decisions of a library merge. It works on the
output of any `ultragecko library plan` / `ultragecko library apply` run (see
`docs/library-api.md`, "Merging libraries"); nothing in it is specific to one library.

Python 3 standard library only; `ffprobe` (and `ffmpeg` for `apply_choices.py` conversions)
must be on `PATH`.

## What it expects

| Option | Default | What it is |
| --- | --- | --- |
| `--plan-dir DIR` | `.data/library-plan` | The `PLAN_DIR` given to `library plan --out`; holds `plan.json`. The tools also keep their own state here (`compare-choices.json`, `compare-apply/`). |
| `--library DIR` | `library` | The merged library, `library plan --into`. |
| `--extras DIR` | `library-extras` | A folder holding `duplicates/` and `originals/`: what `library apply` wrote with `--duplicates --duplicates-dir DIR/duplicates --keep-originals --originals-dir DIR/originals`. |

Relative defaults are resolved against the repository root. The copies that lost need to be on
disk, so run `library apply` with `--duplicates`, for example:

```sh
ultragecko library apply PLAN_DIR --duplicates --duplicates-dir ~/Karaoke-extras/duplicates \
    --keep-originals --originals-dir ~/Karaoke-extras/originals
```

## Compare

```sh
python3 tools/library-compare/compare_server.py --plan-dir PLAN_DIR \
    --library ~/Karaoke --extras ~/Karaoke-extras [--focus-origin NAME] [--port 8770]
# then open http://127.0.0.1:8770/
```

The page lists every duplicate group in which the planner had to choose between
*different* copies (not only identical ones). For each group it shows every copy side by
side: chart facts (BPM, GAP, notes, golden notes, duet markers, last note against audio
length), media with ffprobe facts and browser playability, a chart diff against the winner,
and players for audio, video and cover. You record one choice per group: keep the current
winner, use another copy instead, or keep both as separate songs.

`--focus-origin NAME` narrows the list to the groups where a copy from origin `NAME` (the
name after `=` in `library plan --source DIR=NAME`) lost to a copy from another origin, for
when one person wants to check whether their copies were replaced well. The page can still
switch to all groups (`H`). Without the option all groups with a quality decision are
listed.

The server binds 127.0.0.1 only, serves media read-only from the library and extras folders,
and writes nothing but `PLAN_DIR/compare-choices.json`. Only requests from the page itself are accepted: open it as `http://127.0.0.1:PORT/` or `http://localhost:PORT/` (another host name, e.g. a LAN address or an SSH tunnel on a different local port, gets 403), and requests from other web pages (a different Origin, a `Sec-Fetch-Site` other than `same-origin`/`none` except a plain link click, or a POST that is not `application/json`) are refused; see `tools/localguard.py`.

## Apply the choices

```sh
python3 tools/library-compare/apply_choices.py --plan-dir PLAN_DIR \
    --library ~/Karaoke --extras ~/Karaoke-extras --dry-run   # print what would happen
python3 tools/library-compare/apply_choices.py --plan-dir PLAN_DIR \
    --library ~/Karaoke --extras ~/Karaoke-extras             # do it
```

Files are moved, never deleted; rewritten charts are backed up under
`PLAN_DIR/compare-apply/backup/`. Every choice is checked before anything is done, and if
any is blocked the run changes nothing. Applied groups are recorded and skipped on later
runs. See the docstring of `apply_choices.py` for exactly what each choice does.

## Songs that are in the library more than once (`--in-library`)

A second mode needs no merge plan: it scans a library folder and lists every song that is in
it more than once, for example `Neon Rabbits - Paper Moon` and `Neon Rabbits - Paper Moon [Sam]`,
or a solo and a duet chart side by side in one folder.

```sh
python3 tools/library-compare/compare_server.py --in-library --library ~/Karaoke/songs \
    [--choices FILE] [--port 8770]
# then open http://127.0.0.1:8770/
```

**Which songs.** Charts (`.txt` with `#TITLE` and `#MP3`/`#AUDIO`/`#BPM`, any folder depth)
whose normalised artist and title are the same: the rules of the merge planner
(`consolidate/identity.rs`, ported in `versions.py`) — case, accents, punctuation, featured
artists and neutral suffixes such as `[VIDEO]` or `(Radio Edit)` are ignored, one primary
artist in common is enough. Unlike the planner, a duet chart is grouped with the solo chart of
the same song; other markers (live, acoustic, remix, a language version, extended ...) still
keep songs apart. Groups of three or more are shown with one column each.

**The page**, per group: each entry side by side with folder and chart file, origin
(`#ULTRAGECKO-ORIGIN`) and chart author/edition if the chart has them, cover, audio length,
codec and bitrate, video resolution, note count, golden notes, BPM/GAP, duet or not, whether the
notes fit into the audio, and a summary of how each chart differs from entry A (identical,
same notes only shifted, same syllables with other timing, same lyrics with another chart,
lyrics partly or mostly different; header and lyrics diffs on demand). Each entry has its
audio player, its video (muted, following that entry's audio with `#VIDEOGAP`), and a lyric
line that follows the audio at the chart's timing. "Chart sound" plays a click or the note
pitches over the audio, to judge the sync by ear. A suggestion (video, bitrate, completeness,
or "keep both" for solo/duet pairs, very different lengths or mostly different lyrics) is shown
as a hint only.

Choices: keep A / keep B / keep C (`Q`/`W`/`E`), keep both or all (`B`), skip (`P`),
clear (`C`); for three or more entries also "move only this one away", and a row of tick boxes
"Keep exactly these" to keep any subset, e.g. B and C (`V` saves it; saved as choice `drop`
with the kept entries in `keep`, which apply handles like keep one). An optional note
goes with the choice. Every choice is saved at once to the choices file, by default
`LIBRARY/../reviews/version-choices.json` (for `~/Karaoke/songs` that is
`~/Karaoke/reviews/version-choices.json`). The server reads the library only and writes
nothing but that file; it refuses a choices file inside the library.

**Given groups (`--groups-from JSON`).** Instead of scanning, the server can list exactly the
groups in a JSON file, for a later round over a few songs the scan does not group (other
spellings) or that were not compared yet: a list, or `{"groups": [...]}`, of
`{"members": ["<folder>/<chart>.txt", ...], "name": "optional"}`, paths relative to `--library`.
Every chart must exist, or the server refuses to start. Use a separate `--choices` file per
round and give the same file to `apply_choices.py --in-library --choices`.

**Lists.** Above the list: All / Solo + duet / Other (`F` cycles; remembered in the browser).
"Solo + duet" are the groups whose entries differ in being a duet chart (decided when the server
starts); "Other" are the rest. Each button shows how many groups it lists (with "only
undecided" ticked: how many are undecided or skipped), and the progress line counts the groups
of the chosen list. With "Solo + duet" chosen, "Keep both for all undecided solo + duet groups"
asks for confirmation with the number, then saves "keep both/all" for every solo + duet group
that has no choice yet (skipped ones are left alone), each exactly as if chosen on its page, so
any of them can still be changed one by one. The page keeps the current group in the address
(`#<group id>`) and in the browser: reloading the browser tab, or "Reload" (`R`), which fetches
the list and the current group again, stays on the same group.

**Apply** (a dry run unless `--apply` is given):

```sh
python3 tools/library-compare/apply_choices.py --in-library \
    --library ~/Karaoke/songs --extras ~/Karaoke-extras            # print what would move
python3 tools/library-compare/apply_choices.py --in-library \
    --library ~/Karaoke/songs --extras ~/Karaoke-extras --apply    # move
```

Every entry not kept moves to `EXTRAS/duplicates/<song>/<its folder name>/`, with a note
`<its folder name>.why.txt` next to it (what was kept, the choice, your note, the date). A
folder that holds another chart that stays (a solo next to a duet) keeps that chart and the
media it uses; only the dropped chart and the files nobody else refers to move. "Keep both"
changes nothing; the run lists the kept-together entries with a suggested `#RENDITION` tag
(`#VERSION` is the file-format version, not a song version), but does not write it. Nothing is deleted. If a target exists, a kept chart is missing or a move
would cross file systems, the whole run refuses and changes nothing. Applied groups are
recorded in `version-choices.applied.json` next to the choices file; an interrupted run can
simply be started again.
