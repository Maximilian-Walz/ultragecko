"""Resumable batch runner: features (GPU, cached by audio hash) + alignment analysis.

  .venv/bin/python run.py                      # all songs/ charts; skips done
  .venv/bin/python run.py --only "Artist - Title" ...
  .venv/bin/python run.py --priority first.txt # folders listed there (one per line) go first
  .venv/bin/python run.py --reanalyse          # redo analysis from cached features (fast)

  # merged library into its own output folder; the stem/feature cache is shared
  .venv/bin/python run.py --library ../../library --out ../../.data/sync-analysis-library

Every .txt in a song folder is a separate chart, keyed by its path relative to the library
("Folder/Name [DUET].txt"). Results go to <out>/results/<Folder>/<Name [DUET]>.json; with the
default --out (.data/sync-analysis) a folder holding a single chart keeps the old flat name
<out>/results/<Folder>.json. Failures go to <out>/errors/<same>.json and are skipped on the next
run unless --retry-errors. Duets: the players' notes are merged into one time-ordered list (the
vocal stem holds every singer).

Robustness for unattended runs:
  - one failing chart/audio never stops the batch (error + traceback recorded per chart);
  - CUDA OOM retries with a smaller batch, then on CPU (features.compute);
  - <out>/attempts.json counts started-but-unfinished feature computations; an audio that killed
    the process --max-attempts times is recorded as an error and skipped;
  - progress + ETA printed per folder and written to <out>/progress.json;
  - CPU work (stem encoding, analysis, decoding the next song) overlaps the GPU work.
Never writes under the library.
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
import time
import traceback
import warnings
from collections import deque
from concurrent.futures import ThreadPoolExecutor

warnings.filterwarnings("ignore")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

import align  # noqa: E402
import chart as chartmod  # noqa: E402
import features  # noqa: E402

ROOT = features.ROOT
SONGS = os.path.join(ROOT, "songs")
DEFAULT_OUT = features.DATA


class Ctx:
    library = SONGS
    out = DEFAULT_OUT
    legacy_names = True
    keep_stems = True
    lock = threading.Lock()
    log = None

    @property
    def results(self):
        return os.path.join(self.out, "results")

    @property
    def errors(self):
        return os.path.join(self.out, "errors")


CTX = Ctx()


def ui_payload(c, au: align.AudioF, res: dict) -> dict:
    """Data the review page needs: notes (original + proposed times), pitch track at 20 ms."""
    notes = align.note_list(c)
    v = res["verdict"]
    prop = None
    p = v.get("proposal")
    if p:
        if "new_bpm" in p:
            prop = align.note_list(c, gap_ms=p["new_gap_ms"], bpm=p["new_bpm"])
        elif "retime_lines" in p:
            bs = c.beat_s
            prop = list(notes)
            sh = dict((i0, k) for i0, k in p["retime_lines"])
            k = 0
            for j, nt in enumerate(notes):
                k = sh.get(j, k)
                prop[j] = (nt[0] + k * bs, nt[1] + k * bs) + tuple(nt[2:])
        elif "beat_shifts" in p:
            bs = c.beat_s
            dgap = (p["new_gap_ms"] - c.gap_ms) / 1000
            bounds = [-1e9] + [f["from_chart_s"] for f in p["beat_shifts"]]
            lags = [dgap] + [dgap + f["shift_beats"] * bs for f in p["beat_shifts"]]
            shifted, deleted = align.piecewise(notes, bounds, lags)
            dels = set(id(d) for d in deleted)
            prop = [None if id(o) in dels else s for o, s in zip(notes, shifted)]
        else:
            prop = align.note_list(c, gap_ms=p["new_gap_ms"])
    f0 = au.f0[::2]
    vv = au.v[::2]
    semi = np.where(vv > 0.3, 12 * np.log2(np.maximum(f0, 1) / 261.6256), np.nan)
    return {
        "notes": [[round(n[0], 3), round(n[1], 3), n[2], n[3], n[6]] for n in notes],
        "proposed": [None if n is None else [round(n[0], 3), round(n[1], 3)] for n in prop] if prop else None,
        "line_starts": sorted(set(c.line_starts)),
        "pitch_hop_s": 0.02,
        "pitch": [None if np.isnan(x) else round(float(x), 2) for x in semi],
    }


# ---------------------------------------------------------------- keys and files

def folder_charts(folder: str) -> list[str]:
    """Chart keys ('Folder/Name.txt') of one song folder."""
    d = os.path.join(CTX.library, folder)
    try:
        return [os.path.join(folder, os.path.basename(p)) for p in chartmod.find_charts(d)]
    except OSError:
        return []


def rel_json(key: str, n_in_folder: int) -> str:
    folder, name = os.path.split(key)
    if CTX.legacy_names and n_in_folder == 1:
        return folder + ".json"
    return os.path.join(folder, os.path.splitext(name)[0] + ".json")


def _write_json(path: str, obj) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + ".tmp")
    with open(tmp, "w") as f:
        json.dump(obj, f, ensure_ascii=False, default=float)
    os.replace(tmp, path)


def log_event(obj: dict) -> None:
    with CTX.lock:
        CTX.log.write(json.dumps(obj, ensure_ascii=False) + "\n")
        CTX.log.flush()


def record_error(key: str, n_in_folder: int, stage: str, err: str, tb: str | None = None, **extra) -> None:
    rel = rel_json(key, n_in_folder)
    _write_json(os.path.join(CTX.errors, rel), {
        "key": key, "song": os.path.dirname(key), "chart": os.path.relpath(os.path.join(CTX.library, key), ROOT),
        "stage": stage, "error": err, "tb": tb, "time": time.strftime("%Y-%m-%dT%H:%M:%S"), **extra})
    log_event({"key": key, "ok": False, "stage": stage, "error": err})
    print(f"    ERROR {key}: [{stage}] {err}", flush=True)


# ---------------------------------------------------------------- attempts (crash guard)

class Attempts:
    def __init__(self, path):
        self.path = path
        self.d = json.load(open(path)) if os.path.exists(path) else {}
        self.lock = threading.Lock()

    def _save(self):
        _write_json(self.path, self.d)

    def start(self, sha, audio, keys):
        with self.lock:
            e = self.d.setdefault(sha, {"n": 0, "audio": audio, "keys": keys})
            e["n"] += 1
            e["keys"] = sorted(set(e["keys"]) | set(keys))
            self._save()

    def done(self, sha):
        with self.lock:
            if self.d.pop(sha, None) is not None:
                self._save()

    def undo(self, sha):
        """Interrupted on purpose: don't count this attempt."""
        with self.lock:
            e = self.d.get(sha)
            if e:
                e["n"] -= 1
                if e["n"] <= 0:
                    self.d.pop(sha)
                self._save()


# ---------------------------------------------------------------- stages

class Job:
    """One audio file with the charts that use it."""

    def __init__(self, folder, audio, n_in_folder):
        self.folder, self.audio, self.n_in_folder = folder, audio, n_in_folder
        self.charts = []        # (key, Chart)
        self.sha = None
        self.cached = None      # (feats, meta)
        self.wav = None
        self.tdec = 0.0


def prep(folder: str, keys: list[str], n_in_folder: int, reanalyse: bool) -> list[Job]:
    """CPU: parse charts, hash audio, load cached features or decode audio. Records chart errors."""
    jobs: dict[str, Job] = {}
    for key in keys:
        try:
            c = chartmod.parse(os.path.join(CTX.library, key))
            if c.duet:
                chartmod.merge_players(c)
            if not c.notes:
                raise RuntimeError("chart has no notes")
            if not c.bpm or c.bpm <= 0:
                raise RuntimeError(f"bad BPM {c.headers.get('BPM')!r}")
            ap = chartmod.audio_path(c)
            if not ap:
                raise RuntimeError(f"audio file not found: {c.headers.get('AUDIO') or c.headers.get('MP3')!r}")
            ap = os.path.abspath(ap)
            j = jobs.get(ap) or jobs.setdefault(ap, Job(folder, ap, n_in_folder))
            j.charts.append((key, c))
        except Exception as e:  # noqa: BLE001
            record_error(key, n_in_folder, "chart", repr(e), traceback.format_exc())
    out = []
    for ap, j in jobs.items():
        try:
            j.sha = features.sha1_file(ap)
            j.cached = features.load_cached(features.cache_dir_for(ap, j.sha))
            if not j.cached:
                if reanalyse:
                    raise RuntimeError("no cached features")
                t = time.time()
                j.wav = features.decode(ap)
                j.tdec = time.time() - t
                if j.wav.shape[1] < features.SR_MODEL:
                    raise RuntimeError(f"audio decodes to {j.wav.shape[1]} samples")
            out.append(j)
        except Exception as e:  # noqa: BLE001
            for key, _ in j.charts:
                record_error(key, n_in_folder, "audio", repr(e), traceback.format_exc())
    return out


def analyse_chart(key: str, c, n_in_folder: int, ap: str, sha: str, feats, meta, tfeat: float) -> dict:
    t1 = time.time()
    au = align.audio_features(feats)
    res = align.analyse(c, au)
    t2 = time.time()
    notes = list(c.warnings[:20])
    if c.duet:
        notes.append("duet: notes of all players merged into one time-ordered list; "
                     "retime_lines indices refer to the merged list")
    out = {
        "song": os.path.dirname(key), "key": key,
        "chart": os.path.relpath(os.path.join(CTX.library, key), ROOT), "audio": os.path.relpath(ap, ROOT),
        "stems": os.path.relpath(os.path.join(features.STEMS, sha), ROOT),
        "audio_duration_s": meta["duration_s"], "feature_meta": meta,
        "headers": {k: c.headers.get(k) for k in ("ARTIST", "TITLE", "BPM", "GAP", "START", "END")},
        "relative": c.relative, "duet": c.duet, "notes_info": notes,
        "timing": {"features_s": round(tfeat, 2), "analysis_s": round(t2 - t1, 2)},
        "analysis": res, "ui": ui_payload(c, au, res),
    }
    rel = rel_json(key, n_in_folder)
    _write_json(os.path.join(CTX.results, rel), out)
    try:   # a retried chart that now succeeds: drop its old error record
        os.remove(os.path.join(CTX.errors, rel))
    except FileNotFoundError:
        pass
    return out


def post(j: Job, feats, meta, tfeat: float, attempts: Attempts | None, t0: float) -> None:
    """CPU: save stems/features (if computed), analyse every chart of this audio, write results."""
    if meta is None:
        try:
            meta = features.save(features.cache_dir_for(j.audio, j.sha), j.audio, j.wav_len, feats,
                                 j.vocals, j.inst, j.timing, CTX.keep_stems)
        except Exception as e:  # noqa: BLE001
            for key, _ in j.charts:
                record_error(key, j.n_in_folder, "save", repr(e), traceback.format_exc())
            return
        finally:
            j.vocals = j.inst = None
        if attempts:
            attempts.done(j.sha)
    for key, c in j.charts:
        try:
            r = analyse_chart(key, c, j.n_in_folder, j.audio, j.sha, feats, meta, tfeat)
            v = r["analysis"]["verdict"]
            log_event({"key": key, "song": j.folder, "ok": True, "wall_s": round(time.time() - t0, 1),
                       "timing": r["timing"], "fm": meta.get("timing"), "cls": v["cls"]})
            print(f"    {key}: {v['cls']} ({v.get('confidence')}) {v.get('reason')}", flush=True)
        except Exception as e:  # noqa: BLE001
            record_error(key, j.n_in_folder, "analysis", repr(e), traceback.format_exc())


# ---------------------------------------------------------------- main

def fmt_h(s: float) -> str:
    s = int(s)
    return f"{s // 3600}h{(s % 3600) // 60:02d}m"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--library", default=SONGS, help="song folders (read-only); default songs/")
    ap.add_argument("--out", default=DEFAULT_OUT, help="results/log folder; default .data/sync-analysis")
    ap.add_argument("--stems", default=features.STEMS, help="shared feature/stem cache (keyed by audio SHA-1)")
    ap.add_argument("--priority", metavar="FILE",
                    help="text file with folder names, one per line; those folders are processed first")
    ap.add_argument("--only", nargs="*", help="folder names or chart keys (Folder/Name.txt); always redone")
    ap.add_argument("--reanalyse", action="store_true", help="redo analysis from cached features only")
    ap.add_argument("--retry-errors", action="store_true", help="retry charts that have an error record")
    ap.add_argument("--limit", type=int, help="at most this many folders")
    ap.add_argument("--no-stems", action="store_true", help="don't keep vocals/instrumental .opus (features only)")
    ap.add_argument("--max-attempts", type=int, default=2,
                    help="skip an audio after the process died this many times while computing it")
    a = ap.parse_args()
    CTX.library = os.path.realpath(a.library)
    CTX.out = os.path.realpath(a.out)
    CTX.legacy_names = CTX.out == os.path.realpath(DEFAULT_OUT)
    CTX.keep_stems = not a.no_stems
    features.STEMS = os.path.realpath(a.stems)
    os.makedirs(CTX.out, exist_ok=True)
    CTX.log = open(os.path.join(CTX.out, "log.jsonl"), "a")

    folders = sorted(s for s in os.listdir(CTX.library) if os.path.isdir(os.path.join(CTX.library, s)))
    if a.priority:
        with open(a.priority, encoding="utf-8") as f:
            first = [l.strip().rstrip("/") for l in f if l.strip() and not l.lstrip().startswith("#")]
        folders = [s for s in first if s in folders] + [s for s in folders if s not in first]
    only_keys = None
    if a.only:
        only_keys = set()
        sel = []
        for o in a.only:
            o = o.rstrip("/")
            f = o if o in folders else os.path.dirname(o)
            if f not in folders:
                print(f"--only: no such folder/chart {o!r}", flush=True)
                continue
            if f not in sel:
                sel.append(f)
            only_keys |= set(folder_charts(f)) if o == f else {o}
        folders = sel
    if a.limit:
        folders = folders[: a.limit]

    attempts = Attempts(os.path.join(CTX.out, "attempts.json"))
    if a.retry_errors and attempts.d:
        attempts.d = {}
        attempts._save()
    bad_sha = {sha: e for sha, e in attempts.d.items() if e["n"] >= a.max_attempts}

    # work list: (folder, keys to do, n charts in folder)
    todo = []
    n_charts = n_done = 0
    for f in folders:
        keys = folder_charts(f)
        n_charts += len(keys)
        want = []
        for k in keys:
            rel = rel_json(k, len(keys))
            if only_keys is not None:
                if k in only_keys:
                    want.append(k)
                continue
            has_res = os.path.exists(os.path.join(CTX.results, rel))
            has_err = os.path.exists(os.path.join(CTX.errors, rel))
            if (has_res and not a.reanalyse) or (has_err and not a.retry_errors and not has_res):
                n_done += 1
                continue
            want.append(k)
        if not keys:
            log_event({"folder": f, "ok": False, "stage": "chart", "error": "no .txt chart in folder"})
        if want:
            todo.append((f, want, len(keys)))
    print(f"library {CTX.library}: {len(folders)} folders, {n_charts} charts; {n_done} already done/failed; "
          f"{sum(len(w) for _, w, _ in todo)} charts in {len(todo)} folders to do. out={CTX.out} "
          f"stems={features.STEMS}", flush=True)

    # Ctrl-C / SIGTERM: finish writing what is in flight, don't count the interrupted attempt
    stop = {"flag": False}

    def on_term(signum, frame):
        stop["flag"] = True
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, on_term)

    pre = ThreadPoolExecutor(max_workers=1)
    pst = ThreadPoolExecutor(max_workers=1)
    pending = deque()          # post futures (bounded, holds stems in RAM)
    inflight_sha = {}          # sha -> future that will save it
    t_start = time.time()
    recent = deque(maxlen=40)  # wall seconds per folder
    n_new = 0
    fut_next = pre.submit(prep, *todo[0][:3], a.reanalyse) if todo else None
    current_sha = None
    try:
        for i, (folder, keys, nin) in enumerate(todo):
            tf = time.time()
            try:
                jobs = fut_next.result()
            except Exception as e:  # noqa: BLE001
                jobs = []
                for k in keys:
                    record_error(k, nin, "prep", repr(e), traceback.format_exc())
            fut_next = pre.submit(prep, *todo[i + 1][:3], a.reanalyse) if i + 1 < len(todo) else None
            print(f"[{i + 1}/{len(todo)}] {folder}", flush=True)
            for j in jobs:
                t0 = time.time()
                if j.sha in bad_sha:
                    for key, _ in j.charts:
                        record_error(key, nin, "features",
                                     f"process died {bad_sha[j.sha]['n']} times while computing features "
                                     f"for this audio; skipped (--retry-errors to retry)")
                    continue
                if not j.cached and j.sha in inflight_sha:   # same audio still being saved by post()
                    inflight_sha[j.sha].result()
                    j.cached = features.load_cached(features.cache_dir_for(j.audio, j.sha))
                if j.cached:
                    feats, meta = j.cached
                    j.wav = None
                    fut = pst.submit(post, j, feats, meta, 0.0, None, t0)
                else:
                    current_sha = j.sha
                    attempts.start(j.sha, os.path.relpath(j.audio, ROOT), [k for k, _ in j.charts])
                    try:
                        feats, j.vocals, j.inst, timing = features.compute(j.wav)
                    except Exception as e:  # noqa: BLE001
                        attempts.done(j.sha)
                        current_sha = None
                        j.wav = None
                        features._free_gpu()
                        for key, _ in j.charts:
                            record_error(key, nin, "features", repr(e), traceback.format_exc())
                        continue
                    current_sha = None
                    timing["decode_s"] = round(j.tdec, 2)
                    j.timing, j.wav_len = timing, j.wav.shape[1]
                    j.wav = None
                    n_new += 1
                    fut = pst.submit(post, j, feats, None, time.time() - t0 + j.tdec, attempts, t0)
                    inflight_sha[j.sha] = fut
                pending.append(fut)
                while len(pending) > 2:
                    pending.popleft().result()
                for s in [s for s, f in inflight_sha.items() if f.done()]:
                    inflight_sha.pop(s)
            recent.append(time.time() - tf)
            left = len(todo) - i - 1
            rate = sum(recent) / len(recent)
            el = time.time() - t_start
            prog = {"done_folders": i + 1, "todo_folders": len(todo), "new_features": n_new,
                    "elapsed_s": round(el), "avg_recent_s_per_folder": round(rate, 1),
                    "eta_s": round(left * rate), "eta_at": time.strftime("%Y-%m-%d %H:%M", time.localtime(time.time() + left * rate)),
                    "updated": time.strftime("%Y-%m-%dT%H:%M:%S"), "pid": os.getpid()}
            _write_json(os.path.join(CTX.out, "progress.json"), prog)
            print(f"    progress {i + 1}/{len(todo)} folders, {n_new} new feature sets, elapsed {fmt_h(el)}, "
                  f"{rate:.1f} s/folder (last {len(recent)}), ETA {fmt_h(left * rate)} (~{prog['eta_at']})",
                  flush=True)
    except KeyboardInterrupt:
        print("interrupted: finishing results in flight ...", flush=True)
        if current_sha:
            attempts.undo(current_sha)
        pre.shutdown(wait=True, cancel_futures=True)
        pst.shutdown(wait=True)
        sys.exit(130)
    pre.shutdown(wait=True)
    pst.shutdown(wait=True)
    for f in pending:
        f.result()
    _write_json(os.path.join(CTX.out, "progress.json"),
                {"finished": True, "todo_folders": len(todo), "new_features": n_new,
                 "elapsed_s": round(time.time() - t_start), "updated": time.strftime("%Y-%m-%dT%H:%M:%S")})
    print(f"finished {len(todo)} folders in {fmt_h(time.time() - t_start)}", flush=True)


if __name__ == "__main__":
    main()
