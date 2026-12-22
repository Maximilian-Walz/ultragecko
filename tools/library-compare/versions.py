"""Songs that are in the library more than once (stdlib only; ffprobe for media facts).

Scans a library folder for UltraStar charts and groups the ones whose normalised artist and
title are the same: a port of crates/server/src/consolidate/identity.rs (name_key / matches):
case, accents, punctuation, featured artists and neutral bracketed suffixes such as
"[VIDEO]" or "(Radio Edit)" are ignored; a primary artist in common is enough. Unlike the
merge planner, the duet marker is NOT part of the key, so a solo and a duet chart of the same
song land in one group (the page says which is which); other variant markers (live,
acoustic, remix, a language version, ...) still keep songs apart, since those are different
songs by name.

Used by compare_server.py --in-library and apply_choices.py --in-library. Nothing here writes.
"""
from __future__ import annotations

import difflib
import hashlib
import os
import re
import statistics
import unicodedata

import common as cm

# ---------------------------------------------------------------- name keys (identity.rs)

_APOS = "'’`´‘ʼ"
_EXTRA = {"ß": "ss", "æ": "ae", "œ": "oe", "ø": "o", "ł": "l", "đ": "d", "ð": "d", "þ": "th", "ı": "i"}


def fold(s: str) -> str:
    out, pending = [], False
    for c in unicodedata.normalize("NFKD", s):
        if unicodedata.combining(c):
            continue
        if c.isspace():
            pending = bool(out)
            continue
        if pending:
            out.append(" ")
            pending = False
        for l in c.lower():
            out.append(_EXTRA.get(l, l))
    return "".join(out)


def norm(s: str) -> str:
    s = "".join(c for c in s if c not in _APOS)
    out = []
    for c in fold(s):
        if c in _APOS:
            continue
        if c in "&+":
            out.append(" and ")
        elif c.isalnum():
            out.append(c)
        else:
            out.append(" ")
    return " ".join("".join(out).split())


_FEAT = ("feat", "ft", "featuring", "duet with", "with")
_LANGS = {"german", "deutsch", "deutsche", "english", "englisch", "spanish", "espanol", "french",
          "francais", "italian", "italiano", "dutch", "swedish", "japanese", "polish", "russian"}
_NEUTRAL = {"video", "karaoke", "singstar", "official", "hd", "hq", "720p", "1080p", "explicit", "clean",
            "remastered", "remaster", "radio", "edit", "single", "album", "version", "ps2", "ps3", "sc",
            "us", "uk", "lyrics", "audio", "cover", "film", "movie", "musical", "ost", "dvd"}


def classify(inner: str) -> tuple[str, str | None]:
    n = norm(inner)
    if not n:
        return "neutral", None
    words = n.split(" ")
    if any(n == f or n.startswith(f + " ") for f in _FEAT) or words[0] == "featuring":
        return "feat", None
    has = words.__contains__
    if has("duet") or has("duett"):
        return "variant", "duet"
    if has("live") or has("concert") or (has("mtv") and has("unplugged")):
        return "variant", "live"
    if has("acoustic") or has("unplugged") or has("akustik"):
        return "variant", "acoustic"
    if has("instrumental"):
        return "variant", "instrumental"
    if has("medley"):
        return "variant", "medley"
    if has("remix") or has("rmx") or (has("mix") and not has("radio")):
        return "variant", f"remix:{n}"
    if (has("version") or has("versione") or has("fassung")) and any(w in _LANGS for w in words):
        return "variant", f"lang:{n}"
    if has("extended") or has("long") or has("short") or has("christmas") or has("xmas"):
        return "variant", n
    if all(w in _NEUTRAL or w.isdigit() or w in ("rock", "band") for w in words):
        return "neutral", None
    return "title", None


def split_title(title: str) -> tuple[str, list[str]]:
    base, variant, rest = "", [], title
    while True:
        opens = [i for i in (rest.find("("), rest.find("["), rest.find("{")) if i >= 0]
        if not opens:
            break
        o = min(opens)
        close = {"(": ")", "[": "]", "{": "}"}[rest[o]]
        c = rest.find(close, o + 1)
        if c < 0:
            break
        inner = rest[o + 1:c]
        base += rest[:o]
        kind, v = classify(inner)
        if kind == "variant":
            variant.append(v)
        elif kind == "title":
            base += " " + inner
        base += " "
        rest = rest[c + 1:]
    base += rest
    i = base.rfind(" - ")
    if i >= 0:
        suffix = base[i + 3:]
        kind, v = classify(suffix)
        if kind == "variant":
            variant.append(v)
            base = base[:i]
        elif kind in ("neutral", "feat") and norm(suffix):
            base = base[:i]
    lowered = f" {fold(base)} "
    for m in (" feat. ", " feat ", " ft. ", " ft ", " featuring "):
        j = lowered.find(m)
        if j >= 0:
            base = lowered[1:j]
            break
    return norm(base), sorted(set(variant))


def split_artists(artist: str) -> list[str]:
    main = f" {fold(artist)} "
    for m in (" feat. ", " feat ", " ft. ", " ft ", " featuring ", "(feat", "(ft", "[feat"):
        j = main.find(m)
        if j >= 0:
            main = main[:j]
    r = f" {main} "
    for a in (" & ", " and ", " und ", ", ", " x ", " vs. ", " vs ", " with ", " + "):
        r = r.replace(a, " | ")
    out = []
    for a in r.split("|"):
        n = norm(a)
        n = n[4:] if n.startswith("the ") else n
        if n:
            out.append(n)
    return sorted(set(out)) or [norm(artist)]


def name_key(artist: str, title: str) -> tuple[list[str], str, list[str]]:
    """(primary artists, base title, variant markers without 'duet')."""
    t, variant = split_title(title)
    return split_artists(artist), t, [v for v in variant if v != "duet"]


# ---------------------------------------------------------------- charts

_NOTE = re.compile(r"^[:*FRG][ \t]+(-?\d+)[ \t]+(-?\d+)[ \t]+(-?\d+)(?:[ \t](.*))?$")


def parse_chart(path: str) -> dict:
    """Headers, notes with times in seconds, lyric lines; enough for the facts, the diff summary
    and the page's lyric display."""
    text = cm.read_text(path)
    lines = cm.lines_of(text)
    hdr: dict[str, str] = {}
    for k, v in cm.headers(lines):
        hdr.setdefault(k, v)
    bpm = cm.num(hdr.get("BPM"))
    gap = cm.num(hdr.get("GAP")) or 0.0
    relative = (hdr.get("RELATIVE") or "").strip().lower() in ("yes", "on", "true")
    spb = 60.0 / (bpm * 4) if bpm else None
    notes, phrases = [], []
    voice, base = 1, 0
    voices: set[int] = set()
    cur: list = []

    def t(beat):
        return gap / 1000.0 + beat * spb if spb else None

    def flush():
        nonlocal cur
        if cur:
            phrases.append({"v": voice, "s": [[round(n["t"], 3), round(n["d"], 3), n["text"], n["kind"], n["pitch"]]
                                              for n in cur if n["t"] is not None]})
        cur = []

    # Not cm.lines_of: that strips trailing spaces, which belong to the syllables ("word ").
    for l in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if not l.strip() or l.startswith("#"):
            continue
        c = l[0]
        if c in ":*FRG" and len(l) > 1 and l[1] in " \t":
            m = _NOTE.match(l)
            if not m:
                continue
            beat, length, pitch = int(m.group(1)), int(m.group(2)), int(m.group(3))
            text_ = m.group(4) or ""
            b = base + beat
            n = {"kind": c, "beat": b, "len": length, "pitch": pitch, "text": text_, "voice": voice,
                 "t": t(b), "d": length * spb if spb else 0.0}
            notes.append(n)
            voices.add(voice)
            cur.append(n)
        elif c == "-":
            flush()
            if relative:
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
    media = {}
    for role, keys in cm.MEDIA_KEYS.items():
        for k in keys:
            if hdr.get(k):
                media[role] = hdr[k]
                break
    ends = [n["t"] + n["d"] for n in notes if n["t"] is not None]
    starts = [n["t"] for n in notes if n["t"] is not None]
    return {"headers": hdr, "bpm": bpm, "gap_ms": gap, "videogap": cm.num(hdr.get("VIDEOGAP")),
            "relative": relative, "notes": notes, "phrases": phrases, "media": media,
            "voices": sorted(voices), "duet": len(voices) > 1 or bool(hdr.get("DUETSINGERP1") or hdr.get("P1")),
            "golden": sum(n["kind"] in "*G" for n in notes),
            "freestyle": sum(n["kind"] in "FR" for n in notes),
            "first_note_s": min(starts) if starts else None, "last_note_s": max(ends) if ends else None}


# ---------------------------------------------------------------- scan

def scan(library: str) -> list[dict]:
    """Every chart under `library` (any depth), with its name key."""
    out = []
    for root, dirs, files in os.walk(library):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for f in sorted(files):
            if not f.lower().endswith(".txt") or f.startswith("."):
                continue
            p = os.path.join(root, f)
            try:
                lines = cm.lines_of(cm.read_text(p))
            except OSError:
                continue
            h: dict[str, str] = {}
            for k, v in cm.headers(lines[:80]):
                h.setdefault(k, v)
            if not h.get("TITLE") or not (h.get("MP3") or h.get("AUDIO") or h.get("BPM")):
                continue   # not a chart (a readme, a license ...)
            artists, title, variant = name_key(h.get("ARTIST", ""), h["TITLE"])
            out.append({"chart": p, "rel": os.path.relpath(p, library), "dir": os.path.relpath(root, library),
                        "artist": h.get("ARTIST", ""), "title": h["TITLE"],
                        "artists": artists, "tkey": title, "variant": variant})
    return out


def group(entries: list[dict]) -> list[dict]:
    """Union of entries sharing (artist, title, variant) for any primary artist; groups of 2+."""
    parent = list(range(len(entries)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    first: dict[str, int] = {}
    for i, e in enumerate(entries):
        if not e["tkey"]:
            continue
        for a in e["artists"]:
            k = f"{a}\x01{e['tkey']}\x01{','.join(e['variant'])}"
            if k in first:
                parent[find(i)] = find(first[k])
            else:
                first[k] = i
    buckets: dict[int, list[dict]] = {}
    for i, e in enumerate(entries):
        buckets.setdefault(find(i), []).append(e)
    groups = []
    for members in buckets.values():
        if len(members) < 2:
            continue
        members.sort(key=lambda e: (len(e["dir"]), len(e["rel"]), e["rel"].casefold()))
        m0 = members[0]
        name = os.path.basename(m0["dir"]) if m0["dir"] not in (".", "") else f"{m0['artist']} - {m0['title']}"
        key = "\x01".join(sorted(e["rel"] for e in members))
        groups.append({"id": hashlib.sha1(key.encode()).hexdigest()[:12], "name": name,
                       "members": [e["rel"] for e in members]})
    groups.sort(key=lambda g: g["name"].casefold())
    return groups


def explicit_groups(library: str, spec) -> list[dict]:
    """Groups given by hand instead of found by group(): `spec` is a list (or {"groups": [...]})
    of {"members": [chart path relative to the library, ...], "name": optional}. Ids are made as
    in group(), so a group that group() would also find gets the same id. Raises ValueError when
    a chart is missing, a chart is listed twice, or a group has fewer than 2 or more than 9."""
    items = spec.get("groups") if isinstance(spec, dict) else spec
    if not isinstance(items, list) or not items:
        raise ValueError("expected a non-empty list of groups (or {\"groups\": [...]})")
    lib = os.path.realpath(library)
    groups, seen, problems = [], set(), []
    for n, it in enumerate(items, 1):
        members = it.get("members") if isinstance(it, dict) else None
        if not isinstance(members, list) or not 2 <= len(members) <= 9 or not all(isinstance(m, str) for m in members):
            problems.append(f"group {n}: needs 'members', a list of 2 to 9 chart paths")
            continue
        for m in members:
            p = os.path.realpath(os.path.join(lib, m))
            if not cm.under(p, (lib,)) or not os.path.isfile(p):
                problems.append(f"group {n}: chart not found in the library: {m}")
            if m in seen:
                problems.append(f"group {n}: chart listed more than once: {m}")
            seen.add(m)
        d0 = os.path.dirname(members[0])
        name = it.get("name") or (os.path.basename(d0) if d0 else os.path.splitext(members[0])[0])
        key = "\x01".join(sorted(members))
        groups.append({"id": hashlib.sha1(key.encode()).hexdigest()[:12], "name": str(name), "members": list(members)})
    if problems:
        raise ValueError("\n".join(problems))
    groups.sort(key=lambda g: g["name"].casefold())
    return groups


# ---------------------------------------------------------------- chart comparison

def _words(ch: dict) -> list[str]:
    """The sung words, line by line (a line break separates words even without a space)."""
    s = " ".join("".join(x[2] for x in ph["s"]) for ph in ch["phrases"])
    return norm(s.replace("~", "")).split()


def compare(a: dict, b: dict) -> dict:
    """How chart b differs from chart a, in plain words."""
    na, nb = a["notes"], b["notes"]
    out: dict = {"notes_a": len(na), "notes_b": len(nb)}
    sig = lambda n: (n["kind"], n["beat"], n["len"], n["pitch"], n["text"].strip(), n["voice"])  # noqa: E731
    same_body = [sig(n) for n in na] == [sig(n) for n in nb]
    same_timing_hdr = a["bpm"] == b["bpm"] and a["gap_ms"] == b["gap_ms"]
    wa, wb = _words(a), _words(b)
    lyr = difflib.SequenceMatcher(None, wa, wb, autojunk=False).ratio() if (wa or wb) else 1.0
    out["lyrics_similarity"] = round(lyr, 3)
    out["words_a"], out["words_b"] = len(wa), len(wb)
    if same_body and same_timing_hdr:
        out.update(kind="identical", summary="identical notes and timing")
        return out
    if same_body:
        d = (b["gap_ms"] - a["gap_ms"]) if a["bpm"] == b["bpm"] else None
        out.update(kind="shifted", shift_ms=d,
                   summary=(f"same notes; only #GAP differs (shifted by {d:+.0f} ms)" if d is not None
                            else f"same notes; BPM differs ({a['bpm']} vs {b['bpm']})"))
        return out
    # Same syllables and pitches in the same order, but other times?
    ka = [(n["text"].strip().lower(), n["pitch"] % 12, n["voice"]) for n in na]
    kb = [(n["text"].strip().lower(), n["pitch"] % 12, n["voice"]) for n in nb]
    if ka == kb and na and all(n["t"] is not None for n in na + nb):
        offs = [y["t"] - x["t"] for x, y in zip(na, nb)]
        med = statistics.median(offs)
        spread = max(abs(o - med) for o in offs)
        out["shift_ms"] = round(med * 1000)
        if spread < 0.03:
            out.update(kind="shifted", summary=f"same notes; all timing shifted by {med * 1000:+.0f} ms")
        else:
            out.update(kind="retimed", summary=f"same syllables and pitches, timing differs "
                                               f"(median {med * 1000:+.0f} ms, up to {spread:.1f} s apart)")
        return out
    sm = difflib.SequenceMatcher(None, ka, kb, autojunk=False)
    out["note_similarity"] = round(sm.ratio(), 3)
    if lyr >= 0.95:
        out.update(kind="same_lyrics", summary=f"same lyrics, different chart "
                                               f"({len(na)} vs {len(nb)} notes, {sm.ratio():.0%} of notes alike)")
    elif lyr >= 0.6:
        out.update(kind="lyrics_differ", summary=f"lyrics partly differ ({lyr:.0%} alike: {len(wa)} vs {len(wb)} words), "
                                                 f"{len(na)} vs {len(nb)} notes")
    else:
        out.update(kind="different", summary=f"mostly different lyrics ({lyr:.0%} alike: {len(wa)} vs {len(wb)} words)")
    if a["duet"] != b["duet"]:
        out["summary"] += "; one is a duet chart"
    out["unified"] = list(difflib.unified_diff(
        [" ".join(wa[i:i + 12]) for i in range(0, len(wa), 12)],
        [" ".join(wb[i:i + 12]) for i in range(0, len(wb), 12)], "A", "this", n=0, lineterm=""))[:200]
    return out


# ---------------------------------------------------------------- suggestion (a hint only)

def suggest(entries: list[dict]) -> dict:
    """A hint which entry to keep, from the facts the page shows. Never applied by itself."""
    ok = [e for e in entries if not e.get("error")]
    if len(ok) < 2:
        return {"kind": "none", "text": "not enough readable entries to compare"}
    duets = {e["duet"] for e in ok}
    diffs = [e.get("diff") or {} for e in ok[1:]]
    if len(duets) > 1:
        return {"kind": "keep_all", "text": "one is a duet chart and one is solo: usually both are worth keeping"}
    if any(d.get("kind") == "different" for d in diffs):
        return {"kind": "keep_all", "text": "mostly different lyrics: possibly really different songs or versions"}
    lens = [e["audio_len_s"] for e in ok if e.get("audio_len_s")]
    if len(lens) == len(ok) and max(lens) - min(lens) > max(30.0, 0.15 * min(lens)):
        return {"kind": "keep_all", "text": f"audio lengths differ a lot ({', '.join(fmt_t(x) for x in lens)}): "
                                            "maybe an extended/album and a radio version"}

    def score(e):
        s = 0.0
        if e.get("video"):
            s += 3 + (e["video"].get("height") or 0) / 1080
        if e.get("audio_ok"):
            s += 2
        s += min(e.get("kbps") or 0, 320) / 160
        s += min(e["notes"], 1500) / 1500
        if e.get("fits") is False:
            s -= 2
        if e.get("cover"):
            s += 0.3
        return s
    ranked = sorted(ok, key=score, reverse=True)
    best, second = ranked[0], ranked[1]

    def pros(x, y):
        """What x has that y has not."""
        why = []
        hx, hy = (x.get("video") or {}).get("height") or 0, (y.get("video") or {}).get("height") or 0
        if x.get("video") and not y.get("video"):
            why.append("has a video")
        elif hx > hy and x.get("video"):
            why.append(f"better video ({hx}p vs {hy}p)")
        if (x.get("kbps") or 0) > (y.get("kbps") or 0) + 16:
            why.append(f"higher audio bitrate ({x['kbps']} vs {y.get('kbps') or '?'} kbps)")
        if x["notes"] > y["notes"] * 1.05:
            why.append(f"more notes ({x['notes']} vs {y['notes']})")
        if y.get("fits") is False and x.get("fits") is not False:
            why.append(f"{y['letter']}'s notes run past its audio")
        if x.get("cover") and not y.get("cover"):
            why.append("has a cover")
        return why
    why, against = pros(best, second), pros(second, best)
    if not why:
        return {"kind": "unclear", "text": "no clear winner by the facts; listen", "entry": best["rel"]}
    text = f"keep {best['letter']}: " + ", ".join(why)
    if against:
        text += f"; but {second['letter']} " + ", ".join(against) + " (close call, listen)"
    return {"kind": "keep_one", "entry": best["rel"], "label": best["letter"], "text": text}


def fmt_t(s: float | None) -> str:
    if s is None:
        return "?"
    return f"{int(s // 60)}:{int(s % 60):02d}"
