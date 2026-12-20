"""Cheap, dependency-free sanity check: chart span vs. audio duration.

Flags charts whose notes run past the end of the audio (impossible if the
chart matches the file) and charts that end far before the audio ends.
This catches only gross mismatches; it is NOT the sync analysis.

Usage: python3 span_check.py [songs_dir] [out_json]
Read-only on songs_dir.
"""
import json
import os
import subprocess
import sys

from chart import parse, find_chart, audio_path

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
songs = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "songs")
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, ".data", "sync-analysis", "span_check.json")


def duration(p):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "default=nw=1:nk=1", p], capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


rows = []
for name in sorted(os.listdir(songs)):
    d = os.path.join(songs, name)
    if not os.path.isdir(d):
        continue
    cp = find_chart(d)
    if not cp:
        rows.append({"song": name, "error": "no single .txt"})
        continue
    c = parse(cp)
    ap = audio_path(c)
    dur = duration(ap) if ap else None
    first, last = c.span_s()
    rows.append({
        "song": name, "bpm": c.bpm, "gap_ms": c.gap_ms, "encoding": c.encoding,
        "relative": c.relative, "duet": c.duet, "notes": len(c.notes),
        "kinds": {k: sum(1 for n in c.notes if n.kind == k) for k in ":*FRG"},
        "warnings": c.warnings[:5], "audio": os.path.basename(ap) if ap else None,
        "audio_s": dur, "first_note_s": first, "last_note_end_s": last,
        "tail_s": (dur - last) if (dur and last is not None) else None,
    })

os.makedirs(os.path.dirname(out), exist_ok=True)
json.dump(rows, open(out, "w"), indent=1, ensure_ascii=False)

print(f"{len(rows)} songs -> {out}")
bad = [r for r in rows if "error" in r or not r.get("audio") or not r.get("bpm") or r.get("warnings")]
for r in bad:
    print("PARSE/AUDIO ISSUE:", r["song"], r.get("error"), r.get("warnings"), r.get("audio"))
print("\nNotes extend past end of audio (tail < 0):")
for r in sorted((r for r in rows if r.get("tail_s") is not None and r["tail_s"] < 0), key=lambda r: r["tail_s"]):
    print(f"  {r['tail_s']:8.1f} s  {r['song']}  (audio {r['audio_s']:.1f} s, last note {r['last_note_end_s']:.1f} s)")
print("\nAudio continues > 60 s after last note:")
for r in sorted((r for r in rows if r.get("tail_s") is not None and r["tail_s"] > 60), key=lambda r: -r["tail_s"]):
    print(f"  {r['tail_s']:8.1f} s  {r['song']}  (audio {r['audio_s']:.1f} s, last note {r['last_note_end_s']:.1f} s)")
print("\nFirst note before 0 s or very late (> 60 s):")
for r in rows:
    f = r.get("first_note_s")
    if f is not None and (f < 0 or f > 60):
        print(f"  {f:8.1f} s  {r['song']}")
print("\nrelative:", [r["song"] for r in rows if r.get("relative")],
      "duet:", [r["song"] for r in rows if r.get("duet")],
      "cp1252:", sum(1 for r in rows if r.get("encoding") == "cp1252"))
