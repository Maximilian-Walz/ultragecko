"""Shared helpers for the library-compare tools (stdlib only).

Reads a merge plan written by `ultragecko library plan` (PLAN_DIR/plan.json) and locates every
copy of a duplicate group after `ultragecko library apply ... --duplicates`: the winner in
LIBRARY/<song dir>/ and the non-identical losers in
EXTRAS/duplicates/<group id:05> <group name>/<origin> <n>/ (as consolidate/apply.rs
copy_duplicates lays them out: n counts all losers of the group, identical ones included, from 1).
Nothing here writes anywhere.

The three locations default to the repository's .data/library-plan, library and library-extras
and can be changed with configure() (the tools' --plan-dir/--library/--extras options).
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import subprocess
import threading
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
ORIGIN_HEADER = "ULTRAGECKO-ORIGIN"

# Set by configure(); module-level so the tools can read them as cm.LIB etc.
PLAN_DIR = PLAN = CHOICES = LIB = EXTRAS = DUPS = ORIGINALS = ""


def configure(plan_dir: str | None = None, library: str | None = None, extras: str | None = None):
    """Where the plan, the merged library and its extras folder are (None: the default)."""
    global PLAN_DIR, PLAN, CHOICES, LIB, EXTRAS, DUPS, ORIGINALS
    PLAN_DIR = os.path.abspath(plan_dir or os.path.join(ROOT, ".data", "library-plan"))
    PLAN = os.path.join(PLAN_DIR, "plan.json")
    CHOICES = os.path.join(PLAN_DIR, "compare-choices.json")
    LIB = os.path.realpath(library or os.path.join(ROOT, "library"))
    EXTRAS = os.path.realpath(extras or os.path.join(ROOT, "library-extras"))
    DUPS = os.path.join(EXTRAS, "duplicates")
    ORIGINALS = os.path.join(EXTRAS, "originals")


configure()


def add_location_args(ap: argparse.ArgumentParser):
    rel = lambda p: os.path.relpath(p, os.getcwd())  # noqa: E731
    ap.add_argument("--plan-dir", default=PLAN_DIR,
                    help=f"the PLAN_DIR given to `ultragecko library plan --out` (default: {rel(PLAN_DIR)})")
    ap.add_argument("--library", default=LIB,
                    help=f"the merged library, `library plan --into` (default: {rel(LIB)})")
    ap.add_argument("--extras", default=EXTRAS,
                    help="the extras folder next to it, holding duplicates/ and originals/ "
                         f"(default: {rel(EXTRAS)})")


def display(p: str) -> str:
    """A path for messages: relative to the repository when under it, else absolute."""
    ap = os.path.abspath(p)
    return os.path.relpath(ap, ROOT) if ap == ROOT or ap.startswith(ROOT + os.sep) else ap


MEDIA_KEYS = {"audio": ("AUDIO", "MP3"), "video": ("VIDEO",), "cover": ("COVER",),
              "background": ("BACKGROUND",), "vocals": ("VOCALS",), "instrumental": ("INSTRUMENTAL",)}


def load_plan(path: str | None = None) -> dict:
    with open(path or PLAN, encoding="utf-8") as f:
        return json.load(f)


# ---------------------------------------------------------------- groups and copies

def origin_lost(plan: dict, g: dict, origin: str) -> bool:
    """A non-identical copy from `origin` lost to a winner from another origin."""
    C = plan["candidates"]
    if C[g["winner"]]["origin"] == origin:
        return False
    return any(C[l["candidate"]]["origin"] == origin and l["relation"] != "identical" for l in g["losers"])


def quality_groups(plan: dict) -> list[dict]:
    """Groups where the planner had to pick between different copies (not only identical ones)."""
    return [g for g in plan["groups"] if any(l["relation"] != "identical" for l in g["losers"])]


def group_dup_dir(g: dict) -> str | None:
    """library-extras/duplicates/<id:05> <name>; found by its numeric prefix (the name went
    through naming::safe_component, so it is not recomputed here)."""
    prefix = f"{g['id']:05} "
    try:
        for n in os.listdir(DUPS):
            if n.startswith(prefix):
                return os.path.join(DUPS, n)
    except FileNotFoundError:
        pass
    return None


def song_of(plan: dict, cand: int) -> dict | None:
    for s in plan["songs"]:
        if s["candidate"] == cand:
            return s
    return None


def copies(plan: dict, g: dict) -> list[dict]:
    """Copy 0 is the current winner (in library/), then every non-identical loser (in duplicates/)."""
    C = plan["candidates"]
    w = C[g["winner"]]
    s = song_of(plan, g["winner"])
    out = [{
        "key": "w", "role": "winner", "candidate": w["id"], "origin": w["origin"],
        "label": f"{w['origin']} (current winner)", "relation": None, "reason": None,
        "folder": os.path.join(LIB, s["dir"]) if s else None,
        "chart": os.path.join(LIB, s["txt"]) if s else None,
        "source_txt": w["txt"], "song": s,
    }]
    gdir = group_dup_dir(g)
    for i, l in enumerate(g["losers"]):
        if l["relation"] == "identical":
            continue
        c = C[l["candidate"]]
        sub = f"{c['origin']} {i + 1}"
        folder = os.path.join(gdir, sub) if gdir else None
        out.append({
            "key": f"l{i}", "role": "loser", "candidate": c["id"], "origin": c["origin"],
            "label": sub, "relation": l["relation"], "reason": l["reason"],
            "folder": folder,
            "chart": os.path.join(folder, os.path.basename(c["txt"])) if folder else None,
            "source_txt": c["txt"], "song": None,
        })
    return out


def identical_losers(plan: dict, g: dict) -> list[dict]:
    C = plan["candidates"]
    return [{"origin": C[l["candidate"]]["origin"], "rel": C[l["candidate"]]["rel"]}
            for l in g["losers"] if l["relation"] == "identical"]


def origins_of(plan: dict, cands: list[int]) -> list[str]:
    """As the planner does: unique origins of the slot members, in source order."""
    C = plan["candidates"]
    srcs = sorted(C[c]["source"] for c in cands)
    out: list[str] = []
    for s in srcs:
        o = plan["sources"][s]["origin"]
        if o not in out:
            out.append(o)
    return out


# ---------------------------------------------------------------- charts

def read_text(path: str) -> str:
    b = open(path, "rb").read()
    if b.startswith(b"\xef\xbb\xbf"):
        b = b[3:]
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("cp1252", errors="replace")


def lines_of(text: str) -> list[str]:
    return [l.rstrip() for l in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]


def headers(lines: list[str]) -> list[tuple[str, str]]:
    out = []
    for l in lines:
        if l.startswith("#") and ":" in l:
            k, v = l[1:].split(":", 1)
            out.append((k.strip().upper(), v.strip()))
    return out


def num(v: str | None) -> float | None:
    if v is None:
        return None
    try:
        return float(v.replace(",", ".").strip())
    except ValueError:
        return None


def chart_facts(path: str) -> dict:
    lines = lines_of(read_text(path))
    h = dict(reversed(headers(lines)))   # first occurrence wins
    bpm, gap = num(h.get("BPM")), num(h.get("GAP")) or 0.0
    relative = (h.get("RELATIVE") or "").lower() == "yes"
    notes = golden = 0
    duet_markers = 0
    last_beat = None
    base = 0
    for l in lines:
        if not l or l.startswith("#"):
            continue
        t = l[0]
        if t in ":*FRG" and len(l) > 1 and l[1] == " ":
            p = l[2:].split(None, 3)
            try:
                beat, length = int(p[0]), int(p[1])
            except (ValueError, IndexError):
                continue
            notes += 1
            golden += t in "*G"
            end = base + beat + length
            last_beat = end if last_beat is None else max(last_beat, end)
        elif t == "-" and relative:
            p = l[1:].split()
            try:
                base += int(p[1]) if len(p) > 1 else int(p[0])
            except (ValueError, IndexError):
                pass
        elif t == "P" and l[1:].strip().isdigit():
            duet_markers += 1
            base = 0
        elif t == "E":
            break
    last_s = None
    if bpm and last_beat is not None:
        last_s = gap / 1000.0 + last_beat * 60.0 / (bpm * 4)
    media = {}
    for role, keys in MEDIA_KEYS.items():
        for k in keys:
            if h.get(k):
                media[role] = h[k]
                break
    return {"bpm": bpm, "gap_ms": gap, "videogap": num(h.get("VIDEOGAP")), "relative": relative,
            "notes": notes, "golden": golden, "duet_markers": duet_markers,
            "last_note_s": last_s, "media": media, "origin": h.get(ORIGIN_HEADER),
            "title": h.get("TITLE"), "artist": h.get("ARTIST")}


def resolve(folder: str, name: str | None) -> str | None:
    """File `name` in `folder`: exact, else case-insensitive (after NFC), else None."""
    if not name or not folder:
        return None
    p = os.path.join(folder, name)
    if os.path.isfile(p):
        return p
    key = unicodedata.normalize("NFC", name).casefold()
    try:
        for n in os.listdir(folder):
            if unicodedata.normalize("NFC", n).casefold() == key and os.path.isfile(os.path.join(folder, n)):
                return os.path.join(folder, n)
    except FileNotFoundError:
        pass
    return None


def chart_diff(a_path: str, b_path: str, max_lines: int = 400) -> dict:
    """Compares two charts after decoding and EOL/trailing-space normalisation. Headers are
    compared as key -> value (order ignored; the ULTRAGECKO-ORIGIN header is ignored), the
    body (notes, line breaks, lyrics) line by line."""
    def split(p):
        lines = [l for l in lines_of(read_text(p)) if l != ""]
        hdr: dict[str, str] = {}
        for l in lines:
            if l.startswith("#") and ":" in l:
                k, v = l[1:].split(":", 1)
                k = k.strip().upper()
                if k != ORIGIN_HEADER and k not in hdr:
                    hdr[k] = v.strip()
        return hdr, [l for l in lines if not l.startswith("#")]
    (ha, a), (hb, b) = split(a_path), split(b_path)
    headers = []
    for k in list(ha) + [k for k in hb if k not in ha]:
        if ha.get(k) != hb.get(k):
            headers.append({"key": k, "winner": ha.get(k), "this": hb.get(k)})
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    body = removed = added = 0
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op != "equal":
            removed += i2 - i1
            added += j2 - j1
            body += max(i2 - i1, j2 - j1)
    udiff = list(difflib.unified_diff(a, b, "current winner", "this copy", n=1, lineterm=""))
    return {"identical": body == 0 and not headers, "changed": body + len(headers),
            "body_changed": body, "removed": removed, "added": added, "headers": headers,
            "body_lines_winner": len(a), "body_lines_this": len(b),
            "unified": udiff[:max_lines], "truncated": len(udiff) > max_lines}


# ---------------------------------------------------------------- media probing
# Same rules as crates/server/src/consolidate/probe.rs (audio_playability / video_playability).

_probe_cache: dict = {}
_probe_lock = threading.Lock()


def ffprobe(path: str) -> dict:
    st = os.stat(path)
    key = (path, st.st_size, st.st_mtime_ns)
    with _probe_lock:
        if key in _probe_cache:
            return _probe_cache[key]
    f = {"container": "", "video_codec": None, "audio_codec": None, "width": None, "height": None,
         "duration_s": None, "bit_rate": None, "audio_bit_rate": None, "interlaced": False, "error": None}
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format",
                              "-show_streams", path], capture_output=True, timeout=60, stdin=subprocess.DEVNULL)
        j = json.loads(out.stdout or b"{}")
        fmt = j.get("format", {})
        f["container"] = fmt.get("format_name", "")
        f["duration_s"] = num(fmt.get("duration"))
        f["bit_rate"] = num(fmt.get("bit_rate"))
        for s in j.get("streams", []):
            attached = (s.get("disposition") or {}).get("attached_pic") == 1
            if s.get("codec_type") == "video" and not attached and f["video_codec"] is None:
                f["video_codec"], f["width"], f["height"] = s.get("codec_name"), s.get("width"), s.get("height")
                f["interlaced"] = s.get("field_order") in ("tt", "bb", "tb", "bt")
            elif s.get("codec_type") == "audio" and f["audio_codec"] is None:
                f["audio_codec"] = s.get("codec_name")
                f["audio_bit_rate"] = num(s.get("bit_rate"))
        if not j.get("format"):
            f["error"] = (out.stderr.decode(errors="replace").strip().splitlines() or ["ffprobe failed"])[-1]
    except Exception as e:  # noqa: BLE001
        f["error"] = f"cannot run ffprobe: {e}"
    with _probe_lock:
        _probe_cache[key] = f
    return f


def audio_playability(f: dict) -> str:
    if f.get("error"):
        return "none"
    codec = f.get("audio_codec")
    if not codec:
        return "none"
    parts = f.get("container", "").split(",")
    container_ok = any(c in parts for c in
                       ("mp3", "mp4", "mov", "m4a", "ogg", "webm", "matroska", "flac", "wav", "aac"))
    codec_ok = codec in ("mp3", "aac", "vorbis", "opus", "flac") or codec.startswith("pcm_")
    return "playable" if container_ok and codec_ok else "needs_conversion"


def video_playability(f: dict) -> str:
    if f.get("error"):
        return "none"
    codec = f.get("video_codec")
    if not codec or codec in ("mjpeg", "png", "bmp", "gif", "webp", "tiff"):
        return "none"
    parts = f.get("container", "").split(",")
    container_ok = any(c in parts for c in ("mp4", "mov", "webm", "matroska"))
    codec_ok = codec in ("h264", "vp8", "vp9", "av1")
    return "playable" if container_ok and codec_ok else "needs_conversion"


def conversion_args(role: str, f: dict) -> tuple[str, list[str]]:
    """The exact settings of planner::conversion (consolidate/planner.rs). '{in}'/'{out}' are placeholders."""
    args = ["-nostdin", "-hide_banner", "-v", "error", "-y"]
    parts = f.get("container", "").split(",")
    if role == "video":
        if any(c in parts for c in ("avi", "mpeg", "flv", "asf", "mpegts")):
            args += ["-fflags", "+genpts"]
        args += ["-i", "{in}", "-map", "0:v:0", "-map", "0:a:0?"]
        audio = ["-c:a", "copy"] if f.get("audio_codec") == "aac" else ["-c:a", "aac", "-b:a", "192k"]
        if f.get("video_codec") == "h264":
            args += ["-c:v", "copy"] + audio + ["-movflags", "+faststart", "{out}"]
            return f"remux video {f.get('video_codec')}/{parts[0]} into MP4 (no re-encoding)", args
        vf = ("yadif," if f.get("interlaced") else "") + "scale=trunc(iw/2)*2:trunc(ih/2)*2"
        args += ["-c:v", "libx264", "-preset", "slow", "-crf", "18", "-profile:v", "high",
                 "-pix_fmt", "yuv420p", "-vf", vf] + audio + \
                ["-max_muxing_queue_size", "1024", "-movflags", "+faststart", "{out}"]
        return (f"transcode video {f.get('video_codec')}/{parts[0]} {f.get('width')}x{f.get('height')} "
                f"to H.264 (libx264 slow CRF 18) + AAC 192k in MP4"), args
    args += ["-i", "{in}", "-map", "0:a:0", "-map_metadata", "0", "-c:a", "libmp3lame", "-q:a", "0",
             "-id3v2_version", "3", "-f", "mp3", "{out}"]
    return f"convert audio {f.get('audio_codec')} to MP3 (LAME VBR V0)", args


def under(path: str, roots: tuple[str, ...]) -> bool:
    rp = os.path.realpath(path)
    return any(rp.startswith(r + os.sep) for r in roots)
