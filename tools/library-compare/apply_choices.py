"""Applies the choices recorded by the compare page (stdlib only; ffmpeg/ffprobe for media checks).

  python3 tools/library-compare/apply_choices.py --dry-run     # print exactly what would happen
  python3 tools/library-compare/apply_choices.py               # do it
  (both take --plan-dir DIR --library DIR --extras DIR, as compare_server.py does)

With --in-library it applies the choices of compare_server.py --in-library instead (no plan;
a dry run unless --apply is given); see versions_apply.py.

Per choice in PLAN_DIR/compare-choices.json (LIBRARY and EXTRAS are --library and --extras):

  keep_winner  nothing to do.
  use_other    the current winner's folder LIBRARY/<dir> moves to
               EXTRAS/duplicates/<group>/<origin> (previous winner); the chosen copy's files
               move from EXTRAS/duplicates/<group>/<origin> <n>/ into a new LIBRARY/<dir>,
               and its chart is written there as UTF-8/LF with media headers pointing at the actual
               file names and #ULTRAGECKO-ORIGIN listing every origin of the group (as the planner
               does: unique origins in source order). The chosen copy's raw chart stays behind in
               duplicates as the record of the original.
  keep_both    the chosen copy's files move into a new folder LIBRARY/<dir> [<origin>] (the
               planner's naming for versions, naming::Taken::reserve: '<name> [<origin>]', else
               '<name> (2)', ...), its chart written as above with its own origin only; the
               winner's #ULTRAGECKO-ORIGIN is rewritten without that origin if no other copy of
               the winner's slot still carries it (the old chart is backed up first).

Nothing is ever deleted: files are moved (same file system, os.rename) and every rewritten chart
is backed up to PLAN_DIR/compare-apply/backup/. Media the chosen copy has that a browser
cannot play is converted with the planner's ffmpeg settings (consolidate/planner.rs conversion());
the original then moves to EXTRAS/originals/<dir>/. Missing or unreadable audio blocks the
choice.

Safety: everything is checked before anything is done; if any choice is blocked (a target
exists, a source is missing, audio is unplayable ...) the whole run refuses and changes nothing.
Applied groups are recorded in PLAN_DIR/compare-apply/applied.json and skipped on later
runs, so running again is a no-op.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import unicodedata

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as cm  # noqa: E402

STATE_DIR = os.path.join(cm.PLAN_DIR, "compare-apply")
APPLIED = os.path.join(STATE_DIR, "applied.json")
BACKUP = os.path.join(STATE_DIR, "backup")
MEDIA_HEADER_ROLE = {"MP3": "audio", "AUDIO": "audio", "VIDEO": "video", "COVER": "cover",
                     "BACKGROUND": "background", "VOCALS": "vocals", "INSTRUMENTAL": "instrumental"}
ENCODINGS = {"utf8": "utf-8", "utf8_bom": "utf-8-sig", "windows1252": "cp1252"}


def set_state_dir(d: str):
    global STATE_DIR, APPLIED, BACKUP
    STATE_DIR = os.path.abspath(d)
    APPLIED = os.path.join(STATE_DIR, "applied.json")
    BACKUP = os.path.join(STATE_DIR, "backup")


def rel(p: str) -> str:
    return cm.display(p)


def key(name: str) -> str:
    return unicodedata.normalize("NFC", name).casefold()


class Group:
    """Everything one choice will do, computed without touching anything."""

    def __init__(self, gid: int, name: str, kind: str):
        self.gid, self.name, self.kind = gid, name, kind
        self.ops: list[tuple] = []      # ("mkdir", p) ("move", a, b) ("write", path, text, from, notes)
        #                                 ("convert", src, out, args, what, original_dest, duration)
        #                                 ("backup", path, dest)
        self.warn: list[str] = []
        self.block: list[str] = []

    def print(self, dry: bool):
        head = f"[group {self.gid}] {self.name}: {self.kind}"
        print(head)
        for o in self.ops:
            if o[0] == "mkdir":
                print(f"  MKDIR    {rel(o[1])}")
            elif o[0] == "move":
                print(f"  MOVE     {rel(o[1])}\n        -> {rel(o[2])}")
            elif o[0] == "backup":
                print(f"  BACKUP   {rel(o[1])}\n        -> {rel(o[2])}")
            elif o[0] == "write":
                print(f"  WRITE    {rel(o[1])}  (chart from {rel(o[3])})")
                for n in o[4]:
                    print(f"           - {n}")
            elif o[0] == "convert":
                print(f"  CONVERT  {rel(o[1])}\n        -> {rel(o[2])}  [{o[4]}]")
                print(f"           original then moves to {rel(o[5])}")
        for w in self.warn:
            print(f"  WARNING  {w}")
        for b in self.block:
            print(f"  BLOCKED  {b}")


def load_json(p: str, default):
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return default


def chosen_copy(plan: dict, g: dict, entry: dict) -> dict | None:
    cps = cm.copies(plan, g)
    want = (entry.get("other") or {}).get("candidate")
    for cp in cps[1:]:
        if cp["key"] == entry.get("copy") and (want is None or cp["candidate"] == want):
            return cp
    return None


def build_chart(src_chart: str, encoding: str, folder: str, origins: list[str], renames: dict[str, str],
                gr: Group) -> tuple[str, list[str]]:
    """The chosen copy's chart, normalised: UTF-8 without BOM, LF, media headers naming the
    files as they are (or as converted), #ULTRAGECKO-ORIGIN set. `renames` maps an existing
    file name to its converted name."""
    raw = open(src_chart, "rb").read()
    enc = ENCODINGS.get(encoding, "utf-8-sig")
    try:
        text = raw.decode(enc)
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
        gr.warn.append(f"chart is not valid {enc}; decoded as Windows-1252")
    text = text.lstrip("﻿")
    notes = []
    if b"\r" in raw:
        notes.append("line endings CRLF -> LF")
    if encoding != "utf8":
        notes.append(f"encoding {encoding} -> UTF-8")
    lines = cm.lines_of(text)
    while lines and lines[-1] == "":
        lines.pop()
    out, last_header, existing_origins = [], -1, []
    for l in lines:
        if l.startswith("#") and ":" in l:
            k, v = l[1:].split(":", 1)
            ku = k.strip().upper()
            if ku == cm.ORIGIN_HEADER:
                existing_origins += [x.strip() for x in v.split(",") if x.strip()]
                continue
            if ku in MEDIA_HEADER_ROLE and v.strip():
                p = cm.resolve(folder, v.strip())
                if p is None:
                    if MEDIA_HEADER_ROLE[ku] == "audio":
                        gr.block.append(f"audio {v.strip()!r} not found in {rel(folder)}")
                    else:
                        notes.append(f"dropped #{ku}:{v.strip()} (file not found)")
                        continue
                else:
                    name = renames.get(os.path.basename(p), os.path.basename(p))
                    if name != v.strip():
                        notes.append(f"#{ku}:{v.strip()} -> #{ku}:{name}")
                        l = f"#{k}:{name}"
            out.append(l)
            last_header = len(out) - 1
        else:
            out.append(l)
    out = explicit_duet(out, notes)
    allo = list(origins)
    for o in existing_origins:
        if not any(a.lower() == o.lower() for a in allo):
            allo.append(o)
    out.insert(last_header + 1, f"#{cm.ORIGIN_HEADER}:{', '.join(allo)}")
    notes.append(f"#{cm.ORIGIN_HEADER}:{', '.join(allo)}")
    return "\n".join(out) + "\n", notes


def explicit_duet(lines: list[str], notes: list[str]) -> list[str]:
    """doctor.rs explicit_duet: a chart without P1/P2 whose notes restart once is a duet whose
    voice markers were lost: P1 before the first body line, P2 before the restart, line breaks
    directly before the restart removed. Relative charts are left alone, as the planner does."""
    if any(l[:1] == "P" and l[1:].strip().isdigit() for l in lines):
        return lines
    if any(l.upper().replace(" ", "") in ("#RELATIVE:YES", "#RELATIVE:ON", "#RELATIVE:TRUE") for l in lines):
        return lines
    body = next((i for i, l in enumerate(lines) if l and not l.startswith("#")), None)
    if body is None:
        return lines
    restarts, prev = [], None
    for i, l in enumerate(lines[body:], body):
        if l[:1] == "E":
            break
        if l[:1] in ":*FRG" and l[1:2] == " ":
            try:
                beat = int(l[2:].split()[0])
            except (ValueError, IndexError):
                continue
            if prev is not None and beat < prev:
                restarts.append(i)
            prev = beat
    if len(restarts) != 1:
        return lines
    at = restarts[0]
    drop = set()
    j = at
    while j > body:
        j -= 1
        if not lines[j].strip():
            continue
        if lines[j].lstrip().startswith("-"):
            drop.add(j)
            continue
        break
    out = []
    for i, l in enumerate(lines):
        if i == body:
            out.append("P1")
        if i == at:
            out.append("P2")
        if i not in drop:
            out.append(l)
    notes.append(f"explicit_duet: P1 before line {body + 1}, P2 before line {at + 1} (voice markers were lost)")
    return out


def plan_media(cp: dict, target_dir: str, orig_dir: str, gr: Group) -> dict[str, str]:
    """Moves (or converts) every file of the chosen copy except its chart into target_dir.
    Returns renames for converted files."""
    facts = cm.chart_facts(cp["chart"])
    renames: dict[str, str] = {}
    convert: dict[str, tuple[str, dict]] = {}
    for role in ("audio", "video", "vocals", "instrumental"):
        decl = facts["media"].get(role)
        if not decl:
            if role == "audio":
                gr.block.append("chosen copy has no #MP3/#AUDIO header")
            continue
        p = cm.resolve(cp["folder"], decl)
        if not p:
            continue  # reported by build_chart
        f = cm.ffprobe(p)
        play = cm.video_playability(f) if role == "video" else cm.audio_playability(f)
        if play == "playable":
            continue
        if play == "none":
            msg = f"{role} {os.path.basename(p)} is not playable ({f.get('error') or 'no ' + role + ' stream'})"
            (gr.block if role == "audio" else gr.warn).append(msg)
            continue
        convert[os.path.basename(p)] = (role, f)
    taken = {key(n) for n in os.listdir(cp["folder"])}
    for n in sorted(os.listdir(cp["folder"])):
        src = os.path.join(cp["folder"], n)
        if src == cp["chart"] or not os.path.isfile(src):
            continue
        if n.lower().endswith(".txt"):
            gr.warn.append(f"extra chart {n} in {rel(cp['folder'])} left where it is")
            continue
        if n in convert:
            role, f = convert[n]
            what, args = cm.conversion_args(role, f)
            stem = n.rsplit(".", 1)[0]
            new = f"{stem}.{'mp4' if role == 'video' else 'mp3'}"
            i = 2
            while key(new) in taken and new != n:
                new = f"{stem} ({i}).{'mp4' if role == 'video' else 'mp3'}"
                i += 1
            taken.add(key(new))
            renames[n] = new
            keep = os.path.join(orig_dir, n)
            if os.path.exists(keep):
                gr.block.append(f"original target exists: {rel(keep)}")
            gr.ops.append(("convert", src, os.path.join(target_dir, new), args, what, keep, f.get("duration_s")))
        else:
            gr.ops.append(("move", src, os.path.join(target_dir, n)))
    return renames


def plan_use_other(plan: dict, g: dict, entry: dict, gr: Group):
    C = plan["candidates"]
    cps = cm.copies(plan, g)
    w, cp = cps[0], chosen_copy(plan, g, entry)
    if not cp:
        gr.block.append(f"copy {entry.get('copy')} is not a losing copy of this group in the plan")
        return
    shared = [s for s in plan["songs"] if w["song"] and s["dir"] == w["song"]["dir"]]
    if len(shared) != 1:
        gr.block.append(f"{rel(w['folder']) if w['folder'] else '?'} holds {len(shared)} songs; "
                        f"swapping a shared folder is not supported, move by hand")
        return
    if not w["folder"] or not os.path.isdir(w["folder"]):
        gr.block.append(f"winner folder missing: {w['folder']}")
        return
    if not cp["folder"] or not os.path.isfile(cp["chart"]):
        gr.block.append(f"chosen copy's chart missing: {cp['chart']}")
        return
    if g["borrowed"]:
        gr.warn.append("the winner borrowed media from another copy (" + "; ".join(g["borrowed"]) +
                       "); it goes along to duplicates")
    gdir = os.path.dirname(cp["folder"])
    displaced = os.path.join(gdir, f"{C[g['winner']]['origin']} (previous winner)")
    if os.path.exists(displaced):
        gr.block.append(f"target exists: {rel(displaced)}")
    gr.ops.append(("move", w["folder"], displaced))
    gr.ops.append(("mkdir", w["folder"]))
    orig_dir = os.path.join(cm.ORIGINALS, w["song"]["dir"])
    renames = plan_media(cp, w["folder"], orig_dir, gr)
    members = [g["winner"]] + [l["candidate"] for l in g["losers"]]
    text, notes = build_chart(cp["chart"], C[cp["candidate"]]["encoding"], cp["folder"],
                              cm.origins_of(plan, members), renames, gr)
    target_chart = os.path.join(w["folder"], os.path.basename(w["song"]["txt"]))
    gr.ops.append(("write", target_chart, text, cp["chart"], notes))
    duet_warning(C[cp["candidate"]]["quality"], text, gr)
    done = {"origin_header", "eol", "utf8", "naming", "media_case", "drop_missing_media"}
    if any(n.startswith("explicit_duet") for n in notes):
        done.add("explicit_duet")
    gr.warn += [f"planner fix of the old winner not re-applied to this chart (check if it applies): "
                f"{f['rule']}: {f['before']} -> {f['after']}" for f in (w["song"]["fixes"] or [])
                if f["rule"] not in done]


def duet_warning(q: dict, text: str, gr: Group):
    if q.get("duet") and not any(l[:1] == "P" and l[1:].strip().isdigit() for l in text.split("\n")):
        gr.warn.append("the planner rates this chart a duet but it has no P1/P2 lines; it may load as a solo chart")


def reserve_dir(base: str, origin: str, taken: set[str]) -> str:
    """naming::Taken::reserve(base, false, Some('[origin]')) against the folders in LIBRARY."""
    if key(base) not in taken:
        return base
    cand = f"{base} [{origin}]"
    if key(cand) not in taken:
        return cand
    n = 2
    while key(f"{base} ({n})") in taken:
        n += 1
    return f"{base} ({n})"


def plan_keep_both(plan: dict, g: dict, entry: dict, gr: Group, taken: set[str]):
    C = plan["candidates"]
    cps = cm.copies(plan, g)
    w, cp = cps[0], chosen_copy(plan, g, entry)
    if not cp:
        gr.block.append(f"copy {entry.get('copy')} is not a losing copy of this group in the plan")
        return
    if not cp["folder"] or not os.path.isfile(cp["chart"]):
        gr.block.append(f"chosen copy's chart missing: {cp['chart']}")
        return
    base = w["song"]["dir"] if w["song"] else g["name"]
    name = reserve_dir(base, cp["origin"], taken)
    taken.add(key(name))
    target = os.path.join(cm.LIB, name)
    if os.path.exists(target):
        gr.block.append(f"target exists: {rel(target)}")
    gr.ops.append(("mkdir", target))
    renames = plan_media(cp, target, os.path.join(cm.ORIGINALS, name), gr)
    text, notes = build_chart(cp["chart"], C[cp["candidate"]]["encoding"], cp["folder"],
                              cm.origins_of(plan, [cp["candidate"]]), renames, gr)
    gr.ops.append(("write", os.path.join(target, os.path.basename(cp["chart"])), text, cp["chart"], notes))
    duet_warning(C[cp["candidate"]]["quality"], text, gr)
    # The winner's origins without the copy that now stands on its own.
    if w["chart"] and os.path.isfile(w["chart"]):
        rest = [g["winner"]] + [l["candidate"] for l in g["losers"] if l["candidate"] != cp["candidate"]]
        want = cm.origins_of(plan, rest)
        have = cm.chart_facts(w["chart"])["origin"]
        have_set = {x.strip().lower() for x in (have or "").split(",") if x.strip()}
        if have is not None and have_set != {x.lower() for x in want}:
            lines = cm.lines_of(cm.read_text(w["chart"]))
            while lines and lines[-1] == "":
                lines.pop()
            new = [f"#{cm.ORIGIN_HEADER}:{', '.join(want)}" if l.upper().startswith(f"#{cm.ORIGIN_HEADER}:") else l
                   for l in lines]
            bdir = os.path.join(BACKUP, f"{g['id']:05}")
            gr.ops.append(("backup", w["chart"], os.path.join(bdir, os.path.basename(w["chart"]))))
            if os.path.exists(os.path.join(bdir, os.path.basename(w["chart"]))):
                gr.block.append(f"backup target exists: {rel(os.path.join(bdir, os.path.basename(w['chart'])))}")
            gr.ops.append(("write", w["chart"], "\n".join(new) + "\n", w["chart"],
                           [f"#{cm.ORIGIN_HEADER}:{have} -> {', '.join(want)}"]))


def check_targets(gr: Group):
    """Every move/convert/write target must not exist (except a winner chart being rewritten
    after its backup, and folders created earlier in the same group)."""
    vacated: set[str] = set()   # folders moved away earlier in this group (their old contents are gone)

    def exists(p: str) -> bool:
        return os.path.exists(p) and p not in vacated and os.path.dirname(p) not in vacated

    for o in gr.ops:
        if o[0] == "move":
            if not os.path.exists(o[1]):
                gr.block.append(f"source missing: {rel(o[1])}")
            if exists(o[2]):
                gr.block.append(f"target exists: {rel(o[2])}")
            if os.path.isdir(o[1]):
                vacated.add(o[1])
        elif o[0] == "mkdir":
            if exists(o[1]):
                gr.block.append(f"target exists: {rel(o[1])}")
        elif o[0] == "convert":
            if exists(o[2]):
                gr.block.append(f"target exists: {rel(o[2])}")
            if shutil.which("ffmpeg") is None:
                gr.block.append("ffmpeg is not installed (needed to convert)")
        elif o[0] == "write":
            backed = any(b[0] == "backup" and b[1] == o[1] for b in gr.ops)
            if exists(o[1]) and not backed:
                gr.block.append(f"target exists: {rel(o[1])}")
    for o in gr.ops:
        if o[0] == "move" and os.path.exists(o[1]) and os.stat(o[1]).st_dev != os.stat(
                os.path.dirname(o[2]) if os.path.exists(os.path.dirname(o[2])) else cm.LIB).st_dev:
            gr.block.append(f"{rel(o[1])} and {rel(o[2])} are on different file systems")


def execute(gr: Group):
    for o in gr.ops:
        if o[0] == "mkdir":
            os.mkdir(o[1])
        elif o[0] == "move":
            if os.path.exists(o[2]):
                raise RuntimeError(f"target appeared: {o[2]}")
            os.rename(o[1], o[2])
        elif o[0] == "backup":
            os.makedirs(os.path.dirname(o[2]), exist_ok=True)
            shutil.copy2(o[1], o[2])
        elif o[0] == "write":
            tmp = o[1] + ".ultragecko-tmp"
            with open(tmp, "w", encoding="utf-8", newline="\n") as f:
                f.write(o[2])
            os.replace(tmp, o[1])
        elif o[0] == "convert":
            _, src, out, args, what, keep, dur = o
            tmp = out + ".ultragecko-tmp" + os.path.splitext(out)[1]
            a = [src if x == "{in}" else tmp if x == "{out}" else x for x in args]
            print(f"  converting {rel(src)} ({what})", flush=True)
            r = subprocess.run(["ffmpeg"] + a, stdin=subprocess.DEVNULL, capture_output=True)
            if r.returncode != 0:
                if os.path.exists(tmp):
                    os.remove(tmp)   # our own partial output, never a user file
                raise RuntimeError(f"ffmpeg failed: {r.stderr.decode(errors='replace').strip().splitlines()[-1:]}")
            f = cm.ffprobe(tmp)
            if f.get("error") or (dur and f.get("duration_s") and abs(dur - f["duration_s"]) > max(1.0, dur * 0.01)):
                raise RuntimeError(f"converted file is wrong ({f.get('error') or f.get('duration_s')}); left at {tmp}")
            os.rename(tmp, out)
            os.makedirs(os.path.dirname(keep), exist_ok=True)
            os.rename(src, keep)


def main():
    if "--in-library" in sys.argv[1:]:
        import versions_apply   # choices of compare_server.py --in-library; dry run unless --apply
        return versions_apply.main()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true", help="print what would be done, change nothing")
    cm.add_location_args(ap)
    ap.add_argument("--choices", help="choices file (default: PLAN_DIR/compare-choices.json)")
    ap.add_argument("--plan", help="plan file (default: PLAN_DIR/plan.json)")
    ap.add_argument("--state-dir", help="where applied.json and chart backups go "
                                        "(default: PLAN_DIR/compare-apply)")
    a = ap.parse_args()
    cm.configure(a.plan_dir, a.library, a.extras)
    a.choices = a.choices or cm.CHOICES
    set_state_dir(a.state_dir or os.path.join(cm.PLAN_DIR, "compare-apply"))
    plan = cm.load_plan(a.plan)
    data = load_json(a.choices, None)
    if data is None:
        sys.exit(f"no choices file at {a.choices}")
    if data.get("plan_id") != plan["id"]:
        sys.exit(f"choices were made for plan {data.get('plan_id')}, the plan is {plan['id']}; refusing")
    applied = load_json(APPLIED, {"plan_id": plan["id"], "groups": {}})
    if applied.get("plan_id") != plan["id"]:
        sys.exit(f"{APPLIED} belongs to another plan; refusing")
    taken = {key(n) for n in os.listdir(cm.LIB)}
    todo: list[Group] = []
    for gid, entry in sorted(data.get("choices", {}).items(), key=lambda x: int(x[0])):
        g = plan["groups"][int(gid)]
        gr = Group(g["id"], g["name"], entry["choice"] + (f" ({entry['other']['label']})" if entry.get("other") else ""))
        done = applied["groups"].get(gid)
        if entry["choice"] == "keep_winner":
            print(f"[group {gid}] {g['name']}: keep current winner, nothing to do")
            continue
        if done and done.get("choice") == entry["choice"] and done.get("copy") == entry.get("copy"):
            print(f"[group {gid}] {g['name']}: already applied {done['time']}, skipping")
            continue
        if done:
            gr.block.append(f"a different choice ({done['choice']} {done.get('copy') or ''}) was already applied "
                            f"{done['time']}; undo it by hand first")
        elif entry["choice"] == "use_other":
            plan_use_other(plan, g, entry, gr)
        elif entry["choice"] == "keep_both":
            plan_keep_both(plan, g, entry, gr, taken)
        else:
            gr.block.append(f"unknown choice {entry['choice']!r}")
        check_targets(gr)
        gr.block = list(dict.fromkeys(gr.block))
        todo.append(gr)
    for gr in todo:
        gr.print(a.dry_run)
    blocked = [gr for gr in todo if gr.block]
    if blocked:
        print(f"\n{len(blocked)} choice(s) blocked: refusing to run; nothing was changed.")
        sys.exit(2)
    if a.dry_run or not todo:
        print("\ndry run: nothing was changed." if a.dry_run else "\nnothing to do.")
        return
    os.makedirs(STATE_DIR, exist_ok=True)
    for gr in todo:
        print(f"applying group {gr.gid} {gr.name} ...", flush=True)
        execute(gr)
        entry = data["choices"][str(gr.gid)]
        applied["groups"][str(gr.gid)] = {"choice": entry["choice"], "copy": entry.get("copy"),
                                          "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
                                          "ops": [[o[0]] + [rel(x) for x in o[1:3] if isinstance(x, str)]
                                                  for o in gr.ops]}
        tmp = APPLIED + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(applied, f, indent=1, ensure_ascii=False)
        os.replace(tmp, APPLIED)
    print("done. Restart the game server (or rescan) so it picks up the changed folders.")


if __name__ == "__main__":
    main()
