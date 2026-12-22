"""Side-by-side comparison of duplicate songs from a library merge (stdlib only).

  python3 tools/library-compare/compare_server.py [--port 8770] [--focus-origin NAME]
      [--plan-dir DIR] [--library DIR] [--extras DIR]
  then open http://127.0.0.1:8770/

Works on the output of `ultragecko library plan` / `library apply --duplicates` (see README.md).
Binds 127.0.0.1 only. Reads the merge plan (PLAN_DIR/plan.json), serves the copies' media
read-only (HTTP Range supported) from the library and extras folders only, and writes the choices
to PLAN_DIR/compare-choices.json. Nothing under the library or extras folder is ever opened for
writing; applying the choices is a separate step (apply_choices.py).

The list holds every group where the planner chose between different copies. With
--focus-origin NAME it starts with only the groups where a copy from origin NAME lost to a copy
from another origin; the page can still switch to all of them.

With --in-library --library DIR it works without a plan instead: it lists the songs that are in
DIR more than once (same normalised artist and title) to choose which to keep; see
versions_server.py.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(1, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import common as cm  # noqa: E402
from localguard import GuardedHandler, note_text  # noqa: E402

LOCK = threading.Lock()
PLAN: dict = {}
FOCUS: str | None = None
CHOICES = cm.CHOICES
CHOICE_KINDS = ("keep_winner", "use_other", "keep_both")


def load_choices() -> dict:
    if os.path.exists(CHOICES):
        with open(CHOICES, encoding="utf-8") as f:
            return json.load(f)
    return {"plan_id": PLAN.get("id"), "choices": {}}


def focus_lost(g: dict) -> bool:
    return bool(FOCUS) and cm.origin_lost(PLAN, g, FOCUS)


def listed_groups(all_: bool) -> list[dict]:
    if all_ or not FOCUS:
        return cm.quality_groups(PLAN)
    return [g for g in PLAN["groups"] if focus_lost(g)]


def group(gid) -> dict | None:
    try:
        if int(gid) < 0:
            return None
        g = PLAN["groups"][int(gid)]
    except (ValueError, IndexError, TypeError):
        return None
    return g if g["id"] == int(gid) else None


def group_summary(g: dict, ch: dict) -> dict:
    C = PLAN["candidates"]
    w = C[g["winner"]]
    reasons = [f"{C[l['candidate']]['origin']}: {l['reason']}" for l in g["losers"] if l["relation"] != "identical"]
    c = ch.get(str(g["id"]))
    return {"id": g["id"], "name": g["name"], "winner_origin": w["origin"],
            "focus_lost": focus_lost(g), "reasons": reasons,
            "choice": c["choice"] if c else None, "choice_copy": c.get("copy") if c else None}


def media_info(role: str, path: str | None, declared: str | None) -> dict | None:
    if not declared and not path:
        return None
    d = {"declared": declared, "file": os.path.basename(path) if path else None, "found": bool(path)}
    if path:
        d["size"] = os.path.getsize(path)
        if role in ("audio", "video", "vocals", "instrumental"):
            f = cm.ffprobe(path)
            d["facts"] = f
            d["playability"] = (cm.video_playability(f) if role == "video" else cm.audio_playability(f))
            # a video file referenced as audio (mp4 with an audio track) plays through <audio> too
        else:
            d["facts"] = None
    return d


def copy_payload(g: dict, cp: dict, winner_chart_ref: str | None) -> dict:
    C = PLAN["candidates"]
    c = C[cp["candidate"]]
    out = {k: cp[k] for k in ("key", "role", "candidate", "origin", "label", "relation", "reason")}
    out["source_txt"] = cp["source_txt"]
    out["folder"] = cm.display(cp["folder"]) if cp["folder"] else None
    out["quality"] = c["quality"]
    out["variant"] = c["variant"]
    out["encoding"] = c["encoding"]
    if not cp["chart"] or not os.path.isfile(cp["chart"]):
        out["error"] = f"chart not found: {cp['chart']}"
        out["media"] = {}
        return out
    facts = cm.chart_facts(cp["chart"])
    out["chart_file"] = os.path.basename(cp["chart"])
    out["chart"] = facts
    media = {}
    for role in ("audio", "video", "cover", "background"):
        decl = facts["media"].get(role)
        p = cm.resolve(cp["folder"], decl)
        mi = media_info(role, p, decl)
        if mi:
            mi["url"] = f"/media/{g['id']}/{cp['key']}/{role}" if p else None
            media[role] = mi
    out["media"] = media
    a = media.get("audio", {}).get("facts") or {}
    out["audio_len_s"] = a.get("duration_s")
    if cp["role"] == "winner":
        out["fixes"] = (cp["song"] or {}).get("fixes", [])
        out["origins_header"] = facts["origin"]
    elif winner_chart_ref:
        out["diff"] = cm.chart_diff(winner_chart_ref, cp["chart"])
        out["diff"]["against"] = ("winner's source chart" if winner_chart_ref == cp_source_ok(g)
                                  else "winner's chart in library/")
    return out


def cp_source_ok(g: dict) -> str | None:
    p = PLAN["candidates"][g["winner"]]["txt"]
    return p if os.path.isfile(p) else None


def group_payload(g: dict) -> dict:
    cps = cm.copies(PLAN, g)
    # Compare raw against raw where possible: the library chart was rewritten by the planner
    # (origin header, naming, EOL ...), the losers in duplicates/ are bit-for-bit source copies.
    ref = cp_source_ok(g) or (cps[0]["chart"] if cps[0]["chart"] and os.path.isfile(cps[0]["chart"]) else None)
    ch = load_choices()["choices"].get(str(g["id"]))
    return {"id": g["id"], "name": g["name"], "class": g["class"],
            "focus_lost": focus_lost(g),
            "borrowed": g["borrowed"], "not_borrowed": g["not_borrowed"],
            "identical": cm.identical_losers(PLAN, g),
            "copies": [copy_payload(g, cp, ref) for cp in cps],
            "choice": ch}


def media_path(g: dict, key: str, role: str) -> str | None:
    for cp in cm.copies(PLAN, g):
        if cp["key"] != key or not cp["chart"] or not os.path.isfile(cp["chart"]):
            continue
        decl = cm.chart_facts(cp["chart"])["media"].get(role)
        p = cm.resolve(cp["folder"], decl)
        if p and cm.under(p, (cm.LIB, cm.EXTRAS)):
            return os.path.realpath(p)
    return None


class H(GuardedHandler):
    server_version = "library-compare/0.1"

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
        if self.command == "HEAD":
            return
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

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urlparse(self.path)
        parts = [unquote(p) for p in u.path.split("/") if p]
        if not parts:
            return self.send_file(os.path.join(cm.HERE, "compare.html"), "text/html; charset=utf-8")
        if parts == ["api", "groups"]:
            all_ = parse_qs(u.query).get("all", ["0"])[0] == "1"
            ch = load_choices()["choices"]
            gs = listed_groups(all_)
            return self.send_json({"focus": FOCUS, "all": all_ or not FOCUS, "plan_id": PLAN["id"],
                                   "choices_file": cm.display(CHOICES),
                                   "groups": [group_summary(g, ch) for g in gs]})
        if len(parts) == 3 and parts[:2] == ["api", "group"]:
            g = group(parts[2])
            if not g:
                return self.send_error(404)
            return self.send_json(group_payload(g))
        if len(parts) == 4 and parts[0] == "media":
            g = group(parts[1])
            if not g or parts[3] not in ("audio", "video", "cover", "background"):
                return self.send_error(404)
            p = media_path(g, parts[2], parts[3])
            if not p:
                return self.send_error(404)
            ctype = None
            if parts[3] in ("audio", "video"):   # by content, not extension (some '.mp3' are AAC in MP4)
                cont = cm.ffprobe(p).get("container", "").split(",")
                kind = parts[3]
                for names, sub in ((("mp3",), "mpeg"), (("mp4", "mov"), "mp4"), (("ogg",), "ogg"),
                                   (("webm", "matroska"), "webm"), (("flac",), "flac"), (("wav",), "wav")):
                    if any(n in cont for n in names):
                        ctype = f"{kind}/{sub}"
                        break
            return self.send_file(p, ctype)
        self.send_error(404)

    def do_POST(self):
        if urlparse(self.path).path != "/api/choice":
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
        g = group(body.get("group"))
        kind = body.get("choice")
        if not g or kind not in CHOICE_KINDS + ("clear",):
            return self.send_error(400)
        if not note_text(body.get("note", "")):
            return self.send_error(400, "note must be text without control characters")
        cps = cm.copies(PLAN, g)
        entry = None
        if kind != "clear":
            other = None
            if kind in ("use_other", "keep_both"):
                other = next((c for c in cps[1:] if c["key"] == body.get("copy")), None)
                if not other:
                    return self.send_error(400, "copy must name one of the losing copies")
            C = PLAN["candidates"]
            entry = {"group": g["id"], "name": g["name"], "choice": kind,
                     "winner": {"candidate": g["winner"], "origin": C[g["winner"]]["origin"],
                                "folder": cm.display(cps[0]["folder"]) if cps[0]["folder"] else None},
                     "copy": other["key"] if other else None,
                     "other": ({"candidate": other["candidate"], "origin": other["origin"], "label": other["label"],
                                "folder": cm.display(other["folder"]) if other["folder"] else None,
                                "reason_lost": other["reason"]} if other else None),
                     "note": str(body.get("note", ""))[:2000],
                     "time": time.strftime("%Y-%m-%dT%H:%M:%S")}
        with LOCK:
            data = load_choices()
            data["plan_id"] = PLAN["id"]
            data.setdefault("choices", {})
            if entry:
                data["choices"][str(g["id"])] = entry
            else:
                data["choices"].pop(str(g["id"]), None)
            os.makedirs(os.path.dirname(CHOICES), exist_ok=True)
            tmp = CHOICES + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=1, ensure_ascii=False)
            os.replace(tmp, CHOICES)
        self.send_json({"ok": True, "choice": entry})


def main():
    global PLAN, FOCUS, CHOICES
    if "--in-library" in sys.argv[1:]:
        import versions_server   # songs in the library more than once; no merge plan needed
        return versions_server.main()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--focus-origin", metavar="NAME",
                    help="list only the groups where a copy from this origin (a --source ...=NAME of "
                         "`library plan`) lost to another origin's copy; default: every group with a "
                         "quality decision")
    cm.add_location_args(ap)
    ap.add_argument("--plan", help="plan file (default: PLAN_DIR/plan.json)")
    ap.add_argument("--choices", help="where choices are saved (default: PLAN_DIR/compare-choices.json)")
    ap.add_argument("--verbose", action="store_true")
    a = ap.parse_args()
    cm.configure(a.plan_dir, a.library, a.extras)
    PLAN = cm.load_plan(a.plan)
    FOCUS = a.focus_origin
    CHOICES = os.path.realpath(a.choices or cm.CHOICES)
    origins = sorted({s["origin"] for s in PLAN["sources"]})
    if FOCUS and FOCUS not in origins:
        sys.exit(f"--focus-origin {FOCUS!r} is not an origin of this plan; origins: {', '.join(origins)}")
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    focus = (f"{len(listed_groups(False))} groups where a copy of {FOCUS} lost, " if FOCUS else "")
    print(f"{focus}{len(cm.quality_groups(PLAN))} groups with a quality decision (origins: {', '.join(origins)}). "
          f"Open http://127.0.0.1:{a.port}/  (choices -> {CHOICES})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
