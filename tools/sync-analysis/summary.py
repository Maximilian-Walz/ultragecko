"""Markdown summary of all results, flagged songs grouped by class, most confident first.

  python3 summary.py [--all]                                    (--all also lists 'aligned' songs)
  python3 summary.py --data .data/sync-analysis-library         (merged library; also lists failures)
  python3 summary.py --data ... --compact     (one table: chart, class, confidence, magnitude; then failures)
"""
import argparse
import json
import os
from collections import Counter

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ORDER = ["no_match", "structure", "step", "irregular", "drift", "offset", "aligned"]


def walk_json(d):
    for dp, dns, fns in os.walk(d):
        dns.sort()
        for f in sorted(fns):
            if f.endswith(".json") and not f.startswith("."):
                yield os.path.join(dp, f)


def fix_text(a, p):
    if p and "new_bpm" in p:
        return f"BPM {a['bpm']} → {p['new_bpm']}, GAP {a['gap_ms']:.0f} → {p['new_gap_ms']}"
    if p and "beat_shifts" in p:
        return f"GAP {a['gap_ms']:.0f} → {p['new_gap_ms']}; " + "; ".join(
            f"from beat {b['from_beat']}: {b['shift_beats']:+d} beats ({b['shift_s']:+.2f} s"
            + (f", residual {b['rounding_residual_ms']:+.0f} ms" if abs(b['rounding_residual_ms']) >= 20 else "")
            + (f", drop {p['deleted_notes']} notes" if b['delete_chart_s'] > 0 else "") + ")"
            for b in p["beat_shifts"])
    if p and "retime_lines" in p:
        return (f"re-time {len(p['retime_lines'])} lines individually (shifts "
                f"{p['shift_range_ms'][0]:+d}..{p['shift_range_ms'][1]:+d} ms, S → {p['S_after']:.3f})")
    if p:
        return f"GAP {a['gap_ms']:.0f} → {p['new_gap_ms']} ms"
    return "manual"


def magnitude(r):
    """Short size of the problem, per class."""
    an, v = r["analysis"], r["analysis"]["verdict"]
    cls, p = v["cls"], v.get("proposal")
    if cls == "offset":
        ms = an["offset"]["bias_corrected_s"] * 1000
        return f"{abs(ms):.0f} ms ({'chart early' if ms > 0 else 'chart late'})"
    if cls == "drift":
        return f"{an['tempo']['drift_over_span_s'] * 1000:+.0f} ms over the song (BPM x{an['tempo']['scale']:.5f})"
    if cls == "step" and p:
        return ", ".join(f"{b['shift_s']:+.1f} s @ {b['from_chart_s']:.0f} s" for b in p["beat_shifts"])
    if cls == "irregular":
        rng = p.get("shift_range_ms") if isinstance(p, dict) else None
        return f"line shifts {rng[0]:+d}..{rng[1]:+d} ms" if rng else "wanders; no fix"
    if cls == "no_match":
        return f"best S {max(x for x in v['scores'].values() if x is not None):.2f}"
    if cls == "structure":
        return (v.get("reason") or "").split(" but ")[0].replace("alignment breaks", "breaks")
    return ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.join(ROOT, ".data", "sync-analysis"))
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--compact", action="store_true")
    a = ap.parse_args()
    rdir = os.path.join(a.data, "results")
    edir = os.path.join(a.data, "errors")
    rows = [json.load(open(p)) for p in walk_json(rdir)]
    done = set(r.get("key") or r["song"] for r in rows)
    errs = [e for e in (json.load(open(p)) for p in walk_json(edir)) if e["key"] not in done]

    cnt = Counter(r["analysis"]["verdict"]["cls"] for r in rows)
    print(f"{len(rows)} charts: " + ", ".join(f"{k} {cnt[k]}" for k in ORDER if cnt[k])
          + (f"; {len(errs)} failed" if errs else ""))
    if a.compact:
        sel = [r for r in rows if a.all or r["analysis"]["verdict"]["cls"] != "aligned"]
        sel.sort(key=lambda r: (ORDER.index(r["analysis"]["verdict"]["cls"]),
                                -(r["analysis"]["verdict"].get("confidence") or 0), r.get("key") or r["song"]))
        print("\n| Chart | Class | Conf. | Magnitude |\n| --- | --- | ---: | --- |")
        for r in sel:
            v = r["analysis"]["verdict"]
            name = (r.get("key") or r["song"]).replace("|", "/")
            print(f"| {name}{' (duet)' if r.get('duet') else ''} | {v['cls']} | {v.get('confidence')} | {magnitude(r)} |")
    for cls in ORDER if not a.compact else []:
        if cls == "aligned" and not a.all:
            continue
        sel = [r for r in rows if r["analysis"]["verdict"]["cls"] == cls]
        if not sel:
            continue
        sel.sort(key=lambda r: -(r["analysis"]["verdict"].get("confidence") or 0))
        print(f"\n### {cls} ({len(sel)})\n")
        print("| Song | Conf. | Evidence | Proposed fix |")
        print("| --- | ---: | --- | --- |")
        for r in sel:
            an = r["analysis"]
            v = an["verdict"]
            last = max(n[1] for n in r["ui"]["notes"])
            extra = ""
            if last > r["audio_duration_s"] + 0.5:
                extra = f" Chart notes run {last - r['audio_duration_s']:.1f} s past the end of the audio."
            if r.get("duet"):
                extra += " (duet, players merged)"
            reason = (v.get("reason") or "").replace("|", "/")
            name = r.get("key") or r["song"]
            print(f"| {name} | {v.get('confidence')} | {reason}{extra} | {fix_text(an, v.get('proposal'))} |")
    if errs:
        print(f"\n### failed ({len(errs)})\n")
        print("| Chart | Stage | Error |")
        print("| --- | --- | --- |")
        for e in sorted(errs, key=lambda e: e["key"]):
            print(f"| {e['key']} | {e['stage']} | {e['error'].replace('|', '/')} |")


if __name__ == "__main__":
    main()
