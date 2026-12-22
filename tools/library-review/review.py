"""Shared core of the library review tools (stdlib only): proposals, decisions, the plan they
add up to, and minimal chart edits.

Data (all outside the repository, given on the command line):

  proposals.json   written by a library-specific generator. {"items": [...], "sections": [...],
                   "categories": {...}, "rules": {...}, "inputs": {...}}. Every item has an id, a
                   section, a type and options; each option carries the operations ("edits") that
                   happen if it is chosen:
                     {"op": "header", "chart", "key", "old", "new"}      set/add/remove one header
                     {"op": "fffd", "chart", "line", "old", "fixes"}     replace U+FFFD characters in
                                                                         one line ([[index, text]])
                     {"op": "line", "chart", "line", "old", "new"}       replace one whole line
                     {"op": "retire", "chart", "group", "letter", "why"} move an entry to the
                                                                         duplicates safety folder
                     {"op": "install", "staged", "files", "charts", "header", "media", "skip"}
                     {"op": "rename_folders"}
                   Item types: "change" (pre-accepted unless rejected), "question" (needs a
                   choice), "dup" (a planned duplicate move, default option "plan"), "staged" (a
                   combined song waiting in the staging folder).
  decisions.json   written by server.py only: {"items": {id: {"choice", "note", "text", "time"}},
                   "categories": {cat: {"rejected": bool}}, "confirm": {"duplicates": time}}.

Nothing here writes into the library; apply.py does that, using the functions below.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import unicodedata

FF = "�"
NOTE = re.compile(r"^([:*FRG])([ \t]+)(-?\d+)([ \t]+)(-?\d+)([ \t]+)(-?\d+)(?:[ \t](.*))?$")
LOCK = threading.Lock()
HEADER_ORDER = ["TITLE", "ARTIST", "RENDITION", "LANGUAGE", "EDITION", "GENRE", "YEAR", "TAGS",
                "P1", "P2", "DUETSINGERP1", "DUETSINGERP2", "ULTRAGECKO-FROM"]


# ------------------------------------------------------------------ files

def load_json(path: str, default=None):
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return default


def write_json_atomic(path: str, data) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.tmp{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def empty_decisions(proposals: dict) -> dict:
    return {"kind": "library-review-decisions", "proposals": proposals.get("id"), "items": {},
            "categories": {}, "confirm": {}}


def load_decisions(path: str, proposals: dict) -> dict:
    d = load_json(path, None) or empty_decisions(proposals)
    for k in ("items", "categories", "confirm"):
        d.setdefault(k, {})
    return d


def under(path: str, root: str) -> bool:
    rp, rr = os.path.realpath(path), os.path.realpath(root)
    return rp == rr or rp.startswith(rr + os.sep)


# ------------------------------------------------------------------ decisions -> chosen options

def item_state(item: dict, dec: dict) -> dict:
    """{"status": open|later|decided|accepted|rejected|planned, "option": key or None, "custom": bool}"""
    d = dec["items"].get(item["id"]) or {}
    ch = d.get("choice")
    keys = {o["key"] for o in item["options"]}
    t = item["type"]
    if t == "change":
        if (dec["categories"].get(item.get("category")) or {}).get("rejected"):
            return {"status": "rejected", "option": "reject", "by_category": True}
        if ch == "reject":
            return {"status": "rejected", "option": "reject"}
        if ch == "custom" and item.get("custom"):
            return {"status": "accepted", "option": "custom", "custom": True}
        return {"status": "accepted", "option": "accept"}
    if t == "dup":
        if ch in keys:
            return {"status": "decided" if ch != item.get("default") else "planned", "option": ch}
        return {"status": "planned", "option": item.get("default")}
    if ch in keys:
        return {"status": "decided", "option": ch}
    if ch == "custom" and item.get("custom"):
        return {"status": "decided", "option": "custom", "custom": True}
    if ch == "later":
        return {"status": "later", "option": None}
    return {"status": "open", "option": None}


def _subst(v, text):
    if not isinstance(v, str):
        return v
    if isinstance(text, dict):
        for k, x in text.items():
            v = v.replace("{" + k + "}", str(x))
        return v
    return v.replace("{text}", str(text or ""))


def chosen_edits(item: dict, dec: dict) -> list[dict]:
    st = item_state(item, dec)
    opt = st["option"]
    if opt is None:
        return []
    if opt == "custom":
        text = (dec["items"].get(item["id"]) or {}).get("text")
        out = []
        for e in item["custom"]["edits"]:
            e = dict(e)
            if "new" in e:
                e["new"] = _subst(e["new"], text)
            if "fixes" in e:
                e["fixes"] = [[k, _subst(r, text)] for k, r in e["fixes"]]
            out.append(e)
        return out
    for o in item["options"]:
        if o["key"] == opt:
            return [dict(e) for e in o["edits"]]
    return []


def chosen_option(item: dict, dec: dict) -> dict | None:
    opt = item_state(item, dec)["option"]
    return next((o for o in item["options"] if o["key"] == opt), None)


# ------------------------------------------------------------------ plan

def compile_plan(P: dict, dec: dict) -> dict:
    """Everything that would happen with the decisions as they are now. Pure; reads nothing."""
    items = P["items"]
    staged_by_group = {it["group"]: it for it in items if it["type"] == "staged"}
    retire, installs, notes = [], [], []
    waiting = []
    # 1. staged songs (they decide their whole group)
    for it in items:
        if it["type"] != "staged":
            continue
        st = item_state(it, dec)
        if st["option"] is None:
            waiting.append(it["title"])
            continue
        for e in chosen_edits(it, dec):
            (retire if e["op"] == "retire" else installs if e["op"] == "install" else notes).append(dict(e, item=it["id"]))
    # 2. duplicate moves (only once the list is confirmed)
    dup_confirmed = bool(dec["confirm"].get("duplicates"))
    for it in items:
        if it["type"] != "dup":
            continue
        if it["group"] in staged_by_group:
            continue   # decided by the staged song (or waiting for it)
        if not dup_confirmed:
            continue
        for e in chosen_edits(it, dec):
            retire.append(dict(e, item=it["id"]))
    retired = {e["chart"] for e in retire}
    target = {}
    for ins in installs:
        for c in ins.get("charts", []):
            target[c["source"]] = f"{ins['staged']}/{c['file']}"
    # 3. chart edits
    rewrites = []
    for it in items:
        if it["type"] == "question" and any(o.get("rewrite") for o in it["options"]):
            o = chosen_option(it, dec)
            if o and o.get("rewrite") and o["rewrite"].get("map"):
                rewrites.append(o["rewrite"])
    per_key: dict = {}
    line_edits: dict = {}
    skipped, retargeted, conflicts = [], [], []
    rename = False
    counts: dict = {}
    for it in items:
        if it["type"] not in ("change", "question"):
            continue
        edits = chosen_edits(it, dec)
        for e in edits:
            if e["op"] == "rename_folders":
                rename = True
                continue
            if e["op"] not in ("header", "fffd", "line"):
                continue
            chart = e_chart = e["chart"]
            if chart in retired:
                if chart in target:
                    retargeted.append({"item": it["id"], "from": chart, "to": target[chart]})
                    chart = target[chart]
                else:
                    skipped.append({"item": it["id"], "chart": chart, "why": "moved away as a duplicate"})
                    continue
            e = dict(e, chart=chart, item=it["id"], category=it.get("category"))
            if chart != e_chart:
                e["from_chart"] = e_chart
            if e["op"] == "header":
                for rw in rewrites:
                    if rw["key"] == e["key"] and isinstance(e["new"], str) and e["new"] in rw["map"]:
                        nv = rw["map"][e["new"]]
                        if nv == "@per-chart":
                            nv = (P.get("hobbit_full") or {}).get(e["chart"], e["new"])
                        e["new"] = nv
                k = (chart, e["key"])
                prio = 2 if it.get("overrides") else 1 if it["type"] == "question" else 0
                old = per_key.get(k)
                if old is None or prio > old["prio"]:
                    per_key[k] = dict(e, prio=prio)
                elif prio == old["prio"] and old["new"] != e["new"]:
                    conflicts.append(f"{chart}: #{e['key']} set to {old['new']!r} ({old['item']}) and {e['new']!r} ({it['id']})")
            else:
                line_edits.setdefault(chart, []).append(e)
            counts[it.get("category")] = counts.get(it.get("category"), 0) + 1
    header_edits: dict = {}
    for (chart, key), e in per_key.items():
        if e["old"] == e["new"]:
            continue
        header_edits.setdefault(chart, []).append(e)
    charts = sorted(set(header_edits) | set(line_edits))
    return {"retire": retire, "installs": installs, "header_edits": header_edits, "line_edits": line_edits,
            "charts": charts, "skipped": skipped, "retargeted": retargeted, "conflicts": conflicts,
            "rename_folders": rename, "waiting_staged": waiting, "duplicates_confirmed": dup_confirmed,
            "edit_counts": counts}


def fates(P: dict, dec: dict) -> dict:
    """chart -> "dropped" | "replaced:<installed chart>" for charts that leave the library."""
    pl = compile_plan(P, dec)
    tgt = {}
    for ins in pl["installs"]:
        for c in ins.get("charts", []):
            tgt[c["source"]] = f"{ins['staged']}/{c['file']}"
    out = {}
    for e in pl["retire"]:
        out[e["chart"]] = f"replaced:{tgt[e['chart']]}" if e["chart"] in tgt else "dropped"
    return out


# ------------------------------------------------------------------ chart text edits

def split_lines(text: str) -> tuple[list[str], str]:
    """Lines and the line ending of the file (LF or CRLF); the last element may be '' (final EOL)."""
    eol = "\r\n" if "\r\n" in text else "\n"
    return text.split(eol), eol


def header_index(lines: list[str]) -> dict:
    """KEY -> line index of its first occurrence in the header block."""
    out = {}
    for i, l in enumerate(lines):
        if l.startswith("#") and ":" in l:
            k = l[1:].split(":", 1)[0].strip().upper()
            out.setdefault(k, i)
        elif l.strip():
            break
    return out


def header_end(lines: list[str]) -> int:
    for i, l in enumerate(lines):
        if not (l.startswith("#") or not l.strip()):
            return i
    return len(lines)


class EditError(Exception):
    pass


_BREAKS = {"\u0085", "\u2028", "\u2029"}


def check_text(what: str, v, allow: str = "") -> None:
    """Refuses a value that would not stay on one line: a line break (or any other control
    character but those in `allow`) in a header value or line would write extra lines into the
    chart. decisions.json is a file on disk, so this is checked here too, not only by server.py."""
    if v is None:
        return
    if not isinstance(v, str):
        raise EditError(f"{what}: not text: {v!r}")
    bad = [c for c in v if (unicodedata.category(c) == "Cc" or c in _BREAKS) and c not in allow]
    if bad:
        raise EditError(f"{what}: refusing a value with a line break or control character: {v!r}")


def apply_header(lines: list[str], e: dict, rules: dict) -> str:
    """Applies one header edit in place. Returns 'done', 'already' (the file already has the new
    value) or raises EditError when the current value is neither the expected old one nor the new one."""
    key = e["key"]
    if not isinstance(key, str) or not key or ":" in key or key != key.strip():
        raise EditError(f"bad header key {key!r}")
    check_text(f"#{key}", key)
    check_text(f"#{key}", e["new"])
    hi = header_index(lines)
    cur = None
    if key in hi:
        cur = lines[hi[key]][1:].split(":", 1)[1].strip()
    if cur == (e["new"] if e["new"] is not None else None):
        return "already"
    old = e.get("old")
    note = "done"
    if (cur or None) != (old or None) and not (cur == "" and old == ""):
        if not e.get("from_chart"):
            raise EditError(f"#{key} is {cur!r}, expected {old!r}")
        # carried over from a retired source chart to the staged chart that replaces it:
        # the staged chart may differ in this header (e.g. timing); the decision still applies
        note = f"done (staged chart had {cur!r}, source had {old!r})"
    if e["new"] is None:
        if key in hi:
            del lines[hi[key]]
        return "done"
    if key in hi:
        i = hi[key]
        prefix = lines[i][: lines[i].index(":") + 1]
        lines[i] = prefix + e["new"]
        return note
    after = (rules.get("header_insert_after") or {}).get(key, [])
    present = [hi[k] for k in after if k in hi]
    pos = max(present) + 1 if present else None
    if pos is None:
        pos = header_end(lines)
        while pos > 0 and not lines[pos - 1].startswith("#"):
            pos -= 1
    lines.insert(pos, f"#{key}:{e['new']}")
    return note


def find_line(lines: list[str], e: dict) -> int:
    i = e["line"] - 1
    if 0 <= i < len(lines) and lines[i] == e["old"]:
        return i
    hits = [k for k, l in enumerate(lines) if l == e["old"]]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        return min(hits, key=lambda k: abs(k - i))
    return -1


def apply_line_edits(lines: list[str], edits: list[dict]) -> list[str]:
    """fffd/line edits for one chart, merged per line. Returns messages; raises EditError."""
    msgs = []
    by_old: dict = {}
    for e in edits:
        by_old.setdefault((e["line"], e["old"]), []).append(e)
    for (ln, old), es in by_old.items():
        i = find_line(lines, es[0])
        if i < 0:
            # already applied? the expected result is present
            want = _merge(old, es)
            check_text(f"line {ln}", want, "\t")
            if want is not None and find_line(lines, {"line": ln, "old": want}) >= 0:
                msgs.append(f"line {ln}: already done")
                continue
            raise EditError(f"line {ln} not found: {old!r}")
        new = _merge(old, es)
        if new is None:
            raise EditError(f"line {ln}: conflicting edits")
        check_text(f"line {ln}", new, "\t")
        lines[i] = new
        msgs.append(f"line {ln}: {old!r} -> {new!r}")
    return msgs


def _merge(old: str, es: list[dict]) -> str | None:
    whole = [e for e in es if e["op"] == "line"]
    if whole:
        return whole[0]["new"] if len({e["new"] for e in whole}) == 1 and len(whole) == len(es) else None
    fix = {}
    for e in es:
        for k, r in e["fixes"]:
            if k in fix and fix[k] != r:
                return None
            fix[k] = r
    out, n = [], 0
    for c in old:
        if c == FF:
            out.append(fix.get(n, c))
            n += 1
        else:
            out.append(c)
    return "".join(out)


def edit_chart_text(text: str, header_edits: list[dict], line_edits: list[dict], rules: dict) -> tuple[str, list[str]]:
    lines, eol = split_lines(text)
    msgs = apply_line_edits(lines, line_edits)      # body first: header inserts would shift line numbers
    order = {k: i for i, k in enumerate(HEADER_ORDER)}
    for e in sorted(header_edits, key=lambda e: order.get(e["key"], 99)):
        r = apply_header(lines, e, rules)
        msgs.append(f"#{e['key']}: {e.get('old')!r} -> {e['new']!r}" + ("" if r == "done" else f" ({r})"))
    return eol.join(lines), msgs


# ------------------------------------------------------------------ chart parsing for the player

def num(v):
    try:
        return float(str(v).replace(",", ".").strip())
    except (TypeError, ValueError):
        return None


def parse_chart(text: str, overrides: dict | None = None) -> dict:
    """Headers (first wins, `overrides` on top), phrases with times in seconds for the lyric
    display and the click/melody overlay: {"v": voice, "s": [[t, d, text, kind, pitch], ...]}."""
    lines = text.replace("\r\n", "\n").split("\n")
    hdr: dict = {}
    for l in lines:
        if l.startswith("#") and ":" in l:
            k, v = l[1:].split(":", 1)
            hdr.setdefault(k.strip().upper(), v.strip())
        elif l.strip():
            break
    for k, v in (overrides or {}).items():
        if v is None:
            hdr.pop(k, None)
        else:
            hdr[k] = v
    bpm, gap = num(hdr.get("BPM")), num(hdr.get("GAP")) or 0.0
    rel = (hdr.get("RELATIVE") or "").lower() in ("yes", "on", "true")
    spb = 60.0 / (bpm * 4) if bpm else None
    phrases, cur, voice, base = [], [], 1, 0
    first = last = None

    def flush():
        nonlocal cur
        if cur:
            phrases.append({"v": voice, "s": cur})
        cur = []
    for l in lines:
        if not l.strip() or l.startswith("#"):
            continue
        c = l[0]
        m = NOTE.match(l)
        if m and spb:
            beat, ln, pitch = int(m.group(3)) + base, int(m.group(5)), int(m.group(7))
            t, d = gap / 1000 + beat * spb, ln * spb
            cur.append([round(t, 3), round(d, 3), m.group(8) or "", c, pitch])
            first = t if first is None else min(first, t)
            last = t + d if last is None else max(last, t + d)
        elif c == "-":
            flush()
            if rel:
                p = l[1:].split()
                try:
                    base += int(p[1]) if len(p) > 1 else int(p[0])
                except (ValueError, IndexError):
                    pass
        elif c == "P" and l[1:].strip().isdigit():
            flush()
            voice, base = int(l[1:].strip()), 0
        elif c == "E":
            break
    flush()
    return {"headers": hdr, "bpm": bpm, "gap_ms": gap, "videogap": num(hdr.get("VIDEOGAP")) or 0.0,
            "start": num(hdr.get("START")), "phrases": phrases, "first_note_s": first, "last_note_s": last,
            "voices": sorted({p["v"] for p in phrases})}


def media_name(hdr: dict, role: str) -> str | None:
    keys = {"audio": ("AUDIO", "MP3"), "video": ("VIDEO",), "cover": ("COVER",), "background": ("BACKGROUND",)}[role]
    for k in keys:
        if hdr.get(k):
            return hdr[k]
    return None


def resolve(folder: str, name: str | None) -> str | None:
    """File `name` in `folder`: exact, else case-insensitive, else None."""
    if not name:
        return None
    p = os.path.join(folder, name)
    if os.path.isfile(p):
        return p
    try:
        for n in os.listdir(folder):
            if n.casefold() == name.casefold() and os.path.isfile(os.path.join(folder, n)):
                return os.path.join(folder, n)
    except FileNotFoundError:
        pass
    return None


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")
