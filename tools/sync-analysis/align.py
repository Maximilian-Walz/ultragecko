"""Chart <-> vocal-track alignment.

Similarity between a rendered chart and the vocal features at 10 ms frames:

  Sv  Pearson correlation of chart note activity a(t) (0/1, fractional at edges)
      with vocal voicing v(t) (crepe periodicity x loudness gate).
  Sp  pitch-class agreement: chart zc(t) = exp(i*2pi*pitch/12) on pitched notes,
      audio za(t) = v(t)*exp(i*2pi*semitone(f0)/12); |sum conj(zc) za| / norms.
      Working on the unit circle mod 12 makes it octave-invariant, and the phase
      of the sum is the chart->audio transposition, so it is estimated, not assumed.
  S = (Sv + Sp) / 2.

A lag l (frames) means: chart frame t is matched with audio frame t + l, i.e. the
chart should move l*10 ms later (GAP += l*10).

Pipeline (analyse()):
  1. global search: lag in +-30 s for tempo scales 0.97..1.03 (coarse, then fine)
  2. local path: 12 s windows every 2 s of chart time, local score over lags
     +-60 s, Viterbi path (free small drift between windows, penalised jumps)
  3. models refined on the global score: original / constant offset / offset+tempo /
     piecewise-constant offsets at the path's jumps
  4. verdict = simplest model whose gain is significant (thresholds in THRESH)
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import maximum_filter1d
from scipy.signal import correlate

HOP = 0.01

THRESH = {
    "bias_s": 0.080,         # median global lag over the library: voicing starts after the consonant
                             # the chart note starts on (see docs); offsets are judged relative to it
    "match_min": 0.18,       # best smooth-model S below this -> no credible match
    "match_weak": 0.25,      # below this, also require a coherent local path (coherence >= 0.7)
    "offset_min_s": 0.075,   # |bias-corrected offset| below this counts as aligned (see precision study)
    "drift_min_s": 0.080,    # drift accumulated over the chart span
    "drift_gain": 0.004,     # S gain of tempo model over constant offset
    "step_min_s": 0.30,      # smallest step reported
    "step_gain": 0.010,      # S gain of step model over the best smooth model
    "warp_gain": 0.020,      # S gain of per-line re-timing over the best smooth model
}


# ---------------------------------------------------------------- features

@dataclass
class AudioF:
    v: np.ndarray       # voicing 0..1
    za: np.ndarray      # complex pitch-class vector, |za| = v
    f0: np.ndarray
    n: int


def audio_features(feats: dict) -> AudioF:
    f0 = feats["f0"].astype(np.float64)
    per = feats["periodicity"].astype(np.float64)
    rms = feats["rms"].astype(np.float64)
    db = 20 * np.log10(rms + 1e-9)
    ref = np.percentile(db, 95)
    gate = np.clip((db - (ref - 30.0)) / 10.0, 0, 1)
    pv = np.clip((per - 0.25) / 0.45, 0, 1)
    v = pv * gate
    semi = 12 * np.log2(np.maximum(f0, 1.0) / 261.6256)
    za = v * np.exp(2j * np.pi * semi / 12)
    return AudioF(v=v, za=za, f0=f0, n=len(v))


def note_list(chart, gap_ms=None, bpm=None):
    """[(t0, t1, pitch, kind, beat, length, text)] with times in seconds."""
    return [(t0, t1, n.pitch, n.kind, n.beat, n.length, n.text)
            for t0, t1, n in chart.note_times(gap_ms, bpm)]


def render(notes, n_frames: int):
    """Chart activity a and complex pitch zc over n_frames (fractional edge coverage)."""
    a = np.zeros(n_frames)
    pc = np.zeros(n_frames, dtype=complex)
    for t0, t1, pitch, kind, *_ in notes:
        f0, f1 = t0 / HOP, t1 / HOP
        if f1 <= 0 or f0 >= n_frames or f1 <= f0:
            continue
        i0, i1 = int(math.floor(f0)), int(math.floor(f1))
        cov = np.zeros(i1 - i0 + 1)
        cov[:] = 1.0
        cov[0] -= f0 - i0
        cov[-1] -= (i1 + 1) - f1
        idx = np.arange(i0, i1 + 1)
        ok = (idx >= 0) & (idx < n_frames)
        idx, cov = idx[ok], cov[ok]
        a[idx] = np.maximum(a[idx], cov)
        if kind in ":*":
            pc[idx] = cov * np.exp(2j * np.pi * pitch / 12)
    return a, pc


# ---------------------------------------------------------------- scoring

def corr_curve(a_seg, zc_seg, seg_start: int, au: AudioF, lo: int, hi: int, phase=None):
    """Scores for lags lo..hi of a chart segment starting at chart frame seg_start.

    Returns dict with S, Sv, Sp arrays (len hi-lo+1) and the complex pitch sum.
    If phase is given, Sp uses Re(exp(-i*phase)*sum) (fixed transposition)."""
    n = len(a_seg)
    s0, s1 = seg_start + lo, seg_start + hi + n
    pad_l, pad_r = max(0, -s0), max(0, s1 - au.n)
    v = np.pad(au.v[max(0, s0):min(au.n, s1)], (pad_l, pad_r))
    za = np.pad(au.za[max(0, s0):min(au.n, s1)], (pad_l, pad_r))
    m = hi - lo + 1

    x = a_seg - a_seg.mean()
    xn = np.sqrt((x * x).sum()) + 1e-9
    cv = correlate(v, x, mode="valid", method="fft")[:m]
    c1 = np.concatenate([[0], np.cumsum(v)])
    c2 = np.concatenate([[0], np.cumsum(v * v)])
    sv1 = c1[n:n + m] - c1[:m]
    sv2 = c2[n:n + m] - c2[:m]
    var = np.maximum(sv2 - sv1 * sv1 / n, 1e-6 * n)
    Sv = cv / (xn * np.sqrt(var))

    zn = np.sqrt((np.abs(zc_seg) ** 2).sum()) + 1e-9
    cp = correlate(za, zc_seg, mode="valid", method="fft")[:m]   # sum za[t+l] conj(zc[t])
    e = np.abs(za) ** 2
    ce = np.concatenate([[0], np.cumsum(e)])
    se = ce[n:n + m] - ce[:m]
    floor = 0.05 * n * max(np.mean(au.v ** 2), 1e-6)
    den = zn * np.sqrt(se + floor)
    Sp = (np.abs(cp) if phase is None else np.real(cp * np.exp(-1j * phase))) / den
    return {"S": 0.5 * (Sv + Sp), "Sv": Sv, "Sp": Sp, "cp": cp}


def chart_frames(notes, au: AudioF):
    end = max(t1 for _, t1, *_ in notes)
    return int(max(end / HOP + 500, au.n))


def score_notes(notes, au: AudioF, phase=None):
    """Global score of a note list at lag 0 (chart as given)."""
    n = chart_frames(notes, au)
    a, pc = render(notes, n)
    r = corr_curve(a, pc, 0, au, 0, 0, phase)
    return {k: float(np.real(r[k][0])) for k in ("S", "Sv", "Sp")}, complex(r["cp"][0])


def parabolic(y, i):
    if 0 < i < len(y) - 1:
        d = y[i - 1] - 2 * y[i] + y[i + 1]
        if d < 0:
            return 0.5 * (y[i - 1] - y[i + 1]) / d
    return 0.0


def edge_lags(notes, au: AudioF, around_s: float):
    """Lag of note onsets vs voicing onsets and of note ends vs voicing ends (ms), searched
    +-300 ms around around_s. Onsets are biased late by consonants; ends are nearly unbiased
    but noisier. Both late => the chart really is early."""
    from scipy.ndimage import gaussian_filter1d
    n = au.n
    on, off = np.zeros(n), np.zeros(n)
    for t0, t1, *_ in notes:
        i, j = int(round(t0 / HOP)), int(round(t1 / HOP))
        if 0 <= i < n:
            on[i] = 1
        if 0 <= j < n:
            off[j] = 1
    d = np.diff(gaussian_filter1d(au.v, 2), prepend=0)
    c = int(round(around_s / HOP))
    out = {}
    for name, x, y in (("onset_ms", on, np.maximum(d, 0)), ("end_ms", off, np.maximum(-d, 0))):
        r = correlate(y, x, mode="full", method="fft")
        mid = n - 1
        w = r[mid + c - 30: mid + c + 31]
        k = int(np.argmax(w))
        out[name] = round((c - 30 + k + parabolic(w, k)) * HOP * 1000, 1)
    return out


def global_lag(notes, au: AudioF, max_lag_s=30.0, phase=None):
    n = chart_frames(notes, au)
    a, pc = render(notes, n)
    L = int(max_lag_s / HOP)
    r = corr_curve(a, pc, 0, au, -L, L, phase)
    S = r["S"]
    i = int(np.argmax(S))
    frac = parabolic(S, i)
    # peak prominence: best vs best outside +-1 s
    mask = np.abs(np.arange(len(S)) - i) > 100
    second = float(S[mask].max()) if mask.any() else float("nan")
    return {"lag_s": (i - L + frac) * HOP, "S": float(S[i]), "Sv": float(r["Sv"][i]),
            "Sp": float(r["Sp"][i]), "phase": float(np.angle(r["cp"][i])),
            "second_S": second, "curve": S}


def scaled_notes(chart, gap_ms, scale):
    """Chart notes with t = gap + beat*beat_s*scale."""
    b = chart.beat_s * scale
    return [(gap_ms / 1000 + n.beat * b, gap_ms / 1000 + (n.beat + n.length) * b, n.pitch,
             n.kind, n.beat, n.length, n.text) for n in chart.notes]


def tempo_search(chart, au: AudioF, lo=0.97, hi=1.03, step=0.0005, max_lag_s=30.0):
    def best_at(s):
        g = global_lag(scaled_notes(chart, chart.gap_ms, s), au, max_lag_s)
        return g["S"], g
    grid = np.arange(lo, hi + 1e-12, step)
    res = [best_at(s) for s in grid]
    k = int(np.argmax([r[0] for r in res]))
    s_best = grid[k]
    fine = np.arange(s_best - step, s_best + step + 1e-12, step / 10)
    res2 = [best_at(s) for s in fine]
    k2 = int(np.argmax([r[0] for r in res2]))
    s, g = fine[k2], res2[k2][1]
    coarse = [(float(x), float(r[0])) for x, r in zip(grid, res)]
    return float(s), g, coarse


# ---------------------------------------------------------------- local path

def local_path(notes, au: AudioF, phase, global_lag_s=0.0, prior_fn=None, win_s=12.0, hop_s=2.0, max_lag_s=60.0,
               lam=10.0, jump=8.0, drift_frames=5, off_global=1.0):
    """Viterbi over windows. Emission lam*S; a lag more than 0.5 s away from the global lag
    costs off_global per window (repeated choruses match almost as well elsewhere, so an
    alternative lag must be clearly better, for several windows, to win); jumps cost 'jump'."""
    n = chart_frames(notes, au)
    a, pc = render(notes, n)
    first = min(t0 for t0, *_ in notes)
    last = max(t1 for _, t1, *_ in notes)
    W, H, L = int(win_s / HOP), int(hop_s / HOP), int(max_lag_s / HOP)
    starts = list(range(int(first / HOP) - W // 2, int(last / HOP) - W // 2 + 1, H))
    centers, E, act = [], [], []
    for s in starts:
        s = max(0, s)
        aseg = a[s:s + W]
        if aseg.sum() * HOP < 1.5:      # need >= 1.5 s of notes in the window
            continue
        r = corr_curve(aseg, pc[s:s + W], s, au, -L, L, phase)
        E.append(r["S"])
        centers.append((s + W / 2) * HOP)
        act.append(float(aseg.sum() * HOP))
    if not E:
        return None
    E = np.array(E)
    nw, ns = E.shape
    lag_axis = (np.arange(ns) - L) * HOP

    def prior(w):   # prior centre follows the best smooth (offset+tempo) model if given
        c = prior_fn(centers[w]) if prior_fn else global_lag_s
        return np.where(np.abs(lag_axis - c) > 0.5, off_global, 0.0)
    score = lam * E[0] - prior(0)
    back = np.zeros((nw, ns), dtype=np.int32)
    idx = np.arange(ns)
    for w in range(1, nw):
        # best predecessor within +-drift_frames
        shifts = range(-drift_frames, drift_frames + 1)
        stack = np.full((len(shifts), ns), -np.inf)
        for j, d in enumerate(shifts):
            if d >= 0:
                stack[j, d:] = score[:ns - d] if d else score
            else:
                stack[j, :d] = score[-d:]
        jj = np.argmax(stack, axis=0)
        near = stack[jj, idx]
        near_from = idx - np.array(list(shifts))[jj]
        far_i = int(np.argmax(score))
        far = score[far_i] - jump
        use_far = far > near
        score = np.where(use_far, far, near) + lam * E[w] - prior(w)
        back[w] = np.where(use_far, far_i, near_from)
    path = np.zeros(nw, dtype=np.int64)
    path[-1] = int(np.argmax(score))
    for w in range(nw - 1, 0, -1):
        path[w - 1] = back[w, path[w]]
    lags = (path - L) * HOP
    conf = []
    for w in range(nw):
        e = E[w]
        k = path[w]
        mask = np.abs(idx - k) > 100
        conf.append(float(e[k] - np.median(e[mask])))
    best_local = (np.argmax(E, axis=1) - L) * HOP
    return {"centers": centers, "lags": lags.tolist(), "conf": conf,
            "score": [float(E[w, path[w]]) for w in range(nw)],
            "best_local": best_local.tolist(), "active_s": act}


def segments_from_path(path, min_step_s, trend=None):
    """Split path where consecutive lags jump by more than min_step_s (after removing the
    tempo-model trend, so drift accumulated across an instrumental gap is not a step)."""
    lags = np.array(path["lags"])
    cents = np.array(path["centers"])
    det = lags - (np.array([trend(t) for t in cents]) - trend(cents[0]) if trend else 0.0)
    cuts = [i for i in range(1, len(lags)) if abs(det[i] - det[i - 1]) >= min_step_s]
    bounds = [0] + cuts + [len(lags)]
    segs = []
    for i0, i1 in zip(bounds[:-1], bounds[1:]):
        segs.append({"w0": i0, "w1": i1, "t0": float(cents[i0]), "t1": float(cents[i1 - 1]),
                     "lag": float(np.median(lags[i0:i1]))})
    return segs


# ---------------------------------------------------------------- models

def shift_notes(notes, offsets):
    """offsets: list of (chart_time_from, shift_s); applied piecewise by note start."""
    out = []
    for nt in notes:
        sh = 0.0
        for tf, s in offsets:
            if nt[0] >= tf:
                sh = s
        out.append((nt[0] + sh, nt[1] + sh) + tuple(nt[2:]))
    return out


def analyse(chart, au: AudioF, want_curves=False):
    notes = note_list(chart)
    res = {"bpm": chart.bpm, "gap_ms": chart.gap_ms, "n_notes": len(notes)}
    orig, _ = score_notes(notes, au)
    g1 = global_lag(notes, au)
    phase = g1["phase"]
    res["transpose_semitones"] = round((phase * 12 / (2 * np.pi)) % 12, 2)
    orig_fixed, _ = score_notes(notes, au, phase)
    res["score_original"] = orig_fixed
    res["offset"] = {"lag_s": g1["lag_s"], "S": g1["S"], "Sv": g1["Sv"], "Sp": g1["Sp"],
                     "second_S": g1["second_S"], "bias_corrected_s": g1["lag_s"] - THRESH["bias_s"]}
    res["edges"] = edge_lags(notes, au, g1["lag_s"])

    s, g2, coarse = tempo_search(chart, au)
    res["tempo"] = {"scale": s, "lag_s": g2["lag_s"], "S": g2["S"],
                    "new_bpm": chart.bpm / s, "new_gap_ms": chart.gap_ms + g2["lag_s"] * 1000}
    first = min(n[0] for n in notes)
    last = max(n[1] for n in notes)
    span = last - first
    # drift between first and last note relative to a constant offset
    res["tempo"]["drift_over_span_s"] = (s - 1) * (last - chart.gap_ms / 1000)

    sc_, lg_, g0_ = s, g2["lag_s"], chart.gap_ms / 1000
    prior_fn = (lambda t: lg_ + (t - g0_) * (sc_ - 1)) if g2["S"] > g1["S"] else None
    path = local_path(notes, au, phase, g1["lag_s"], prior_fn)
    res["path"] = path
    steps = None
    if path:
        segs = segments_from_path(path, THRESH["step_min_s"], prior_fn)
        if len(segs) > 1:
            steps = step_model(notes, au, phase, segs, first, last)
    res["steps"] = steps
    res["audio_s"] = au.n * HOP
    res["path_residual"] = path_residuals(res, chart)
    if path:
        pl, pc_ = np.array(path["lags"]), np.array(path["conf"])
        res["coherence"] = float(np.mean((np.abs(pl - g1["lag_s"]) < 1.5) & (pc_ >= 0.1)))
    else:
        res["coherence"] = 0.0
    res["warp"] = warp_model(chart, notes, path, g1["lag_s"], au, phase, THRESH["bias_s"]) if path else None

    res["span_s"] = span
    res["verdict"] = decide(res, chart)
    if want_curves:
        res["_offset_curve"] = g1["curve"]
        res["_tempo_coarse"] = coarse
    return res


def piecewise(notes, bounds, lags):
    """Apply piecewise-constant lags. bounds[i] = chart time where lag i starts
    (bounds[0] = -inf). Where the lag decreases by drop (the audio lacks chart material),
    the chart notes in [bounds[i] - drop, bounds[i]) have no audio counterpart: they are
    returned in 'deleted' (and keep the previous lag, so they neither help nor hurt much)."""
    out, deleted = [], []
    for nt in notes:
        t = nt[0]
        j = max(i for i in range(len(bounds)) if t >= bounds[i])
        lag = lags[j]
        if j + 1 < len(bounds):
            drop = lags[j] - lags[j + 1]
            if drop > 0 and t >= bounds[j + 1] - drop:
                deleted.append(nt)
        out.append((nt[0] + lag, nt[1] + lag) + tuple(nt[2:]))
    return out, deleted


def step_model(notes, au, phase, segs, first, last):
    n = chart_frames(notes, au)
    a, pc = render(notes, n)
    # 1. refine each segment's lag (+-1 s around the path value) on the segment's notes
    lags = []
    for i, sg in enumerate(segs):
        lo_t = 0.5 * (segs[i - 1]["t1"] + sg["t0"]) if i > 0 else first - 1
        hi_t = 0.5 * (sg["t1"] + segs[i + 1]["t0"]) if i < len(segs) - 1 else last + 1
        f0, f1 = max(0, int(lo_t / HOP)), int(hi_t / HOP)
        c0 = int(round(sg["lag"] / HOP))
        r = corr_curve(a[f0:f1], pc[f0:f1], f0, au, c0 - 100, c0 + 100, phase)
        k = int(np.argmax(r["S"]))
        sg["lag_s"] = (c0 - 100 + k + parabolic(r["S"], k)) * HOP
        sg["S_local"] = float(r["S"][k])
        lags.append(sg["lag_s"])
    # 2b. simplify: when the audio lacks a chart section, that section's notes often match a
    #     repeat elsewhere, producing an "excursion" segment whose lag is not between its
    #     neighbours' lags. A cut cannot reuse audio, so such interior segments are dropped and
    #     their notes become the deleted region of the jump between the neighbours.
    keep = list(range(len(segs)))
    changed = True
    while changed and len(keep) > 2:
        changed = False
        for j in range(1, len(keep) - 1):
            la, lb, lc = lags[keep[j - 1]], lags[keep[j]], lags[keep[j + 1]]
            if not (min(la, lc) - 0.5 <= lb <= max(la, lc) + 0.5):
                keep = keep[:j] + keep[j + 1:]
                changed = True
                break
    segs = [segs[k] for k in keep]
    lags = [lags[k] for k in keep]
    # 2. refine each boundary: try every note start between the neighbouring windows
    starts = sorted(set(round(nt[0], 3) for nt in notes))
    total_sung = sum(nt[1] - nt[0] for nt in notes)
    bounds = [-1e9] + [0.5 * (segs[i - 1]["t1"] + segs[i]["t0"]) for i in range(1, len(segs))]
    for i in range(1, len(segs)):
        cands = [t for t in starts if segs[i - 1]["t1"] - 6 <= t <= segs[i]["t0"] + 6] or [bounds[i]]
        best = None
        for t in cands:
            bb = bounds.copy()
            bb[i] = t
            if any(bb[j] >= bb[j + 1] for j in range(1, len(bb) - 1)):
                continue
            sh, dl = piecewise(notes, bb, lags)
            sc, _ = score_notes(sh, au, phase)
            # tie-break towards deleting as little sung material as possible
            obj = sc["S"] - 0.02 * sum(d[1] - d[0] for d in dl) / total_sung
            if best is None or obj > best[0]:
                best = (obj, t)
        if best:
            bounds[i] = best[1]
    shifted, deleted = piecewise(notes, bounds, lags)
    sc, _ = score_notes(shifted, au, phase)
    # 3. plausibility: no segment may be mostly swallowed by a deletion, the mapping
    #    must stay monotone, and mapped notes must lie inside the audio
    problems = []
    seg_out = []
    for i, sg in enumerate(segs):
        seg_start = bounds[i] if i > 0 else first
        seg_end = bounds[i + 1] if i + 1 < len(segs) else last
        drop = max(0.0, lags[i - 1] - lags[i]) if i > 0 else 0.0
        prev_start = (bounds[i - 1] if i > 1 else first) if i > 0 else first
        prev_len = max(seg_start - prev_start, 1e-6)
        if drop > 0.5 * prev_len + 2.0:
            problems.append(f"break at {seg_start:.1f} s would delete {drop:.1f} s of chart, more than half "
                            f"of the preceding segment: repeated material matched elsewhere?")
        if sg["S_local"] < 0.5 * segs[0]["S_local"]:
            problems.append(f"segment {i} matches weakly (S {sg['S_local']:.2f})")
        seg_out.append({"from_s": round(seg_start, 3), "to_s": round(seg_end, 3), "lag_s": lags[i],
                        "S_local": sg["S_local"], "windows": sg["w1"] - sg["w0"],
                        "deleted_chart_s": round(drop, 2)})
    end_audio = max(nt[1] for nt in shifted)
    if end_audio > au.n * HOP + 1.0:
        problems.append(f"chart would end at {end_audio:.1f} s, after the audio ({au.n * HOP:.1f} s)")
    return {"segments": seg_out, "S": sc["S"], "deleted_notes": len(deleted),
            "deleted_text": "".join(d[6] for d in deleted)[:200], "problems": problems,
            "plausible": not problems}


def warp_model(chart, notes, path, g_lag, au, phase, bias):
    """Per-line re-timing: each lyric line is shifted by the smoothed local offset at its
    centre, rounded to whole beats (works in any UltraStar player, no BPM changes needed).
    Only windows with confidence >= 0.1 and within 1.5 s of the global lag are trusted."""
    from scipy.ndimage import median_filter
    t = np.array(path["centers"])
    lag = np.array(path["lags"])
    ok = (np.array(path["conf"]) >= 0.1) & (np.abs(lag - g_lag) < 1.5)
    if ok.sum() < 5:
        return None
    t, lag = t[ok], median_filter(lag[ok], size=5, mode="nearest")
    starts = sorted(set([0] + [i for i in chart.line_starts if 0 < i < len(notes)]))
    bounds = starts + [len(notes)]
    b = chart.beat_s
    shifts = []
    out = list(notes)
    for i0, i1 in zip(bounds[:-1], bounds[1:]):
        if i0 >= i1:
            continue
        mid = 0.5 * (notes[i0][0] + max(n[1] for n in notes[i0:i1]))
        l_raw = float(np.interp(mid, t, lag))
        shifts.append((i0, int(round((l_raw - bias) / b))))       # proposal (bias removed)
        k = int(round(l_raw / b))                                  # scored like the other models (raw lag)
        for j in range(i0, i1):
            n = notes[j]
            out[j] = (n[0] + k * b, n[1] + k * b) + tuple(n[2:])
    sc, _ = score_notes(out, au, phase)
    ks = [k for _, k in shifts]
    return {"S": sc["S"], "line_shifts_beats": shifts, "min_shift_ms": min(ks) * b * 1000,
            "max_shift_ms": max(ks) * b * 1000, "beat_ms": b * 1000}


def model_lag_at(res, chart, t):
    """Lag predicted at chart time t by the best smooth model (tempo if it is the verdict)."""
    tm = res["tempo"]
    return tm["lag_s"] + (t - chart.gap_ms / 1000) * (tm["scale"] - 1)


def path_residuals(res, chart):
    p = res.get("path")
    if not p:
        return None
    t = np.array(p["centers"])
    lag = np.array(p["lags"])
    conf = np.array(p["conf"])
    ok = conf >= 0.1
    if res.get("steps") and res["steps"]["plausible"]:
        segs = res["steps"]["segments"]
        pred = np.array([next(s["lag_s"] for s in reversed(segs) if ti >= s["from_s"] or s is segs[0])
                         for ti in t])
    else:
        pred = np.array([model_lag_at(res, chart, ti) for ti in t])
    r = np.abs(lag - pred)[ok]
    if len(r) == 0:
        return None
    near = r[r < 3.0]
    return {"n_windows": int(ok.sum()), "n_total": len(t), "median_ms": float(np.median(r) * 1000),
            "p90_near_ms": float(np.percentile(near, 90) * 1000) if len(near) else None,
            "frac_over_150ms": float(np.mean(r > 0.15)), "frac_far_3s": float(np.mean(r >= 3.0)),
            "far_at_s": [round(float(x), 1) for x in t[ok][r >= 3.0]],
            "frac_low_conf": float(1 - ok.mean())}


def warp_proposal(res):
    w = res.get("warp")
    if not w or w["S"] <= max(res["offset"]["S"], res["tempo"]["S"]):
        return None
    return {"retime_lines": w["line_shifts_beats"], "S_after": round(w["S"], 4),
            "shift_range_ms": [round(w["min_shift_ms"]), round(w["max_shift_ms"])]}


def decide(res, chart):
    T = THRESH
    S0 = res["score_original"]["S"]
    S1 = res["offset"]["S"]
    S2 = res["tempo"]["S"]
    st = res["steps"]
    S3 = st["S"] if st else None
    best = max(S0, S1, S2, S3 if S3 is not None else -1)
    bias = T["bias_s"]
    lag = res["offset"]["lag_s"] - bias
    v = {"scores": {"original": S0, "offset": S1, "tempo": S2, "steps": S3}}
    beat_s = chart.beat_s
    pr = res.get("path_residual") or {}
    sm = max(S1, S2)
    coh = res.get("coherence", 0.0)
    if sm < T["match_min"] or (sm < T["match_weak"] and coh < 0.7):
        v.update(cls="no_match", confidence=round(float(min(1, 0.5 + (T["match_weak"] - sm) / 0.1)), 2),
                 reason=f"best similarity {sm:.3f} (wrong-audio pairs reach up to ~0.24), local path coherence "
                        f"{coh:.2f}: the chart does not credibly match this audio (other song, live version, "
                        f"instrumental or vocals not detectable)")
        return v
    smooth_best = max(S1, S2)
    if st and S3 - smooth_best >= T["step_gain"]:
        segs = st["segments"]
        if st["plausible"]:
            fixes = []
            base = segs[0]["lag_s"]
            for i in range(1, len(segs)):
                d = segs[i]["lag_s"] - base
                beats = round(d / beat_s)
                fixes.append({"from_chart_s": segs[i]["from_s"],
                              "from_beat": int(round((segs[i]["from_s"] - chart.gap_ms / 1000) / beat_s)),
                              "shift_s": round(d, 3), "shift_beats": beats,
                              "rounding_residual_ms": round((d - beats * beat_s) * 1000, 1),
                              "delete_chart_s": segs[i]["deleted_chart_s"]})
            desc = "; ".join(
                (f"at chart {f['from_chart_s']:.1f} s the audio "
                 + (f"has {f['shift_s']:.1f} s extra" if f["shift_s"] > 0 else
                    f"lacks {-f['shift_s']:.1f} s of the chart"))
                for f in fixes)
            v.update(cls="step", confidence=round(float(min(1, (S3 - smooth_best) / (3 * T["step_gain"]))), 2),
                     proposal={"new_gap_ms": round(chart.gap_ms + (base - bias) * 1000), "beat_shifts": fixes,
                               "deleted_notes": st["deleted_notes"], "deleted_text": st["deleted_text"]},
                     reason=f"{desc}; piecewise gain {S3 - smooth_best:+.3f}")
            return v
        v.update(cls="structure", confidence=round(float(min(1, (S3 - smooth_best) / (3 * T["step_gain"]))), 2),
                 reason="alignment breaks at chart " + ", ".join(f"{s['from_s']:.1f} s" for s in segs[1:])
                        + " but no consistent cut/insert explains it: " + "; ".join(st["problems"][:3]))
        return v
    drift = res["tempo"]["drift_over_span_s"]
    is_drift = abs(drift) >= T["drift_min_s"] and S2 - S1 >= T["drift_gain"]
    w = res.get("warp")
    warp_gain = (w["S"] - max(S1, S2)) if w else 0.0
    if pr and pr["n_windows"] >= 10 and (pr["frac_over_150ms"] > 0.2 or
                                         (warp_gain >= T["warp_gain"] and (pr["p90_near_ms"] or 0) >= 150)):
        far = (f"; {pr['frac_far_3s'] * 100:.0f}% of windows match > 3 s away (chart sections without "
               f"counterpart, near chart {pr['far_at_s'][0]:.0f}-{pr['far_at_s'][-1]:.0f} s)") if pr["far_at_s"] else ""
        v.update(cls="irregular", confidence=round(float(min(1, pr["frac_over_150ms"] / 0.4 + 0.2)), 2),
                 reason=f"local offset wanders: {pr['frac_over_150ms'] * 100:.0f}% of windows >150 ms from "
                        f"the best smooth model (p90 of near ones {pr['p90_near_ms'] or 0:.0f} ms){far}; "
                        f"no single GAP/BPM fixes it; per-line re-timing gains {warp_gain:+.3f}",
                 proposal=warp_proposal(res))
        return v
    if is_drift:
        v.update(cls="drift", confidence=round(float(min(1, (S2 - S1) / (3 * T["drift_gain"]))), 2),
                 proposal={"new_bpm": round(res["tempo"]["new_bpm"], 3),
                           "new_gap_ms": round(res["tempo"]["new_gap_ms"] - bias * 1000)},
                 reason=f"tempo x{res['tempo']['scale']:.5f} drifts {drift * 1000:+.0f} ms over the song, "
                        f"gain {S2 - S1:+.3f}")
        return v
    if abs(lag) >= T["offset_min_s"]:
        v.update(cls="offset", confidence=round(float(min(1, (abs(lag) - T["offset_min_s"]) / 0.06 + 0.3)), 2),
                 proposal={"new_gap_ms": round(chart.gap_ms + lag * 1000)},
                 reason=f"chart {'early' if lag > 0 else 'late'} by {abs(lag) * 1000:.0f} ms "
                        f"(raw lag {res['offset']['lag_s'] * 1000:+.0f} ms minus bias {bias * 1000:.0f}; "
                        f"edges: onset {res['edges']['onset_ms']:+.0f}, end {res['edges']['end_ms']:+.0f} ms; "
                        f"S {S0:.3f} -> {S1:.3f})")
        return v
    v.update(cls="aligned", confidence=round(float(min(1, 0.5 + (best - T["match_min"]) / 0.2)), 2),
             reason=f"offset {lag * 1000:+.0f} ms (bias-corrected), drift {drift * 1000:+.0f} ms")
    return v
