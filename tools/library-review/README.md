# library-review

A local page for deciding a batch of proposed library changes, plus a script that applies the
decisions. Stdlib Python only. No data lives here: the proposals come from a library-specific
generator that writes `proposals.json` outside the repository. The format is described in
`review.py`.

```
python3 tools/library-review/server.py --library SONGS --proposals DIR --decisions DIR/decisions.json \
    --staging STAGED_SONGS --port 8768
```

Only requests from the page itself are accepted: open it as `http://127.0.0.1:PORT/` or `http://localhost:PORT/` (another host name, e.g. a LAN address or an SSH tunnel on a different local port, gets 403), and requests from other web pages (a different Origin, a `Sec-Fetch-Site` other than `same-origin`/`none` except a plain link click, or a POST that is not `application/json`) are refused; see `tools/localguard.py`. Typed values (T) must be a single line without control characters; apply.py also refuses a header value or chart line with a line break, so a hand-edited decisions file cannot add lines to a chart.

Open http://127.0.0.1:8768/. The page lists sections in order, each with its open questions:
- big option buttons (keys 1–9)
- "decide later" (L)
- a note per item (N)
- your own value where it makes sense (T)
- J/K or the arrow keys to move between items; U to undo

Staged songs play side by side with the original entry. The player shows the lyric line, the
video follows the audio using #VIDEOGAP, and a click or melody overlay is optional.

"Pre-accepted changes" lists every change that happens unless you reject it, one by one or a
whole category at a time. "Summary" shows what applying would do. Every click is saved at once
(atomic write). The page never changes the library.

```
python3 tools/library-review/apply.py --library SONGS --proposals DIR --decisions DIR/decisions.json \
    --staging STAGED_SONGS --safety EXTRAS/duplicates --backups EXTRAS/backups/<review id>      # dry run
... --apply                                                                                  # for real
```

apply.py works in this order:
1. Prepares the staged songs.
2. Moves dropped and replaced entries to `--safety`, each with a `.why.txt`.
3. Installs the staged songs.
4. Edits the charts. Each chart is backed up first; the edits keep UTF-8, line endings, BOM and
   header order, and change only the touched lines.
5. Renames folders, only if chosen.

Before changing anything, it tries every step in memory and refuses on any conflict. Every path
taken from proposals.json or the decisions must, resolved (`..`, symlinks), stay inside the
library, the staging folder or the backups; staged songs and their files must be plain names.
Otherwise the run refuses and changes nothing. A stopped run can simply be started again.
