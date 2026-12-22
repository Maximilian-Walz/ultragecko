"""compare_server.py --in-library: songs that are in the library more than once (stdlib only).

  python3 tools/library-compare/compare_server.py --in-library --library DIR
      [--choices FILE] [--groups-from JSON] [--port 8770]
  then open http://127.0.0.1:8770/

Scans DIR for charts with the same normalised artist and title (see versions.py), or takes
the groups listed in --groups-from instead, and shows each group side by side, to decide per
group: keep one entry, keep all of them, keep a chosen subset (three or more entries), or skip.
Binds 127.0.0.1 only, serves the entries' media read-only (HTTP Range supported) from DIR
only, and writes nothing but the choices file (default: DIR/../reviews/version-choices.json).
Applying the choices is a separate step: apply_choices.py --in-library.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from urllib.parse import unquote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as cm  # noqa: E402
import compare_server as cs  # noqa: E402   (also puts tools/ on sys.path)
from localguard import note_text, single_line  # noqa: E402
import versions as vs  # noqa: E402

LOCK = threading.Lock()
LIB = ""
CHOICES = ""
GROUPS: list[dict] = []
BY_ID: dict[str, dict] = {}
LETTERS = "ABCDEFGHI"
KINDS = ("keep_one", "keep_all", "drop", "skip")
GROUP_KINDS = ("solo_duet", "other")   # solo_duet: the entries differ in being a duet chart


def default_choices(library: str) -> str:
    return os.path.join(os.path.dirname(os.path.realpath(library)), "reviews", "version-choices.json")


def load_choices() -> dict:
    if os.path.exists(CHOICES):
        with open(CHOICES, encoding="utf-8") as f:
            return json.load(f)
    return {"kind": "in-library-versions", "choices": {}}


def chart_path(rel: str) -> str | None:
    p = os.path.realpath(os.path.join(LIB, rel))
    return p if cm.under(p, (LIB,)) and os.path.isfile(p) else None


def member_duets(g: dict) -> list[bool | None]:
    """Per member: is it a duet chart (None: chart not readable)."""
    out = []
    for rel in g["members"]:
        p = chart_path(rel)
        try:
            out.append(vs.parse_chart(p)["duet"] if p else None)
        except (OSError, ValueError):
            out.append(None)
    return out


def group_kind(duets: list[bool | None]) -> str:
    """'solo_duet' when the readable entries differ in being a duet chart, else 'other'."""
    return "solo_duet" if len({d for d in duets if d is not None}) > 1 else "other"


def bulk_suggestion(duets: list[bool | None]) -> str:
    """The suggestion text the page shows for the group (vs.suggest decides solo/duet groups by the
    duet flags alone), so a bulk choice records the same hint as one made on the page."""
    return vs.suggest([{"duet": d} if d is not None else {"error": "unreadable"} for d in duets])["text"]


def make_entry(g: dict, kind: str, keep: list[str], note: str, suggestion: str) -> dict:
    members = g["members"]
    drop = [m for m in members if m not in keep] if kind in ("keep_one", "drop") else []
    return {"group": g["id"], "name": g["name"], "members": members, "choice": kind,
            "keep": keep, "drop": drop,
            "letters": {m: LETTERS[i] for i, m in enumerate(members)},
            "suggestion": str(suggestion)[:500],
            "note": str(note)[:2000],
            "time": time.strftime("%Y-%m-%dT%H:%M:%S")}


def save_choices(update) -> None:
    """Read the choices file, let `update(choices_dict)` change it, write it back atomically."""
    with LOCK:
        data = load_choices()
        data["kind"] = "in-library-versions"
        data["library"] = LIB
        data.setdefault("choices", {})
        update(data["choices"])
        os.makedirs(os.path.dirname(CHOICES), exist_ok=True)
        tmp = CHOICES + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, ensure_ascii=False)
        os.replace(tmp, CHOICES)


def summary(g: dict, ch: dict) -> dict:
    c = ch.get(g["id"])
    return {"id": g["id"], "name": g["name"], "n": len(g["members"]), "kind": g.get("kind", "other"),
            "dirs": [os.path.dirname(m) or "." for m in g["members"]],
            "choice": c["choice"] if c else None,
            "keepTxt": "+".join(LETTERS[g["members"].index(m)] for m in c.get("keep", []) if m in g["members"]) if c else None}


def media_info(role: str, path: str | None, declared: str | None, url: str) -> dict | None:
    if not declared:
        return None
    d = cs.media_info(role, path, declared)
    d["url"] = url if path else None
    return d


def entry_payload(g: dict, k: int, rel: str) -> dict:
    out: dict = {"letter": LETTERS[k], "rel": rel, "dir": os.path.dirname(rel) or ".",
                 "chart_file": os.path.basename(rel)}
    p = chart_path(rel)
    if not p:
        out["error"] = f"chart not found: {rel}"
        return out
    folder = os.path.dirname(p)
    ch = vs.parse_chart(p)
    h = ch["headers"]
    out["parsed"] = ch
    others = sorted(n for n in os.listdir(folder) if n.lower().endswith(".txt") and n != os.path.basename(p))
    out["folder_charts"] = others
    out["origin"] = h.get(cm.ORIGIN_HEADER)
    out["tags"] = {k_: h[k_] for k_ in ("CREATOR", "AUTHOR", "EDITION", "VERSION", "LANGUAGE", "YEAR", "GENRE",
                                        "DUETSINGERP1", "DUETSINGERP2", "P1", "P2", "END", "START", "MEDLEYSTARTBEAT")
                   if h.get(k_)}
    out["chart_mtime"] = time.strftime("%Y-%m-%d", time.localtime(os.path.getmtime(p)))
    media = {}
    for role in ("audio", "video", "cover", "background"):
        decl = ch["media"].get(role)
        mp = cm.resolve(folder, decl)
        mi = media_info(role, mp, decl, f"/media/{g['id']}/{k}/{role}")
        if mi:
            media[role] = mi
    out["media"] = media
    a = (media.get("audio") or {}).get("facts") or {}
    v = media.get("video") or {}
    vf = v.get("facts") or {}
    out["audio_len_s"] = a.get("duration_s")
    out["audio_ok"] = (media.get("audio") or {}).get("playability") == "playable"
    br = a.get("audio_bit_rate") or a.get("bit_rate")
    out["kbps"] = round(br / 1000) if br else None
    out["video"] = ({"height": vf.get("height"), "width": vf.get("width")}
                    if v.get("found") and vf.get("video_codec") else None)
    out["cover"] = bool((media.get("cover") or {}).get("found"))
    out["notes"] = len(ch["notes"])
    out["duet"] = ch["duet"]
    last = ch["last_note_s"]
    out["fits"] = None if last is None or out["audio_len_s"] is None else last <= out["audio_len_s"] + 0.5
    return out


def group_payload(g: dict) -> dict:
    entries = [entry_payload(g, k, rel) for k, rel in enumerate(g["members"])]
    a = entries[0]
    for e in entries[1:]:
        if "parsed" in e and "parsed" in a:
            e["diff"] = vs.compare(a["parsed"], e["parsed"])
            e["diff"]["headers"] = cm.chart_diff(chart_path(a["rel"]), chart_path(e["rel"]), max_lines=0)["headers"]
    for e in entries:
        ch = e.pop("parsed", None)
        if ch:
            e["chart"] = {k: ch[k] for k in ("bpm", "gap_ms", "videogap", "relative", "golden", "freestyle",
                                             "voices", "first_note_s", "last_note_s")}
            e["phrases"] = ch["phrases"]
    sg = vs.suggest(entries)
    ch = load_choices()["choices"].get(g["id"])
    return {"id": g["id"], "name": g["name"], "entries": entries, "suggestion": sg, "choice": ch}


def media_path(g: dict, k: str, role: str) -> str | None:
    try:
        rel = g["members"][int(k)]
    except (ValueError, IndexError):
        return None
    p = chart_path(rel)
    if not p:
        return None
    decl = vs.parse_chart(p)["media"].get(role)
    mp = cm.resolve(os.path.dirname(p), decl)
    return os.path.realpath(mp) if mp and cm.under(mp, (LIB,)) else None


class H(cs.H):
    server_version = "library-compare-versions/0.1"

    def do_GET(self):
        u = urlparse(self.path)
        parts = [unquote(p) for p in u.path.split("/") if p]
        if not parts:
            return self.send_file(os.path.join(cm.HERE, "versions.html"), "text/html; charset=utf-8")
        if parts == ["api", "groups"]:
            ch = load_choices()["choices"]
            return self.send_json({"library": LIB, "choices_file": CHOICES,
                                   "groups": [summary(g, ch) for g in GROUPS]})
        if len(parts) == 3 and parts[:2] == ["api", "group"]:
            g = BY_ID.get(parts[2])
            return self.send_json(group_payload(g)) if g else self.send_error(404)
        if len(parts) == 4 and parts[0] == "media":
            g = BY_ID.get(parts[1])
            if not g or parts[3] not in ("audio", "video", "cover", "background"):
                return self.send_error(404)
            p = media_path(g, parts[2], parts[3])
            if not p:
                return self.send_error(404)
            ctype = None
            if parts[3] in ("audio", "video"):
                cont = cm.ffprobe(p).get("container", "").split(",")
                for names, sub in ((("mp3",), "mpeg"), (("mp4", "mov"), "mp4"), (("ogg",), "ogg"),
                                   (("webm", "matroska"), "webm"), (("flac",), "flac"), (("wav",), "wav")):
                    if any(n in cont for n in names):
                        ctype = f"{parts[3]}/{sub}"
                        break
            return self.send_file(p, ctype)
        self.send_error(404)

    def do_POST(self):
        path = urlparse(self.path).path
        if path not in ("/api/choice", "/api/bulk-keep-all"):
            return self.send_error(404)
        n = int(self.headers.get("Content-Length", 0))
        if n > 1 << 20:
            return self.send_error(413)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self.send_error(400)
        if not isinstance(body, dict):
            return self.send_error(400)
        if path == "/api/bulk-keep-all":
            return self.bulk_keep_all(body)
        g = BY_ID.get(str(body.get("group")))
        kind = body.get("choice")
        if not g or kind not in KINDS + ("clear",):
            return self.send_error(400)
        if not note_text(body.get("note", "")) or not single_line(body.get("suggestion", "")):
            return self.send_error(400, "note and suggestion must be text without control characters")
        entry = None
        if kind != "clear":
            members = g["members"]
            keep = body.get("keep") or []
            if not isinstance(keep, list):
                return self.send_error(400, "keep must be a list")
            keep = [m for m in members if m in keep]   # only members, each once, in member order
            if kind == "keep_all":
                keep = list(members)
            elif kind == "skip":
                keep = list(members)
            elif kind == "keep_one" and len(keep) != 1:
                return self.send_error(400, "keep_one needs exactly one entry")
            elif kind == "drop" and not (1 <= len(keep) < len(members)):
                return self.send_error(400, "drop must keep at least one entry and drop at least one")
            entry = make_entry(g, kind, keep, body.get("note", ""), body.get("suggestion", ""))

        def update(choices):
            if entry:
                choices[g["id"]] = entry
            else:
                choices.pop(g["id"], None)
        save_choices(update)
        self.send_json({"ok": True, "choice": entry})

    def bulk_keep_all(self, body: dict):
        """'Keep both/all' for the listed groups, each saved exactly as a single keep_all choice from
        the page. Only groups that are solo + duet groups and have no saved choice at all (not even
        'skip') are touched; the rest are reported back, unchanged. The page sends the ids it showed
        in its confirmation, so nothing beyond what was confirmed is changed."""
        ids = body.get("groups")
        if not isinstance(ids, list) or not ids or len(ids) > len(GROUPS) or not all(isinstance(i, str) for i in ids):
            return self.send_error(400, "groups must be a non-empty list of group ids")
        if any(i not in BY_ID for i in ids):
            return self.send_error(400, "unknown group id")
        if any(BY_ID[i].get("kind") != "solo_duet" for i in ids):
            return self.send_error(400, "only solo + duet groups can be kept together in bulk")
        saved, skipped = {}, []

        def update(choices):
            for i in dict.fromkeys(ids):
                if i in choices:
                    skipped.append(i)   # decided (or skipped) meanwhile: leave it alone
                    continue
                g = BY_ID[i]
                choices[i] = saved[i] = make_entry(g, "keep_all", list(g["members"]), "", g["suggestion"])
        save_choices(update)
        self.send_json({"ok": True, "saved": saved, "unchanged": skipped})


def main(argv=None):
    global LIB, CHOICES, GROUPS, BY_ID
    ap = argparse.ArgumentParser(prog="compare_server.py --in-library", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--in-library", action="store_true", required=True)
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--library", required=True, help="the library folder to scan (read-only)")
    ap.add_argument("--choices", help="where choices are saved (default: LIBRARY/../reviews/version-choices.json)")
    ap.add_argument("--groups-from", metavar="JSON",
                    help="list exactly these groups instead of scanning the library: a JSON list (or "
                         "{\"groups\": [...]}) of {\"members\": [chart paths relative to LIBRARY], \"name\": optional}")
    ap.add_argument("--verbose", action="store_true")
    a = ap.parse_args(argv)
    LIB = os.path.realpath(a.library)
    if not os.path.isdir(LIB):
        sys.exit(f"--library {a.library}: not a folder")
    CHOICES = os.path.realpath(a.choices or default_choices(LIB))
    if cm.under(CHOICES, (LIB,)):
        sys.exit("the choices file must not be inside the library folder")
    t0 = time.time()
    if a.groups_from:
        try:
            with open(a.groups_from, encoding="utf-8") as f:
                GROUPS = vs.explicit_groups(LIB, json.load(f))
        except (OSError, ValueError) as e:   # json.JSONDecodeError is a ValueError
            sys.exit(f"--groups-from {a.groups_from}:\n{e}")
        entries = [m for g in GROUPS for m in g["members"]]
    else:
        entries = vs.scan(LIB)
        GROUPS = vs.group(entries)
    BY_ID = {g["id"]: g for g in GROUPS}
    for g in GROUPS:
        duets = member_duets(g)
        g["kind"] = group_kind(duets)
        g["suggestion"] = bulk_suggestion(duets) if g["kind"] == "solo_duet" else ""
    sizes = {}
    for g in GROUPS:
        sizes[len(g["members"])] = sizes.get(len(g["members"]), 0) + 1
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    print(f"{len(entries)} charts, {len(GROUPS)} groups in the library more than once "
          f"({', '.join(f'{v} of {k}' for k, v in sorted(sizes.items()))}; "
          f"{sum(g['kind'] == 'solo_duet' for g in GROUPS)} solo + duet; scanned in {time.time() - t0:.1f} s). "
          f"Open http://127.0.0.1:{a.port}/  (choices -> {CHOICES})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
