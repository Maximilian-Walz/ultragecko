"""Print a result's verdict and local-offset path: python3 show.py "<song folder>" [...]"""
import json
import os
import sys

R = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                 ".data", "sync-analysis", "results")
for s in [x for x in sys.argv[1:] if not x.startswith("-")]:
    r = json.load(open(os.path.join(R, s + ".json")))
    a = r["analysis"]
    v = a["verdict"]
    print(f"== {s}  [{v['cls']} conf {v.get('confidence')}] {v.get('reason')}")
    print("   BPM", a["bpm"], "GAP", a["gap_ms"], "audio", round(r["audio_duration_s"], 1), "s",
          "transpose", a["transpose_semitones"])
    print("   scores", {k: (round(x, 3) if x is not None else None) for k, x in v["scores"].items()})
    print("   offset", round(a["offset"]["lag_s"] * 1000), "ms; tempo x%.5f lag %+d ms drift %+d ms" % (
        a["tempo"]["scale"], a["tempo"]["lag_s"] * 1000, a["tempo"]["drift_over_span_s"] * 1000))
    if v.get("proposal"):
        print("   proposal", json.dumps(v["proposal"]))
    if a.get("steps"):
        for sg in a["steps"]["segments"]:
            print("   seg %7.1f-%7.1f s lag %+8.3f s  S %.3f  (%d win)" % (
                sg["from_s"], sg["to_s"], sg["lag_s"], sg["S_local"], sg["windows"]))
    p = a["path"]
    if p and "-q" not in sys.argv:
        row = []
        for c, l, cf in zip(p["centers"], p["lags"], p["conf"]):
            row.append(f"{c:5.0f}:{l:+6.2f}{'?' if cf < 0.1 else ' '}")
        for i in range(0, len(row), 8):
            print("   " + " ".join(row[i:i + 8]))
