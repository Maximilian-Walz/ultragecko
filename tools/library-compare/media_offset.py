"""Time offset between two recordings of the same song, measured in windows (numpy/scipy).

For combining one copy's chart with another copy's audio or video: how far, and how evenly,
is the second recording shifted against the first? Run it with the sync-analysis venv
(numpy, scipy; librosa is not needed):

  tools/sync-analysis/.venv/bin/python tools/library-compare/media_offset.py REF OTHER
      [--win 20] [--hop 10] [--search 90] [--json OUT]
  tools/sync-analysis/.venv/bin/python tools/library-compare/media_offset.py --video REF_VIDEO OTHER_VIDEO

Audio mode (default): REF and OTHER may be audio files or videos with an audio track (the
first audio stream is used). Both are decoded with ffmpeg to mono 22.05 kHz; the feature is
a log-mel spectral flux (onset strength) at 5.8 ms frames, which survives different masters,
bitrates and codecs. First a global lag over the whole song, then one lag per window of REF
(searched over +-SEARCH s, so jumps between windows show different edits), refined to sub-frame
precision with a parabola. Lag convention: an event at time t in REF is at t + lag in OTHER.

Video mode (--video): the same on the picture: a per-frame scene-change signal (mean absolute
difference of consecutive 64x36 grey frames, at 25 fps) of two videos of the same footage.

Output: global lag, per-window lag / peak correlation / peak ratio (best peak over best peak
more than 0.5 s away), a robust linear fit lag(t) = a + b*t over the confident windows
(b != 0: a speed difference; OTHER plays at 1/(1+b) of REF's speed), the residuals, and a
verdict: constant / drift / structure (windows disagree by more than 0.25 s) / unclear.
Nothing is written except --json.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys

import numpy as np
from scipy.signal import fftconvolve, get_window

SR = 22050
HOP = 128                     # 5.8 ms
NFFT = 1024
NMEL = 64
VID_FPS = 25.0


def decode_audio(path: str) -> np.ndarray:
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-map", "0:a:0", "-ac", "1",
           "-ar", str(SR), "-f", "f32le", "-"]
    raw = subprocess.run(cmd, check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32).astype(np.float64)


def mel_fb(sr: int, nfft: int, nmel: int) -> np.ndarray:
    def hz2mel(f):
        return 2595 * np.log10(1 + f / 700)

    def mel2hz(m):
        return 700 * (10 ** (m / 2595) - 1)
    pts = mel2hz(np.linspace(hz2mel(40), hz2mel(sr / 2 * 0.95), nmel + 2))
    bins = np.fft.rfftfreq(nfft, 1 / sr)
    fb = np.zeros((nmel, len(bins)))
    for i in range(nmel):
        lo, c, hi = pts[i], pts[i + 1], pts[i + 2]
        fb[i] = np.clip(np.minimum((bins - lo) / (c - lo), (hi - bins) / (hi - c)), 0, None)
    return fb


def onset_env(y: np.ndarray) -> np.ndarray:
    """Log-mel spectral flux, one value per HOP samples (frame i centred at i*HOP)."""
    win = get_window("hann", NFFT)
    pad = np.pad(y, (NFFT // 2, NFFT // 2))
    n = 1 + (len(pad) - NFFT) // HOP
    fb = mel_fb(SR, NFFT, NMEL)
    out = np.empty(n)
    prev = None
    step = 4096
    for s in range(0, n, step):
        idx = np.arange(s, min(n, s + step))[:, None] * HOP + np.arange(NFFT)[None, :]
        spec = np.abs(np.fft.rfft(pad[idx] * win, axis=1)) ** 2
        lm = np.log1p(spec @ fb.T * 1e3)
        if prev is None:
            prev = lm[:1]
        d = np.diff(np.vstack([prev, lm]), axis=0)
        out[s:s + len(lm)] = np.maximum(d, 0).mean(axis=1)
        prev = lm[-1:]
    # remove slow loudness trends, keep transients
    k = int(0.5 / (HOP / SR))
    trend = np.convolve(out, np.ones(k) / k, mode="same")
    return out - trend


def video_env(path: str) -> np.ndarray:
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-map", "0:v:0", "-vf",
           f"fps={VID_FPS},scale=64:36,format=gray", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, check=True, capture_output=True).stdout
    fr = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 36 * 64).astype(np.float64)
    d = np.abs(np.diff(fr, axis=0)).mean(axis=1)
    return np.concatenate([[0.0], d])


def norm_xcorr(seg: np.ndarray, ref: np.ndarray) -> np.ndarray:
    """Pearson correlation of seg against every position of ref (valid mode)."""
    m = len(seg)
    seg = (seg - seg.mean()) / (seg.std() * m + 1e-12)
    num = fftconvolve(ref, seg[::-1], mode="valid")
    c1 = np.concatenate([[0], np.cumsum(ref)])
    c2 = np.concatenate([[0], np.cumsum(ref * ref)])
    s1 = c1[m:] - c1[:-m]
    s2 = c2[m:] - c2[:-m]
    sd = np.sqrt(np.maximum(s2 / m - (s1 / m) ** 2, 1e-18))
    return num / sd


def parabolic(y: np.ndarray, i: int) -> float:
    if 0 < i < len(y) - 1:
        a, b, c = y[i - 1], y[i], y[i + 1]
        den = a - 2 * b + c
        if den != 0:
            return i + 0.5 * (a - c) / den
    return float(i)


def best_lag(seg, other, seg_start, dt, lo_s, hi_s, excl_s=0.5):
    """Lag (s) of seg (starting at frame seg_start of ref) within other, searched in [lo, hi]."""
    lo = seg_start + int(np.floor(lo_s / dt))
    hi = seg_start + int(np.ceil(hi_s / dt))
    lo_c, hi_c = max(0, lo), min(len(other) - len(seg), hi)
    if hi_c <= lo_c:
        return None
    cc = norm_xcorr(seg, other[lo_c:hi_c + len(seg)])
    i = int(np.argmax(cc))
    x = parabolic(cc, i)
    ex = int(excl_s / dt)
    mask = np.ones(len(cc), bool)
    mask[max(0, i - ex):i + ex + 1] = False
    second = float(cc[mask].max()) if mask.any() else 0.0
    lag = (lo_c + x - seg_start) * dt
    return {"lag_s": float(lag), "peak": float(cc[i]), "second": second,
            "ratio": float(cc[i] / second) if second > 0 else float("inf")}


def warp(env: np.ndarray, scale: float) -> np.ndarray:
    """env resampled so that frame i of the result is env at time scale * i (linear interpolation)."""
    if scale == 1.0:
        return env
    n = int(len(env) / scale)
    return np.interp(np.arange(n) * scale, np.arange(len(env)), env)


def analyse(ref: np.ndarray, other: np.ndarray, dt: float, win_s: float, hop_s: float,
            search_s: float) -> dict:
    n_ref = len(ref) * dt
    g = best_lag(ref, other, 0, dt, -min(search_s, n_ref), min(search_s, len(other) * dt)) \
        if len(ref) <= len(other) else None
    if g is None:   # ref longer than other: correlate other against ref and flip the sign
        g2 = best_lag(other, ref, 0, dt, -search_s, search_s)
        g = dict(g2, lag_s=-g2["lag_s"]) if g2 else None
    wins = []
    w = int(win_s / dt)
    t = 0.0
    while t + win_s <= n_ref + 1e-9 and win_s < n_ref:
        s = int(t / dt)
        seg = ref[s:s + w]
        if seg.std() > 0:
            r = best_lag(seg, other, s, dt, -search_s, search_s)
            if r:
                r["t_s"] = t + win_s / 2
                wins.append(r)
        t += hop_s
    res = {"ref_len_s": n_ref, "other_len_s": len(other) * dt, "global": g, "windows": wins}
    conf = [x for x in wins if x["ratio"] >= 1.15 and x["peak"] >= 0.15]
    res["n_confident"] = len(conf)
    if len(conf) >= 3:
        lags = np.array([x["lag_s"] for x in conf])
        ts = np.array([x["t_s"] for x in conf])
        med = float(np.median(lags))
        near = np.abs(lags - med) < 0.25
        res["median_lag_s"] = med
        res["frac_near_median"] = float(near.mean())
        b, a = np.polyfit(ts[near], lags[near], 1) if near.sum() >= 3 else (0.0, med)
        resid = lags[near] - (a + b * ts[near])
        res["fit"] = {"a_s": float(a), "b": float(b), "drift_over_ref_s": float(b * n_ref),
                      "resid_rms_ms": float(np.sqrt(np.mean(resid ** 2)) * 1000),
                      "resid_max_ms": float(np.max(np.abs(resid)) * 1000)}
        const_resid = lags[near] - np.median(lags[near])
        res["const"] = {"lag_s": float(np.median(lags[near])),
                        "spread_ms": float((np.percentile(lags[near], 90) - np.percentile(lags[near], 10)) * 1000),
                        "resid_rms_ms": float(np.sqrt(np.mean(const_resid ** 2)) * 1000)}
        if near.mean() < 0.8:
            res["verdict"] = "structure"
        elif abs(b * n_ref) > 0.06 and res["fit"]["resid_rms_ms"] < 0.7 * res["const"]["resid_rms_ms"]:
            res["verdict"] = "drift"
        else:
            res["verdict"] = "constant"
    else:
        res["verdict"] = "unclear"
    return res


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("ref")
    ap.add_argument("other")
    ap.add_argument("--video", action="store_true", help="compare the pictures, not the audio")
    ap.add_argument("--win", type=float, default=20.0)
    ap.add_argument("--hop", type=float, default=10.0)
    ap.add_argument("--search", type=float, default=90.0)
    ap.add_argument("--scale", type=float, default=1.0,
                    help="assume OTHER runs at this speed factor: OTHER time = SCALE * REF time + lag")
    ap.add_argument("--scale-search", metavar="LO:HI:STEP",
                    help="search the speed factor (global correlation per factor), e.g. 0.95:1.05:0.0005")
    ap.add_argument("--json")
    a = ap.parse_args()
    if a.video:
        e1, e2, dt = video_env(a.ref), video_env(a.other), 1 / VID_FPS
    else:
        e1, e2, dt = onset_env(decode_audio(a.ref)), onset_env(decode_audio(a.other)), HOP / SR
    scale = a.scale
    scan = None
    if a.scale_search:
        lo, hi, st = (float(x) for x in a.scale_search.split(":"))
        scan = []
        for sc in np.arange(lo, hi + st / 2, st):
            g = analyse(e1, warp(e2, sc), dt, 1e9, 1e9, a.search)["global"]
            scan.append((float(sc), g["peak"] if g else 0.0))
        scale = max(scan, key=lambda x: x[1])[0]
        print("scale scan, best:", ", ".join(f"{sc:.4f}:{pk:.3f}" for sc, pk in sorted(scan, key=lambda x: -x[1])[:5]))
    res = analyse(e1, warp(e2, scale), dt, a.win, a.hop, a.search)
    if scale != 1.0:
        # lags were measured on OTHER resampled to REF's speed: OTHER time = scale * (t + lag)
        for x in [res["global"], *res["windows"]]:
            if x:
                x["lag_warped_s"] = x["lag_s"]
                x["lag_s"] = (scale - 1) * x.get("t_s", 0.0) + scale * x["lag_s"]
        res["note"] = (f"OTHER resampled by {scale}; lag_s = OTHER time - REF time at the window centre "
                       "(includes the speed term); lag_warped_s = offset at REF speed")
        for k in ("const", "fit"):
            if k in res:
                res[k + "_warped"] = res.pop(k)
    res.update(ref=a.ref, other=a.other, mode="video" if a.video else "audio", scale=scale, scale_scan=scan)
    g = res["global"]
    print(f"ref {res['ref_len_s']:.1f} s, other {res['other_len_s']:.1f} s; global lag "
          + (f"{g['lag_s'] * 1000:+.0f} ms (peak {g['peak']:.2f}, ratio {g['ratio']:.2f})" if g else "n/a"))
    for x in res["windows"]:
        flag = "" if x["ratio"] >= 1.15 and x["peak"] >= 0.15 else "  (weak)"
        print(f"  t {x['t_s']:6.1f} s  lag {x['lag_s'] * 1000:+9.1f} ms"
              + (f" (at REF speed {x['lag_warped_s'] * 1000:+9.1f} ms)" if "lag_warped_s" in x else "")
              + f"  peak {x['peak']:.2f}  ratio {x['ratio']:.2f}{flag}")
    if "fit" in res or "fit_warped" in res:
        f, c = res.get("fit") or res["fit_warped"], res.get("const") or res["const_warped"]
        if scale != 1.0:
            print(f"(at speed factor {scale}: the figures below are offsets after resampling OTHER to REF's speed)")
        print(f"constant: {c['lag_s'] * 1000:+.1f} ms, p10-p90 spread {c['spread_ms']:.0f} ms, rms {c['resid_rms_ms']:.1f} ms; "
              f"{res['frac_near_median'] * 100:.0f}% of {res['n_confident']} confident windows within 250 ms of the median")
        print(f"linear: {f['a_s'] * 1000:+.1f} ms + {f['b'] * 1e6:+.0f} ppm * t (drift {f['drift_over_ref_s'] * 1000:+.0f} ms "
              f"over ref), rms {f['resid_rms_ms']:.1f} ms, max {f['resid_max_ms']:.0f} ms")
    print("verdict:", res["verdict"])
    if a.json:
        with open(a.json, "w") as fh:
            json.dump(res, fh, indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
