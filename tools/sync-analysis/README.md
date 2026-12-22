# sync-analysis (prototype, research spike)

Detects UltraStar charts (`songs/*/*.txt`) that are out of sync with their audio:
constant offset (wrong `#GAP`), drift (wrong `#BPM`), step changes (audio is a different
edit with a section cut or inserted) and no credible match. Proposes corrections, but
never writes under `songs/`. Findings: `docs/spike-sync-detection.md`.

## Setup

```sh
cd tools/sync-analysis
python3 -m venv .venv
.venv/bin/pip install --index-url https://download.pytorch.org/whl/cu126 torch torchaudio  # cu126 still has Pascal (sm_60)
.venv/bin/pip install numpy scipy demucs torchcrepe
```

## Run

```sh
.venv/bin/python run.py                 # whole library, resumable (skips songs with a result)
.venv/bin/python run.py --only "Artist - Title"   # one song folder (or Folder/Chart.txt)
.venv/bin/python run.py --priority first.txt      # folders listed in the file (one per line) first
.venv/bin/python run.py --reanalyse     # redo alignment from cached features (seconds per song)
python3 show.py "Artist - Title"   # verdict + local offset path in the terminal
python3 summary.py                      # flagged songs by class (markdown)
python3 review_server.py                # listening review UI on http://127.0.0.1:8765/
```

The review server (like the other review servers under `tools/`) answers only its own page: open it as `http://127.0.0.1:PORT/` or `http://localhost:PORT/` (another host name, e.g. a LAN address or an SSH tunnel on a different local port, gets 403), and requests from other web pages (a different Origin, a `Sec-Fetch-Site` other than `same-origin`/`none` except a plain link click, or a POST that is not `application/json`) are refused; see `tools/localguard.py`.

Merged library (`library/`, several charts per folder possible) into its own output folder;
the feature/stem cache in `.data/sync-analysis/stems/` is shared (keyed by audio SHA-1):

```sh
./run_library.sh                        # unattended, resumable; restarts run.py if it dies
                                        # log: .data/sync-analysis-library/run.log, progress.json
.venv/bin/python run.py --library ../../library --out ../../.data/sync-analysis-library [--retry-errors]
python3 summary.py --data ../../.data/sync-analysis-library [--compact]
python3 review_server.py --data ../../.data/sync-analysis-library --library ../../library --port 8766
```

Results are keyed by chart (`results/<Folder>/<Chart>.json`), failures by chart in `errors/`.
Duets are analysed with all players' notes merged.

Validation (synthetic ground truth, see the doc):

```sh
.venv/bin/python validate.py chart      # GAP shifts / BPM scaling of the chart (CPU)
.venv/bin/python validate.py wrong      # chart paired with another song's audio (CPU)
.venv/bin/python validate.py audio      # ffmpeg cut / duplicate / delay of the audio (GPU)
.venv/bin/python validate.py precision  # split-half consistency of the offset estimate
.venv/bin/python validate.py report
```

## Files

| File | What |
| --- | --- |
| `chart.py` | Minimal UltraStar reader (UTF-8/CP1252, decimal comma, `#RELATIVE`, P1/P2, line breaks) |
| `features.py` | Demucs htdemucs vocal separation + torchcrepe pitch/periodicity at 10 ms; cache by audio SHA-1 |
| `align.py` | Similarity score, global offset/tempo search, Viterbi local-offset path, step model, verdict |
| `run.py` | Batch runner, writes `<out>/results/...json`; `run_library.sh` supervises it for the merged library |
| `validate.py` | Synthetic perturbations and their summary |
| `review_server.py`, `review.html` | Listening review tool (stdlib server, single page) |
| `span_check.py` | Dependency-free chart-span vs audio-length check |

## Data (`.data/sync-analysis/`, gitignored)

- `stems/<sha1 of audio>/vocals.opus`, `instrumental.opus`: Opus 128 kb/s stereo, about 7 MB per song for both. Reusable for a vocal-volume slider.
- `stems/<sha1>/features.npz`: f0, periodicity and RMS at 10 ms. `meta.json` holds timings.
- `results/*.json`: per-song analysis and UI payload. `log.jsonl`: batch log.
- `validation/*.jsonl`, `validation/audio/*.flac`: synthetic test cases.
- `review.json`: the reviewer's answers.
