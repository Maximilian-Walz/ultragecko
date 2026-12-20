"""Synthetic ground truth for the analyser.

Base set: songs the analyser itself scores as cleanly matched (stable local path).
Reference alignment of a base song = the analyser's own estimate on the unperturbed
pair (lag0). Errors are measured against that, so the method's absolute bias cancels;
absolute accuracy is NOT measured here (see docs).

  .venv/bin/python validate.py chart   # GAP shifts, BPM scaling (CPU only)
  .venv/bin/python validate.py wrong   # chart paired with another song's audio (CPU only)
  .venv/bin/python validate.py audio   # ffmpeg cut / duplicate a section, full GPU pipeline
  .venv/bin/python validate.py precision  # split-half / edge consistency of the offset estimate
  .venv/bin/python validate.py report  # print summary tables from saved results

Results: .data/sync-analysis/validation/<kind>.jsonl (append, resumable).
"""
from __future__ import annotations

import copy
import json
import os
import random
import subprocess
import sys
import warnings

warnings.filterwarnings("ignore")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

import align  # noqa: E402
import chart as chartmod  # noqa: E402
import features  # noqa: E402
from run import RESULTS, SONGS  # noqa: E402

VAL = os.path.join(features.DATA, "validation")
GAP_SHIFTS_MS = [-3001, -1009, -517, -213, -107, -53, 53, 107, 213, 517, 1009, 3001]   # not multiples of the 10 ms frame
BPM_SCALES = [-0.02, -0.01, -0.005, -0.0025, -0.001, 0.001, 0.0025, 0.005, 0.01, 0.02]


def load_song(song):
    c = chartmod.parse(chartmod.find_chart(os.path.join(SONGS, song)))
    feats, meta = features.load_or_compute(chartmod.audio_path(c))
    return c, align.audio_features(feats), meta


def base_songs(n=30):
    """Clean, stable, well-matched songs according to the analyser (no perturbation)."""
    rows = []
    for f in sorted(os.listdir(RESULTS)):
        r = json.load(open(os.path.join(RESULTS, f)))
        a = r["analysis"]
        v = a["verdict"]
        pr = a.get("path_residual") or {}
        if v["cls"] == "aligned" and a["offset"]["S"] >= 0.40 and pr \
                and pr.get("frac_over_150ms", 1) <= 0.05 and pr.get("frac_far_3s", 1) == 0 \
                and abs(a["tempo"]["drift_over_span_s"]) < 0.06 and not r["relative"]:
            rows.append((a["offset"]["S"], r["song"]))
    rows.sort(reverse=True)
    return [s for _, s in rows[:n]]


def ref_times(c, lag0):
    return np.array([t0 + lag0 for t0, *_ in align.note_list(c)])


def fixed_times(c_pert, res):
    """Note start times after applying the analyser's proposal (or none) to the perturbed chart."""
    v = res["verdict"]
    p = v.get("proposal")
    notes = align.note_list(c_pert)
    lag = res["offset"]["lag_s"]
    if not p:
        # 'aligned' etc.: compare chart as-is (+ its global lag, which is what a GAP fix would do)
        return np.array([n[0] for n in notes]) + (0 if v["cls"] == "aligned" else lag)
    if "new_bpm" in p:
        return np.array([n[0] for n in align.note_list(c_pert, gap_ms=p["new_gap_ms"], bpm=p["new_bpm"])])
    if "retime_lines" in p:
        sh = dict((i0, k) for i0, k in p["retime_lines"])
        k, out = 0, []
        for j, n in enumerate(notes):
            k = sh.get(j, k)
            out.append(n[0] + k * c_pert.beat_s)
        return np.array(out)
    if "beat_shifts" in p:
        dgap = (p["new_gap_ms"] - c_pert.gap_ms) / 1000
        bounds = [-1e9] + [f["from_chart_s"] for f in p["beat_shifts"]]
        lags = [dgap] + [dgap + f["shift_beats"] * c_pert.beat_s for f in p["beat_shifts"]]
        sh, _ = align.piecewise(notes, bounds, lags)
        return np.array([n[0] for n in sh])
    return np.array([n[0] for n in align.note_list(c_pert, gap_ms=p["new_gap_ms"])])


def summarise(res):
    v = res["verdict"]
    return {"cls": v["cls"], "conf": v.get("confidence"), "coherence": res.get("coherence"), "lag_s": res["offset"]["lag_s"],
            "scale": res["tempo"]["scale"], "S_orig": res["score_original"]["S"],
            "S_off": res["offset"]["S"], "S_tempo": res["tempo"]["S"],
            "S_steps": res["steps"]["S"] if res["steps"] else None,
            "steps": [(s["from_s"], s["lag_s"]) for s in res["steps"]["segments"]] if res["steps"] else None,
            "proposal": v.get("proposal"), "reason": v.get("reason")}


def done_keys(path):
    if not os.path.exists(path):
        return set()
    return {json.loads(l)["key"] for l in open(path)}


def _chart_cases(args):
    song, done = args
    warnings.filterwarnings("ignore")
    c, au, _ = load_song(song)
    r0 = align.analyse(c, au)
    lag0 = r0["offset"]["lag_s"]
    ref = ref_times(c, lag0 - align.THRESH["bias_s"])
    rows = []
    cases = [("none", 0)] + [("gap", d) for d in GAP_SHIFTS_MS] + [("bpm", e) for e in BPM_SCALES]
    for kind, val in cases:
        key = f"{song}|{kind}|{val}"
        if key in done:
            continue
        cp = copy.deepcopy(c)
        if kind == "gap":
            cp.gap_ms += val
        elif kind == "bpm":
            cp.bpm *= (1 + val)
        res = align.analyse(cp, au)
        ft = fixed_times(cp, res)
        orig_err = np.array([n[0] for n in align.note_list(cp)]) - ref
        err = ft - ref
        rows.append({"key": key, "song": song, "kind": kind, "value": val, "lag0": lag0,
                     "orig_err_max_ms": float(np.abs(orig_err).max() * 1000),
                     "fix_err_median_ms": float(np.median(np.abs(err)) * 1000),
                     "fix_err_max_ms": float(np.abs(err).max() * 1000),
                     "span_s": res["span_s"], **summarise(res)})
    return song, rows


def run_chart(workers=4):
    from multiprocessing import Pool
    os.makedirs(VAL, exist_ok=True)
    out = os.path.join(VAL, "chart.jsonl")
    done = done_keys(out)
    base = base_songs()
    print(f"base set: {len(base)} songs", flush=True)
    with open(out, "a") as f, Pool(workers) as pool:
        for song, rows in pool.imap_unordered(_chart_cases, [(s, done) for s in base]):
            for row in rows:
                f.write(json.dumps(row, default=float) + "\n")
            f.flush()
            print(song, len(rows), "cases", flush=True)


def run_wrong(n_pairs=120, seed=1, name="wrong"):
    os.makedirs(VAL, exist_ok=True)
    out = os.path.join(VAL, name + ".jsonl")
    done = done_keys(out)
    songs = []
    for f in sorted(os.listdir(RESULTS)):
        r = json.load(open(os.path.join(RESULTS, f)))
        songs.append(r["song"])
    rng = random.Random(seed)
    pairs = set()
    while len(pairs) < min(n_pairs, len(songs) * (len(songs) - 1)):
        a, b = rng.sample(songs, 2)
        pairs.add((a, b))
    cache = {}
    with open(out, "a") as f:
        for a, b in sorted(pairs):
            key = f"{a}|{b}"
            if key in done:
                continue
            ca = chartmod.parse(chartmod.find_chart(os.path.join(SONGS, a)))
            if b not in cache:
                cache[b] = load_song(b)[1]
            res = align.analyse(ca, cache[b])
            row = {"key": key, "chart": a, "audio": b, **summarise(res)}
            f.write(json.dumps(row, default=float) + "\n")
            f.flush()
            print(key, row["cls"], f"S {max(row['S_off'], row['S_tempo']):.3f}", flush=True)


def cached_features(path):
    """Features of an edited validation file, cached next to it (edits are deterministic)."""
    fz = path + ".features.npz"
    if os.path.exists(fz):
        z = np.load(fz)
        return {k: z[k] for k in z.files}
    feats = features.features_for_wav(features.decode(path))
    np.savez_compressed(fz, **feats)
    return feats


def ffmpeg_edit(src, dst, kind, c, d):
    if kind == "delay":   # d in seconds, may be negative (trim the start)
        fc = (f"[0:a]adelay=delays={int(round(d * 1000))}:all=1[o]" if d > 0 else
              f"[0:a]atrim=start={-d},asetpts=PTS-STARTPTS[o]")
    elif kind == "cut":
        fc = (f"[0:a]atrim=0:{c},asetpts=PTS-STARTPTS[a];[0:a]atrim={c + d},asetpts=PTS-STARTPTS[b];"
              f"[a][b]concat=n=2:v=0:a=1[o]")
    else:  # dup: A[0:c+d] + A[c:c+d] + A[c+d:]
        fc = (f"[0:a]asplit=3[x][y][z];[x]atrim=0:{c + d},asetpts=PTS-STARTPTS[a];"
              f"[y]atrim={c}:{c + d},asetpts=PTS-STARTPTS[b];[z]atrim={c + d},asetpts=PTS-STARTPTS[e];"
              f"[a][b][e]concat=n=3:v=0:a=1[o]")
    subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", src, "-filter_complex", fc,
                    "-map", "[o]", "-c:a", "flac", dst], check=True)


def run_audio(n=12, seed=2):
    os.makedirs(os.path.join(VAL, "audio"), exist_ok=True)
    out = os.path.join(VAL, "audio.jsonl")
    done = done_keys(out)
    base = base_songs()
    rng = random.Random(seed)
    jobs = []
    for i in range(n):
        for kind in ("cut", "dup"):
            song = base[(2 * i + (kind == "dup")) % len(base)]
            jobs.append((song, kind, rng.random(), rng.uniform(5, 30)))
    for i, dl in enumerate((0.037, -0.083, 0.161, -0.029)):
        jobs.append((base[(3 * i + 1) % len(base)], "delay", 0.0, dl))
    with open(out, "a") as f:
        for song, kind, u, d in jobs:
            key = f"{song}|{kind}|{u:.4f}|{d:.2f}"
            if key in done:
                continue
            c, au0, meta = load_song(song)
            r0 = align.analyse(c, au0)
            lag0 = r0["offset"]["lag_s"]
            notes = align.note_list(c)
            if kind == "delay":
                src = chartmod.audio_path(c)
                dst = os.path.join(VAL, "audio", f"{features.sha1_file(src)[:12]}_delay_{d * 1000:.0f}.flac")
                if not os.path.exists(dst):
                    ffmpeg_edit(src, dst, kind, 0, d)
                feats = cached_features(dst)
                res = align.analyse(c, align.audio_features(feats))
                row = {"key": key, "song": song, "kind": kind, "len_s": d, "lag0": lag0,
                       "est_delay_ms": (res["offset"]["lag_s"] - lag0) * 1000,
                       "delay_err_ms": (res["offset"]["lag_s"] - lag0 - d) * 1000, **summarise(res)}
                f.write(json.dumps(row, default=float) + "\n")
                f.flush()
                print(key, row["cls"], f"delay err {row['delay_err_ms']:+.1f} ms", flush=True)
                continue
            first, last = notes[0][0], max(n_[1] for n_ in notes)
            ca = first + lag0 + (0.25 + 0.5 * u) * (last - first)   # audio time of the edit
            src = chartmod.audio_path(c)
            dst = os.path.join(VAL, "audio", f"{features.sha1_file(src)[:12]}_{kind}_{ca:.1f}_{d:.1f}.flac")
            if not os.path.exists(dst):
                ffmpeg_edit(src, dst, kind, round(ca, 2), round(d, 2))
            feats = cached_features(dst)
            res = align.analyse(c, align.audio_features(feats))
            true_shift = -d if kind == "cut" else d
            # chart time where the later lag starts: end of the missing chart part (cut), or the
            # duplicated section (any boundary inside [c, c+d] in chart time is equally right)
            b_lo, b_hi = (ca + d - lag0, ca + d - lag0) if kind == "cut" else (ca - lag0, ca + d - lag0)
            row = {"key": key, "song": song, "kind": kind, "edit_audio_s": ca, "len_s": d,
                   "true_shift_s": true_shift, "boundary_true": [b_lo, b_hi], "lag0": lag0,
                   **summarise(res)}
            if res["steps"]:
                segs = res["steps"]["segments"]
                cand = [(abs((segs[i]["lag_s"] - segs[i - 1]["lag_s"]) - true_shift), segs[i]["from_s"],
                         segs[i]["lag_s"] - segs[i - 1]["lag_s"]) for i in range(1, len(segs))]
                if cand:
                    e, b, sh = min(cand)
                    row["est_shift_s"] = sh
                    row["shift_err_ms"] = e * 1000
                    row["boundary_err_s"] = 0.0 if b_lo <= b <= b_hi else min(abs(b - b_lo), abs(b - b_hi))
                    row["n_breaks"] = len(segs) - 1
            f.write(json.dumps(row, default=float) + "\n")
            f.flush()
            print(key, row["cls"], row.get("est_shift_s"), row.get("boundary_err_s"), flush=True)


def run_precision():
    """Offset estimated independently on the first and second half of each chart (same audio):
    the spread of the difference bounds the per-song precision of the estimate."""
    os.makedirs(VAL, exist_ok=True)
    out = os.path.join(VAL, "precision.jsonl")
    done = done_keys(out)
    with open(out, "a") as f:
        for fn in sorted(os.listdir(RESULTS)):
            r = json.load(open(os.path.join(RESULTS, fn)))
            a = r["analysis"]
            if a["verdict"]["cls"] not in ("aligned", "offset") or r["song"] in done:
                continue
            c, au, _ = load_song(r["song"])
            notes = align.note_list(c)
            lag = a["offset"]["lag_s"]
            mid = notes[len(notes) // 2][0]
            halves = []
            for part in ([n for n in notes if n[0] < mid], [n for n in notes if n[0] >= mid]):
                nf = align.chart_frames(notes, au)
                A, P = align.render(part, nf)
                L = int(round(lag / align.HOP))
                cc = align.corr_curve(A, P, 0, au, L - 50, L + 50)
                k = int(np.argmax(cc["S"]))
                halves.append((L - 50 + k + align.parabolic(cc["S"], k)) * align.HOP)
            # voicing-only vs pitch-only estimate on the whole chart
            nf = align.chart_frames(notes, au)
            A, P = align.render(notes, nf)
            L = int(round(lag / align.HOP))
            cc = align.corr_curve(A, P, 0, au, L - 50, L + 50)
            sv = (L - 50 + int(np.argmax(cc["Sv"]))) * align.HOP
            sp = (L - 50 + int(np.argmax(cc["Sp"]))) * align.HOP
            row = {"key": r["song"], "lag": lag, "half1": halves[0], "half2": halves[1],
                   "sv_only": sv, "sp_only": sp, "edges": a.get("edges"), "S": a["offset"]["S"]}
            f.write(json.dumps(row) + "\n")
            f.flush()
            print(r["song"], f"halves {halves[0] * 1000:+.0f}/{halves[1] * 1000:+.0f} ms", flush=True)


def note_level(r):
    """Note-level check of a step proposal on a cut/dup case: share of notes whose proposed time is
    within 50 ms of the truth, notes deleted although present in the audio, notes kept although cut."""
    c = chartmod.parse(chartmod.find_chart(os.path.join(SONGS, r["song"])))
    notes = align.note_list(c)
    lag0, d = r["lag0"] - align.THRESH["bias_s"], r["len_s"]
    ca = r["edit_audio_s"]
    p = r.get("proposal") or {}
    if "beat_shifts" in p:
        dgap = (p["new_gap_ms"] - c.gap_ms) / 1000
        bounds = [-1e9] + [f["from_chart_s"] for f in p["beat_shifts"]]
        lags = [dgap] + [dgap + f["shift_beats"] * c.beat_s for f in p["beat_shifts"]]
        sh, dl = align.piecewise(notes, bounds, lags)
        dels = set(id(x) for x in dl)
        prop = [None if id(o) in dels else s_[0] for o, s_ in zip(notes, sh)]
    else:
        prop = [n[0] + r["lag_s"] - align.THRESH["bias_s"] for n in notes]
    ok = bad_del = bad_keep = n_true = 0
    for n, pt in zip(notes, prop):
        ta = n[0] + lag0                          # audio time in the unedited file
        if r["kind"] == "cut":
            if ca <= ta < ca + d:
                truth = None                      # this note's audio was cut out
            else:
                truth = ta if ta < ca else ta - d
            cands = [truth] if truth is not None else []
        else:                                     # dup: section [ca, ca+d) appears twice
            if ta < ca:
                cands = [ta]
            elif ta < ca + d:
                cands = [ta, ta + d]
            else:
                cands = [ta + d]
        if not cands:
            bad_keep += pt is not None
            continue
        n_true += 1
        if pt is None:
            bad_del += 1
        elif min(abs(pt - x) for x in cands) <= 0.05:
            ok += 1
    return ok / max(1, n_true), bad_del, bad_keep


def report():
    def load(k):
        p = os.path.join(VAL, k + ".jsonl")
        return [json.loads(l) for l in open(p)] if os.path.exists(p) else []

    ch = load("chart")
    if ch:
        print("## Chart perturbations (base songs: %d)" % len({r['song'] for r in ch}))
        none = [r for r in ch if r["kind"] == "none"]
        print(f"unperturbed: {sum(r['cls'] != 'aligned' and r['cls'] != 'offset' for r in none)}/{len(none)} "
              f"flagged as drift/step/structure/irregular/no_match; classes "
              f"{dict((k, sum(r['cls'] == k for r in none)) for k in sorted({r['cls'] for r in none}))}")
        print("| perturbation | n | detected as expected | class counts | fix error median / p90 / max (ms) |")
        print("| --- | ---: | ---: | --- | --- |")
        for kind, vals, exp in (("gap", GAP_SHIFTS_MS, ("offset",)), ("bpm", BPM_SCALES, ("drift",))):
            for val in vals:
                rs = [r for r in ch if r["kind"] == kind and r["value"] == val]
                if not rs:
                    continue
                det = sum(r["cls"] in exp for r in rs)
                cls = {}
                for r in rs:
                    cls[r["cls"]] = cls.get(r["cls"], 0) + 1
                e = np.array([r["fix_err_max_ms"] for r in rs])
                em = np.array([r["fix_err_median_ms"] for r in rs])
                lab = f"GAP {val:+d} ms" if kind == "gap" else f"BPM {val * 100:+.2f}%"
                print(f"| {lab} | {len(rs)} | {det}/{len(rs)} | {cls} | median-note {np.median(em):.0f}; "
                      f"worst-note {np.median(e):.0f} / {np.percentile(e, 90):.0f} / {e.max():.0f} |")
    for name in ("wrong", "wrong_heldout"):
      wr = load(name)
      if wr:
        cls = {}
        for r in wr:
            cls[r["cls"]] = cls.get(r["cls"], 0) + 1
        best = np.array([max(r["S_off"], r["S_tempo"]) for r in wr])
        print(f"\n## Wrong audio ({name}): {len(wr)} pairs, classes {cls}; best S median {np.median(best):.3f}, "
              f"p95 {np.percentile(best, 95):.3f}, max {best.max():.3f}")
    pc = load("precision")
    if pc:
        d = np.array([(r["half1"] - r["half2"]) * 1000 for r in pc])
        dv = np.array([(r["sv_only"] - r["sp_only"]) * 1000 for r in pc])
        de = np.array([r["edges"]["onset_ms"] - r["edges"]["end_ms"] for r in pc if r.get("edges")])
        lag = np.array([r["lag"] * 1000 for r in pc])
        print(f"\n## Precision ({len(pc)} songs classified aligned/offset)")
        print(f"first-half minus second-half offset: median |d| {np.median(np.abs(d)):.0f} ms, "
              f"p90 {np.percentile(np.abs(d), 90):.0f} ms, std {d.std():.0f} ms "
              f"(=> per-song full-chart std ~{d.std() / 2:.0f} ms if halves were independent)")
        print(f"voicing-only minus pitch-only: median |d| {np.median(np.abs(dv)):.0f} ms, p90 {np.percentile(np.abs(dv), 90):.0f} ms")
        print(f"onset-edge minus end-edge lag: median {np.median(de):+.0f} ms, p10/p90 {np.percentile(de, 10):+.0f}/{np.percentile(de, 90):+.0f} ms")
        print(f"raw global lag over these songs: median {np.median(lag):+.0f} ms, p10/p90 {np.percentile(lag, 10):+.0f}/{np.percentile(lag, 90):+.0f} ms")
    au = load("audio")
    if au:
        print("\n## Audio edits (ffmpeg, full pipeline)")
        print("| edit | len s | class | est shift s | shift err ms | boundary err s | breaks | notes within 50 ms | wrongly deleted | wrongly kept |")
        print("| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for r in [x for x in au if x["kind"] == "delay"]:
            print(f"| delay {r['song']} | {r['len_s'] * 1000:+.0f} ms | {r['cls']} | est {r['est_delay_ms']:+.1f} ms | "
                  f"err {r['delay_err_ms']:+.1f} ms | | |")
        for r in [x for x in au if x["kind"] != "delay"]:
            print(f"| {r['kind']} {r['song']} @ {r['edit_audio_s']:.0f}s | {r['len_s']:.1f} | {r['cls']} | "
                  f"{r.get('est_shift_s', float('nan')):+.2f} | {r.get('shift_err_ms', float('nan')):.0f} | "
                  f"{r.get('boundary_err_s', float('nan')):.1f} | {r.get('n_breaks', 0)} | "
                  + "{:.0%} | {} | {} |".format(*note_level(r)))


if __name__ == "__main__":
    {"chart": run_chart, "wrong": run_wrong, "wrong_heldout": lambda: run_wrong(120, 7, "wrong_heldout"), "audio": run_audio, "precision": run_precision,
     "report": report}[sys.argv[1]]()
