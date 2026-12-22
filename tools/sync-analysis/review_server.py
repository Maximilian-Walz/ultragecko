"""Listening-review tool for the sync analysis (stdlib only).

  python3 tools/sync-analysis/review_server.py [--port 8765] [--controls 6]
  then open http://127.0.0.1:8765/

  # results of the merged library (separate data folder, so separate review.json):
  python3 tools/sync-analysis/review_server.py --data .data/sync-analysis-library --library library --port 8766

Binds 127.0.0.1 only. Serves song audio read-only from songs/ (HTTP Range supported),
stems and analysis results from .data/sync-analysis/, and writes the reviewer's verdicts
to .data/sync-analysis/review.json. Nothing under songs/ is ever opened for writing.

Review set = every song the analyser flags (not 'aligned'), structural problems first, then by
confidence, plus a few
songs it considers well aligned ("controls"), shuffled in. Controls get a sham proposal
(GAP shifted by 60-120 ms) so the reviewer's "proposed is better" rate on them measures how
reliably small shifts can be judged by ear. The UI hides the analysis until the reviewer has
answered (or presses I, which is recorded as 'peeked'), then reveals it, including whether
the item was a control.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import random
import re
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from urllib.parse import unquote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from localguard import GuardedHandler, note_text  # noqa: E402
ROOT = os.path.dirname(os.path.dirname(HERE))
DATA = os.path.join(ROOT, ".data", "sync-analysis")
RESULTS = os.path.join(DATA, "results")
REVIEW = os.path.join(DATA, "review.json")
FIRST: list = []
FIRST_N = 12
SONGS = os.path.realpath(os.path.join(ROOT, "songs"))   # audio is only served from below this folder
STEMS_ROOT = os.path.realpath(os.path.join(ROOT, ".data"))  # stems only from below this one
LOCK = threading.Lock()
ITEMS: list[dict] = []


def sham_shift_s(song: str) -> float:
    h = int(hashlib.sha1(song.encode()).hexdigest(), 16)
    mag = 0.06 + (h % 61) / 1000.0           # 60..120 ms
    return mag if (h >> 8) % 2 else -mag


def build_items(n_controls: int) -> list[dict]:
    """Items are keyed by the result file's path below results/ without '.json': the song folder
    for the old flat layout, 'Folder/Chart name' when results are nested per chart."""
    flagged, aligned = [], []
    for dp, dns, fns in os.walk(RESULTS):
        dns.sort()
        for f in sorted(fns):
            if not f.endswith(".json") or f.startswith("."):
                continue
            key = os.path.relpath(os.path.join(dp, f), RESULTS)[: -len(".json")]
            r = json.load(open(os.path.join(dp, f)))
            v = r["analysis"]["verdict"]
            if v["cls"] == "aligned":
                aligned.append((r["analysis"]["offset"]["S"], key))
            else:
                flagged.append((v.get("confidence") or 0, key, v["cls"]))
    prio = {"structure": 0, "step": 1, "no_match": 2, "irregular": 3, "drift": 4, "offset": 5}
    flagged.sort(key=lambda x: (prio.get(x[2], 9), -x[0]))
    aligned.sort(key=lambda x: -x[0])
    controls = [s for _, s in aligned[:n_controls]]
    if FIRST:
        # Calibration sessions: put a spread of the given classes first (evenly sampled over
        # confidence, classes interleaved, already-reviewed songs skipped), then everything else.
        done = set(load_reviews())
        picks = []
        for c in FIRST:
            pool = [x for x in flagged if x[2] == c and x[1] not in done]
            n = min(len(pool), FIRST_N)
            picks.append([pool[round(i * (len(pool) - 1) / max(1, n - 1))] for i in range(n)] if n else [])
        front = [x for tup in zip(*[p + [None] * (FIRST_N - len(p)) for p in picks]) for x in tup if x]
        seen = set()
        front = [x for x in front if not (x[1] in seen or seen.add(x[1]))]
        flagged = front + [x for x in flagged if x[1] not in seen]
    items = [{"song": s, "control": False} for _, s, _ in flagged]
    rng = random.Random(42)
    for s in controls:   # spread controls over the first ~36 items (never first) so a short session meets them all
        items.insert(rng.randint(1, max(1, min(len(items), 30))), {"song": s, "control": True})
    for i, it in enumerate(items):
        it["id"] = i
    return items


def load_reviews() -> dict:
    if os.path.exists(REVIEW):
        return json.load(open(REVIEW))
    return {}


def load_result(it: dict) -> dict:
    return json.load(open(os.path.join(RESULTS, it["song"] + ".json")))


def item_payload(it: dict) -> dict:
    r = load_result(it)
    a = r["analysis"]
    ui = r["ui"]
    v = a["verdict"]
    notes = ui["notes"]
    proposed = ui.get("proposed")
    reveal = {"cls": v["cls"], "confidence": v.get("confidence"), "reason": v.get("reason"),
              "proposal": v.get("proposal"), "scores": v.get("scores"),
              "edges": a.get("edges"), "transpose": a.get("transpose_semitones"),
              "offset_ms": round(a["offset"]["lag_s"] * 1000), "control": it["control"]}
    if it["control"]:
        sh = sham_shift_s(it["song"])
        proposed = [[n[0] + sh, n[1] + sh] for n in notes]
        reveal["sham_shift_ms"] = round(sh * 1000)
        reveal["note"] = (f"CONTROL: the analyser considers this chart aligned. The 'proposed' timing "
                          f"was a deliberate {sh * 1000:+.0f} ms shift.")
    first = notes[0][0] if notes else 0
    last = max(n[1] for n in notes) if notes else 0
    sections = [{"key": "start", "label": "Start", "t": max(0, first - 2)},
                {"key": "middle", "label": "Middle", "t": max(0, (first + last) / 2 - 5)},
                {"key": "end", "label": "End", "t": max(0, last - 15)}]
    st = a.get("steps")
    if st and not it["control"]:
        for sg in st["segments"][1:]:
            sections.append({"key": "step", "label": f"Break @ {sg['from_s']:.0f}s",
                             "t": max(0, sg["from_s"] - 8)})
    path = a.get("path") or {}
    has_stems = os.path.exists(os.path.join(ROOT, r["stems"], "vocals.opus"))
    return {
        "id": it["id"], "song": it["song"], "duration": r["audio_duration_s"],
        "notes": notes, "proposed": proposed, "line_starts": ui.get("line_starts", []),
        "pitch": ui["pitch"], "pitch_hop_s": ui["pitch_hop_s"],
        "transpose": a.get("transpose_semitones", 0),
        "path": {"t": path.get("centers", []), "lag": path.get("lags", []), "conf": path.get("conf", [])},
        "bias_s": a["offset"]["lag_s"] - a["offset"].get("bias_corrected_s", a["offset"]["lag_s"]),
        "sections": sections, "has_stems": has_stems, "has_proposal": proposed is not None,
        "reveal": reveal,
    }


def safe_song_audio(it: dict) -> str | None:
    r = load_result(it)
    p = os.path.realpath(os.path.join(ROOT, r["audio"]))
    return p if p.startswith(SONGS + os.sep) and os.path.isfile(p) else None


def stem_path(it: dict, which: str) -> str | None:
    r = load_result(it)
    p = os.path.realpath(os.path.join(ROOT, r["stems"], which + ".opus"))
    return p if p.startswith(STEMS_ROOT + os.sep) and os.path.isfile(p) else None


class H(GuardedHandler):
    server_version = "sync-review/0.1"

    def log_message(self, fmt, *args):
        if "--verbose" in sys.argv:
            super().log_message(fmt, *args)

    def send_json(self, obj, code=200):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b)

    def send_file(self, path, ctype=None):
        size = os.path.getsize(path)
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        code = 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
            if not m or not (m.group(1) or m.group(2)):
                self.send_error(416)
                return
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            else:  # suffix range
                start = max(0, size - int(m.group(2)))
            end = min(end, size - 1)
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            code = 206
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with open(path, "rb") as f:   # read-only
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 16, left))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
                left -= len(chunk)

    def item(self, sid):
        try:
            return ITEMS[int(sid)] if int(sid) >= 0 else None
        except (ValueError, IndexError, TypeError):
            return None

    def do_GET(self):
        u = urlparse(self.path)
        parts = [unquote(p) for p in u.path.split("/") if p]
        if not parts:
            return self.send_file(os.path.join(HERE, "review.html"), "text/html; charset=utf-8")
        if parts == ["api", "items"]:
            rv = load_reviews()
            return self.send_json([{"id": it["id"], "song": it["song"],
                                    "answer": rv.get(it["song"], {}).get("choice")} for it in ITEMS])
        if len(parts) == 3 and parts[:2] == ["api", "item"]:
            it = self.item(parts[2])
            if not it:
                return self.send_error(404)
            p = item_payload(it)
            p["review"] = load_reviews().get(it["song"])
            return self.send_json(p)
        if len(parts) == 3 and parts[0] == "media":
            it = self.item(parts[1])
            if not it:
                return self.send_error(404)
            if parts[2] == "mix":
                p = safe_song_audio(it)
            elif parts[2] in ("vocals", "instrumental"):
                p = stem_path(it, parts[2])
            else:
                p = None
            if not p:
                return self.send_error(404)
            return self.send_file(p, "audio/ogg" if p.endswith(".opus") else None)
        self.send_error(404)

    def do_POST(self):
        if urlparse(self.path).path != "/api/review":
            return self.send_error(404)
        n = int(self.headers.get("Content-Length", 0))
        if n > 1 << 16:
            return self.send_error(413)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self.send_error(400)
        if not isinstance(body, dict):
            return self.send_error(400)
        it = self.item(body.get("id"))
        if not it or body.get("choice") not in ("original_ok", "proposed_better", "both_wrong", "unsure"):
            return self.send_error(400)
        if not note_text(body.get("note", "")) or not isinstance(body.get("listened", {}), dict):
            return self.send_error(400, "note must be text without control characters; listened an object")
        r = load_result(it)
        v = r["analysis"]["verdict"]
        entry = {"choice": body["choice"], "note": str(body.get("note", ""))[:2000],
                 "peeked": bool(body.get("peeked")), "listened": body.get("listened", {}),
                 "control": it["control"], "analyser_cls": v["cls"],
                 "analyser_confidence": v.get("confidence"), "analyser_proposal": v.get("proposal"),
                 "sham_shift_ms": round(sham_shift_s(it["song"]) * 1000) if it["control"] else None,
                 "time": time.strftime("%Y-%m-%dT%H:%M:%S")}
        with LOCK:
            rv = load_reviews()
            rv[it["song"]] = entry
            os.makedirs(DATA, exist_ok=True)
            tmp = REVIEW + ".tmp"
            with open(tmp, "w") as f:
                json.dump(rv, f, indent=1, ensure_ascii=False)
            os.replace(tmp, REVIEW)
        self.send_json({"ok": True})


def main():
    global DATA, RESULTS, REVIEW, SONGS, FIRST, FIRST_N
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--controls", type=int, default=6)
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--first", default="", help="comma-separated classes to review first, e.g. drift,offset,no_match")
    ap.add_argument("--first-n", type=int, default=12, help="songs per --first class at the front")
    ap.add_argument("--data", default=DATA,
                    help="analysis folder with results/ (review.json is written there); default .data/sync-analysis")
    ap.add_argument("--library", default=SONGS, help="song folders the results refer to; default songs/")
    a = ap.parse_args()
    FIRST = [c.strip() for c in a.first.split(",") if c.strip()]
    FIRST_N = a.first_n
    DATA = os.path.realpath(a.data)
    RESULTS = os.path.join(DATA, "results")
    REVIEW = os.path.join(DATA, "review.json")
    SONGS = os.path.realpath(a.library)
    ITEMS.extend(build_items(a.controls))
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    print(f"{len(ITEMS)} songs to review ({sum(i['control'] for i in ITEMS)} controls). "
          f"Open http://127.0.0.1:{a.port}/  (verdicts -> {REVIEW})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
