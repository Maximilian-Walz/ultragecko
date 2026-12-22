"""Review page for a batch of library proposals (stdlib only).

  python3 tools/library-review/server.py --library DIR --proposals DIR --decisions FILE
      [--staging DIR] [--port 8768]
  then open http://127.0.0.1:8768/

--library    the song folder (read-only; charts and media are served from it)
--proposals  folder holding proposals.json (written by a library-specific generator)
--decisions  where the owner's decisions are saved (created if missing; atomic writes)
--staging    folder holding staged (combined) songs, served read-only for auditioning

Binds 127.0.0.1 only. Writes nothing but the decisions file. Applying is a separate step
(apply.py, a dry run unless given --apply).
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sys
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(1, os.path.dirname(HERE))
import review as rv  # noqa: E402
from localguard import GuardedHandler, note_text, single_line  # noqa: E402

A = None          # parsed args
P: dict = {}      # proposals
BY_ID: dict = {}
CTYPES = {".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".opus": "audio/ogg",
          ".flac": "audio/flac", ".wav": "audio/wav", ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm",
          ".mkv": "video/webm", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif"}


def decisions() -> dict:
    return rv.load_decisions(A.decisions, P)


def save(update) -> dict:
    with rv.LOCK:
        d = decisions()
        update(d)
        d["proposals"] = P.get("id")
        d["updated"] = rv.now()
        rv.write_json_atomic(A.decisions, d)
        return d


def light(it: dict, dec: dict, fate: dict) -> dict:
    st = rv.item_state(it, dec)
    d = dec["items"].get(it["id"]) or {}
    out = {"id": it["id"], "section": it["section"], "type": it["type"], "category": it.get("category"),
           "title": it["title"], "confidence": it.get("confidence"), "status": st["status"], "option": st["option"],
           "note": d.get("note", ""), "dropped": [c for c in it.get("charts", []) if fate.get(c) == "dropped"],
           "replaced": {c: fate[c][9:] for c in it.get("charts", []) if fate.get(c, "").startswith("replaced:")}}
    if st.get("by_category"):
        out["by_category"] = True
    return out


def full(it: dict, dec: dict, fate: dict) -> dict:
    out = dict(it)
    out.update(light(it, dec, fate))
    out["decision"] = dec["items"].get(it["id"])
    return out


def state_payload() -> dict:
    dec = decisions()
    fate = rv.fates(P, dec)
    secs = []
    for s in P["sections"]:
        its = [i for i in P["items"] if i["section"] == s["key"]]
        qs = [i for i in its if i["type"] in ("question", "staged")]
        st = [rv.item_state(i, dec)["status"] for i in qs]
        open_ = sum(x in ("open", "later") for x in st)
        if s["key"] == "duplicates":
            open_ = 0 if dec["confirm"].get("duplicates") else 1
        secs.append(dict(s, questions=len(qs), open=open_, later=st.count("later"),
                         decided=sum(x == "decided" for x in st),
                         changes=sum(i["type"] == "change" for i in its), dups=sum(i["type"] == "dup" for i in its)))
    cats = []
    for k, t in P.get("categories", {}).items():
        its = [i for i in P["items"] if i["type"] == "change" and i.get("category") == k]
        rej = sum(rv.item_state(i, dec)["status"] == "rejected" for i in its)
        cats.append({"key": k, "title": t, "count": len(its), "rejected": rej,
                     "category_rejected": bool((dec["categories"].get(k) or {}).get("rejected"))})
    return {"id": P.get("id"), "generated": P.get("generated"), "decisions_file": A.decisions,
            "library": A.library, "sections": secs, "categories": cats,
            "confirm": dec["confirm"], "items": [light(i, dec, fate) for i in P["items"]]}


def summary_payload() -> dict:
    dec = decisions()
    pl = rv.compile_plan(P, dec)
    cats = P.get("categories", {})
    by_cat: dict = {}
    for chart, es in pl["header_edits"].items():
        for e in es:
            by_cat.setdefault(e.get("category") or "?", set()).add(chart)
    for chart, es in pl["line_edits"].items():
        for e in es:
            by_cat.setdefault(e.get("category") or "?", set()).add(chart)
    folders = {}
    for e in pl["retire"]:
        folders.setdefault(e["chart"].split("/")[0], []).append(e["chart"])
    open_q = [{"id": i["id"], "title": i["title"], "section": i["section"]} for i in P["items"]
              if i["type"] in ("question", "staged") and rv.item_state(i, dec)["status"] in ("open", "later")]
    return {"header_edits": sum(len(v) for v in pl["header_edits"].values()),
            "line_edits": sum(len(v) for v in pl["line_edits"].values()),
            "charts_touched": len(pl["charts"]),
            "per_category": [{"key": k, "title": cats.get(k, k), "charts": len(v)} for k, v in sorted(by_cat.items())],
            "edit_counts": pl["edit_counts"],
            "retire": [{"chart": e["chart"], "group": e["group"], "why": e["why"]} for e in pl["retire"]],
            "retire_folders": len(folders),
            "installs": [{"staged": i["staged"], "variant": (i.get("header") or i.get("media") or i.get("skip")) and "alternative" or "staged",
                          "files": len(i["files"])} for i in pl["installs"]],
            "skipped": pl["skipped"], "retargeted": pl["retargeted"], "conflicts": pl["conflicts"],
            "rename_folders": pl["rename_folders"], "waiting_staged": pl["waiting_staged"],
            "duplicates_confirmed": pl["duplicates_confirmed"], "open": open_q}


# ------------------------------------------------------------------ audition

def chart_payload(path: str, url_base: str, overrides: dict | None = None, media_over: dict | None = None,
                  label: str = "", rel: str = "") -> dict:
    text = open(path, encoding="utf-8", errors="replace").read()
    ch = rv.parse_chart(text, overrides)
    folder = os.path.dirname(path)
    media = {}
    for role in ("audio", "video", "cover"):
        n = rv.media_name(ch["headers"], role)
        if not n:
            continue
        if media_over and n in media_over:
            media[role] = {"name": n, "url": "/media/lib?rel=" + _q(media_over[n]), "found": True, "replaced_by": media_over[n]}
            continue
        p = rv.resolve(folder, n)
        media[role] = {"name": n, "found": bool(p), "url": url_base + _q(os.path.basename(p)) if p else None,
                       "ext": os.path.splitext(n)[1].lower()}
    keep = ("TITLE", "ARTIST", "BPM", "GAP", "VIDEOGAP", "START", "END", "VIDEO", "MP3", "AUDIO", "LANGUAGE", "YEAR")
    return {"label": label, "rel": rel, "file": os.path.basename(path), "headers": {k: ch["headers"][k] for k in keep if k in ch["headers"]},
            "videogap": ch["videogap"], "start": ch["start"], "phrases": ch["phrases"], "voices": ch["voices"],
            "first_note_s": ch["first_note_s"], "last_note_s": ch["last_note_s"], "media": media}


def _q(s: str) -> str:
    from urllib.parse import quote
    return quote(s, safe="")


def staged_payload(it: dict, variant: str) -> dict:
    cols = []
    alt = next((a for a in it.get("alternatives", []) if a["key"] == variant), None)
    sdir = os.path.join(A.staging, it["staged"])
    for c in it["staged_charts"]:
        p = os.path.join(sdir, c["file"])
        hov = (alt or {}).get("header", {}).get(c["file"])
        mov = (alt or {}).get("media")
        pay = chart_payload(p, f"/media/staged?dir={_q(it['staged'])}&file=", hov, mov,
                            label=f"Staged{' (' + alt['label'] + ')' if alt else ''}: {c['file']}", rel=c["file"])
        if alt and alt.get("skip"):
            pay["media"].pop("video", None)
        pay["staged"] = True
        cols.append(pay)
    for rel in it["keep"]:
        p = os.path.join(A.library, rel)
        if os.path.isfile(p):
            cols.append(chart_payload(p, f"/media/lib?rel={_q(os.path.dirname(rel))}%2F", None, None,
                                      label=f"Original {it['letters'].get(rel, '')}: {rel}", rel=rel))
    return {"id": it["id"], "variant": variant, "columns": cols}


class H(GuardedHandler):
    server_version = "library-review/0.1"

    def log_message(self, fmt, *args):
        if A.verbose:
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
        ctype = ctype or CTYPES.get(os.path.splitext(path)[1].lower()) or mimetypes.guess_type(path)[0] or "application/octet-stream"
        rng = self.headers.get("Range")
        start, end, code = 0, size - 1, 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
            if not m or not (m.group(1) or m.group(2)):
                return self.send_error(416)
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            else:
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
        with open(path, "rb") as f:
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
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        parts = [unquote(p) for p in u.path.split("/") if p]
        try:
            if not parts:
                return self.send_file(os.path.join(HERE, "page.html"), "text/html; charset=utf-8")
            if parts == ["api", "state"]:
                return self.send_json(state_payload())
            if parts == ["api", "summary"]:
                return self.send_json(summary_payload())
            if parts == ["api", "items"]:
                dec = decisions()
                fate = rv.fates(P, dec)
                its = [i for i in P["items"] if (not q.get("section") or i["section"] == q["section"])
                       and (not q.get("type") or i["type"] == q["type"])
                       and (not q.get("category") or i.get("category") == q["category"])]
                return self.send_json({"items": [full(i, dec, fate) for i in its]})
            if len(parts) == 3 and parts[:2] == ["api", "item"]:
                it = BY_ID.get(parts[2])
                if not it:
                    return self.send_error(404)
                dec = decisions()
                return self.send_json(full(it, dec, rv.fates(P, dec)))
            if len(parts) == 3 and parts[:2] == ["api", "audition"]:
                it = BY_ID.get(parts[2])
                if not it or it["type"] != "staged" or not A.staging:
                    return self.send_error(404)
                return self.send_json(staged_payload(it, q.get("variant", "staged")))
            if parts == ["media", "lib"]:
                p = os.path.join(A.library, q.get("rel", ""))
                if not q.get("rel") or not rv.under(p, A.library) or not os.path.isfile(p) or p.lower().endswith(".txt"):
                    return self.send_error(404)
                return self.send_file(os.path.realpath(p))
            if parts == ["media", "staged"]:
                if not A.staging:
                    return self.send_error(404)
                p = os.path.join(A.staging, q.get("dir", ""), q.get("file", ""))
                if not rv.under(p, A.staging) or not os.path.isfile(p):
                    return self.send_error(404)
                if p.endswith("SWAP.md"):
                    return self.send_file(p, "text/plain; charset=utf-8")
                return self.send_file(os.path.realpath(p))
        except (BrokenPipeError, ConnectionResetError):
            return
        self.send_error(404)

    def do_POST(self):
        path = urlparse(self.path).path
        n = int(self.headers.get("Content-Length", 0))
        if n > 1 << 20:
            return self.send_error(413)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self.send_error(400)
        if not isinstance(body, dict):
            return self.send_error(400)
        if path == "/api/decide":
            it = BY_ID.get(str(body.get("id")))
            if not it:
                return self.send_error(400, "unknown item")
            ch = body.get("choice")
            keys = {o["key"] for o in it["options"]}
            if ch is not None and ch not in keys and ch not in ("later", "custom", "note"):
                return self.send_error(400, "unknown choice")
            if ch == "custom" and not it.get("custom"):
                return self.send_error(400, "no custom value for this item")
            text = body.get("text")
            if ch == "custom":
                fields = it["custom"].get("fields")
                if fields:
                    if not isinstance(text, dict) or any(not isinstance(text.get(f), str) or not text.get(f).strip() for f in fields):
                        return self.send_error(400, "all fields are needed")
                    if not all(single_line(text[f]) for f in fields):
                        return self.send_error(400, "no line breaks or control characters in a value")
                    text = {f: text[f].strip()[:200] for f in fields}
                elif not isinstance(text, str) or (not text.strip() and it["section"] != "damaged"):
                    return self.send_error(400, "text needed")
                elif not single_line(text):
                    # the value goes into a chart header or line: a line break would add a line
                    return self.send_error(400, "no line breaks or control characters in a value")
                else:
                    text = text.strip()[:200] if it["section"] != "damaged" else text[:20]
            note = body.get("note") or ""
            if not note_text(note):
                return self.send_error(400, "note must be text without control characters")
            note = note[:2000]

            def upd(d):
                prev = d["items"].get(it["id"])
                if ch is None and not note:
                    d["items"].pop(it["id"], None)
                elif ch == "note":
                    e = dict(prev or {})
                    e["note"], e["time"] = note, rv.now()
                    d["items"][it["id"]] = e
                else:
                    d["items"][it["id"]] = {"choice": ch, "note": note, "time": rv.now(), **({"text": text} if ch == "custom" else {})}
            d = save(upd)
            return self.send_json({"ok": True, "decision": d["items"].get(it["id"]),
                                   "state": rv.item_state(it, d)})
        if path == "/api/category":
            k = body.get("category")
            if k not in P.get("categories", {}):
                return self.send_error(400)
            def upd(d):
                d["categories"][k] = {"rejected": bool(body.get("rejected")), "time": rv.now()}
            save(upd)
            return self.send_json({"ok": True})
        if path == "/api/confirm":
            what = body.get("what")
            if what != "duplicates":
                return self.send_error(400)
            def upd(d):
                if body.get("value"):
                    d["confirm"][what] = rv.now()
                else:
                    d["confirm"].pop(what, None)
            save(upd)
            return self.send_json({"ok": True})
        self.send_error(404)


def main(argv=None):
    global A, P, BY_ID
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--library", required=True)
    ap.add_argument("--proposals", required=True, help="folder holding proposals.json")
    ap.add_argument("--decisions", required=True)
    ap.add_argument("--staging", default="")
    ap.add_argument("--port", type=int, default=8768)
    ap.add_argument("--verbose", action="store_true")
    A = ap.parse_args(argv)
    A.library = os.path.realpath(A.library)
    A.staging = os.path.realpath(A.staging) if A.staging else ""
    A.decisions = os.path.abspath(A.decisions)
    if not os.path.isdir(A.library):
        sys.exit(f"--library {A.library}: not a folder")
    if rv.under(A.decisions, A.library):
        sys.exit("the decisions file must not be inside the library")
    P = rv.load_json(os.path.join(A.proposals, "proposals.json"))
    if not P or P.get("kind") != "library-review-proposals":
        sys.exit(f"no proposals.json in {A.proposals}")
    BY_ID = {i["id"]: i for i in P["items"]}
    if len(BY_ID) != len(P["items"]):
        sys.exit("duplicate item ids in proposals.json")
    srv = ThreadingHTTPServer(("127.0.0.1", A.port), H)
    print(f"{len(P['items'])} items; decisions -> {A.decisions}; open http://127.0.0.1:{A.port}/", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
