"""apply_choices.py --in-library: applies the choices of compare_server.py --in-library (stdlib only).

  python3 tools/library-compare/apply_choices.py --in-library --library DIR --extras DIR
      [--choices FILE]            # dry run: print exactly what would move, change nothing
  python3 tools/library-compare/apply_choices.py --in-library --library DIR --extras DIR --apply

Per group in the choices file (default: DIR/../reviews/version-choices.json):

  keep_one / drop  (drop: any subset kept, e.g. "keep B and C" of three or more entries)
                   every entry that is not kept is MOVED (never deleted, never copied) to
                   EXTRAS/duplicates/<group name>/<entry folder name>/, with a note file
                   EXTRAS/duplicates/<group name>/<entry folder name>.why.txt saying what was
                   kept, why and when. If the entry's folder holds no other chart, the whole
                   folder moves. If it also holds a chart that stays (a solo and a duet chart
                   side by side, say), only the dropped chart moves, plus the media files that
                   no remaining chart of that folder refers to.
  keep_all         nothing is changed. Entries without #RENDITION are listed with a suggested
                   version tag that would tell them apart in the song list (not written).
                   (#VERSION is the file-format version, never a song version.)
  skip             nothing.

Safety: every move is checked before anything is done; if a target exists, a source is missing,
a kept chart is missing, or a move would cross file systems, the run refuses and changes
nothing. Applied groups are recorded in <choices>.applied.json and skipped later; a move that
was done before an interruption (source gone, target there) is recognised and completed, so
the run can simply be started again.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as cm  # noqa: E402
import versions as vs  # noqa: E402
import versions_server as vsrv  # noqa: E402

LIB = EXTRAS = ""


def safe(name: str) -> str:
    """A folder name from a group name: no path separators or characters Windows refuses."""
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name).strip().rstrip(".")
    return s[:150] or "unnamed"


def load_json(p: str, default):
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return default


def same_fs(a: str, b: str) -> bool:
    while not os.path.exists(b):
        b = os.path.dirname(b)
    return os.stat(a).st_dev == os.stat(b).st_dev


class Plan:
    def __init__(self, gid: str, entry: dict):
        self.gid, self.entry = gid, entry
        self.moves: list[tuple[str, str]] = []   # (source, target); a pair already done is in .done
        self.done: list[tuple[str, str]] = []
        self.notes: list[tuple[str, str]] = []   # (path, text)
        self.info: list[str] = []
        self.block: list[str] = []


def letter(entry: dict, rel: str) -> str:
    return (entry.get("letters") or {}).get(rel, "?")


def plan_group(gid: str, entry: dict, now: str) -> Plan:
    pl = Plan(gid, entry)
    keep, drop = entry.get("keep") or [], entry.get("drop") or []
    if not keep:
        pl.block.append("the choice keeps nothing; refusing to move every copy away")
        return pl
    # The choices file is a file on disk: every path in it must be one of the group's members,
    # a chart inside the library, before anything is moved.
    members = entry.get("members") or []
    for rel in list(keep) + list(drop):
        if (not isinstance(rel, str) or rel not in members or os.path.isabs(rel)
                or not cm.under(os.path.join(LIB, rel), (LIB,)) or not rel.lower().endswith(".txt")):
            pl.block.append(f"not a chart of this group inside the library: {rel!r}")
    if not pl.block and set(keep) & set(drop):
        pl.block.append("an entry is both kept and moved away")
    if pl.block:
        return pl
    for k in keep:
        if not os.path.isfile(os.path.join(LIB, k)):
            pl.block.append(f"kept chart missing: {k} (the library changed since the choice; choose again)")
    gdir = os.path.join(EXTRAS, "duplicates", safe(entry["name"]))
    kept_desc = ", ".join(f"{letter(entry, k)} {k}" for k in keep)
    for rel in drop:
        chart = os.path.join(LIB, rel)
        folder = os.path.dirname(chart)
        if os.path.realpath(folder) == os.path.realpath(LIB):
            pl.block.append(f"{rel} is directly in the library folder, not in a song folder; move it by hand")
            continue
        target_dir = os.path.join(gdir, os.path.basename(folder))
        why = (f"Moved here by tools/library-compare (apply_choices.py --in-library) on {now}.\n"
               f"Song: {entry['name']}\n"
               f"Moved: {letter(entry, rel)} {rel}\n"
               f"From: {folder}\n"
               f"Kept in the library: {kept_desc}\n"
               f"Choice: {entry['choice']} (made {entry.get('time', '?')})\n"
               + (f"Note: {entry['note']}\n" if entry.get("note") else "")
               + (f"Suggestion shown on the page: {entry['suggestion']}\n" if entry.get("suggestion") else "")
               + "To undo: move what is next to this note back to the folder named under From, "
                 "then rescan the library.\n")
        note = target_dir + ".why.txt"
        if not os.path.exists(chart):
            # Restart after an interruption: the move happened, its record did not.
            moved = os.path.join(target_dir, os.path.basename(chart))
            if os.path.exists(moved):
                pl.done.append((chart, moved))
                if not os.path.exists(note):
                    pl.notes.append((note, why))
                continue
            pl.block.append(f"chart to move is missing and not found in {target_dir}: {rel}")
            continue
        others = [n for n in os.listdir(folder) if n.lower().endswith(".txt") and n != os.path.basename(chart)
                  and os.path.join(os.path.relpath(folder, LIB), n) not in drop]
        if not others:
            if os.path.exists(target_dir):
                pl.block.append(f"target exists: {target_dir}")
            pl.moves.append((folder, target_dir))
        else:
            # Shared folder: the chart and the files only it refers to.
            used = set()
            for n in others:
                for v in vs.parse_chart(os.path.join(folder, n))["media"].values():
                    p = cm.resolve(folder, v)
                    if p:
                        used.add(os.path.basename(p))
            mine = {os.path.basename(chart)}
            for v in vs.parse_chart(chart)["media"].values():
                p = cm.resolve(folder, v)
                if p and os.path.basename(p) not in used:
                    mine.add(os.path.basename(p))
            pl.info.append(f"{os.path.relpath(folder, LIB)} also holds {', '.join(sorted(others))}, which stays; "
                           f"only {len(mine)} file(s) move" + (f" (shared media stays: {', '.join(sorted(used))})" if used else ""))
            # The chart last: if the run is interrupted, a chart still in place means "not done"
            # (its media that already moved are no longer found here and are simply not listed).
            for n in sorted(mine, key=lambda n: (n == os.path.basename(chart), n)):
                t = os.path.join(target_dir, n)
                if os.path.exists(t):
                    pl.block.append(f"target exists: {t}")
                pl.moves.append((os.path.join(folder, n), t))
        if os.path.exists(note):
            pl.block.append(f"target exists: {note}")
        pl.notes.append((note, why))
    for s, t in pl.moves:
        if not same_fs(s, t):
            pl.block.append(f"{s} and {t} are on different file systems; a move would be a copy + delete, refusing")
    targets = [t for _, t in pl.moves]
    if len(set(targets)) != len(targets):
        pl.block.append("two entries would move to the same target (same folder name); move them by hand")
    return pl


def version_tags(entry: dict) -> list[str]:
    """Suggested #RENDITION values that would tell kept-together entries apart (printed only).
    #VERSION is the chart file-format version, so it is never suggested here."""
    out = []
    facts = []
    for rel in entry.get("keep") or []:
        p = os.path.join(LIB, rel)
        if not os.path.isfile(p):
            continue
        ch = vs.parse_chart(p)
        a = cm.resolve(os.path.dirname(p), ch["media"].get("audio"))
        dur = cm.ffprobe(a).get("duration_s") if a else None
        facts.append((rel, ch, dur))
    durs = [d for _, _, d in facts if d]
    for rel, ch, dur in facts:
        h = ch["headers"]
        if h.get("RENDITION"):
            out.append(f"    {letter(entry, rel)} {rel}: has #RENDITION:{h['RENDITION']}")
            continue
        tag = "Duet" if ch["duet"] and not all(c["duet"] for _, c, _ in facts) else None
        if not tag and dur and len(durs) > 1 and max(durs) - min(durs) > 10:
            tag = "Long version" if dur == max(durs) else "Short version" if dur == min(durs) else None
        out.append(f"    {letter(entry, rel)} {rel}: " + (f"could get #RENDITION:{tag}" if tag else
                                                           "no obvious tag; e.g. #RENDITION:<what makes it different>")
                   + (f"  (audio {vs.fmt_t(dur)})" if dur else ""))
    return out


def main(argv=None):
    global LIB, EXTRAS
    ap = argparse.ArgumentParser(prog="apply_choices.py --in-library", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--in-library", action="store_true", required=True)
    ap.add_argument("--library", required=True, help="the library folder the choices were made in")
    ap.add_argument("--extras", required=True, help="the extras folder; losers go to EXTRAS/duplicates/")
    ap.add_argument("--choices", help="choices file (default: LIBRARY/../reviews/version-choices.json)")
    ap.add_argument("--apply", action="store_true", help="really move; without it this is a dry run")
    ap.add_argument("--dry-run", action="store_true", help="the default; accepted for symmetry")
    a = ap.parse_args(argv)
    if a.apply and a.dry_run:
        sys.exit("--apply and --dry-run contradict each other")
    LIB = os.path.realpath(a.library)
    EXTRAS = os.path.realpath(a.extras)
    if not os.path.isdir(LIB):
        sys.exit(f"--library {a.library}: not a folder")
    if cm.under(EXTRAS, (LIB,)) or EXTRAS == LIB:
        sys.exit("--extras must not be inside the library")
    choices = os.path.realpath(a.choices or vsrv.default_choices(LIB))
    data = load_json(choices, None)
    if data is None:
        sys.exit(f"no choices file at {choices}")
    if data.get("kind") != "in-library-versions":
        sys.exit(f"{choices} is not a choices file of compare_server.py --in-library")
    if data.get("library") and os.path.realpath(data["library"]) != LIB:
        sys.exit(f"the choices were made for library {data['library']}, not {LIB}; refusing")
    state_path = choices[:-5] + ".applied.json" if choices.endswith(".json") else choices + ".applied.json"
    state = load_json(state_path, {"library": LIB, "groups": {}})
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    todo: list[Plan] = []
    counts = {"keep_all": 0, "skip": 0, "applied": 0}
    tags: list[str] = []
    for gid, entry in sorted(data.get("choices", {}).items(), key=lambda x: x[1]["name"].casefold()):
        kind = entry["choice"]
        if kind in ("keep_all", "skip"):
            counts[kind] += 1
            if kind == "keep_all":
                tags.append(f"  {entry['name']}")
                tags += version_tags(entry)
            continue
        if kind not in ("keep_one", "drop"):
            print(f"[{entry['name']}] unknown choice {kind!r}, ignored")
            continue
        if len(entry.get("keep") or []) > 1:   # a chosen subset (drop): the kept ones stay side by side
            tags.append(f"  {entry['name']} (the entries that stay)")
            tags += version_tags(entry)
        done = state["groups"].get(gid)
        if done and sorted(done["drop"]) == sorted(entry["drop"]):
            counts["applied"] += 1
            continue
        pl = plan_group(gid, entry, now)
        if done:
            pl.block.append(f"a different choice was applied {done['time']} (moved {', '.join(done['drop'])}); "
                            "undo it by hand first")
        todo.append(pl)
    for pl in todo:
        e = pl.entry
        print(f"[{e['name']}] keep {', '.join(letter(e, k) + ' ' + k for k in e['keep'])}")
        for s, t in pl.done:
            print(f"  ALREADY MOVED {os.path.relpath(s, LIB)} (found at {t})")
        for s, t in pl.moves:
            print(f"  MOVE   {s}\n      -> {t}")
        for p, _ in pl.notes:
            print(f"  NOTE   {p}")
        for i in pl.info:
            print(f"  INFO   {i}")
        for b in dict.fromkeys(pl.block):
            print(f"  BLOCKED {b}")
    print(f"\n{len(todo)} group(s) to apply, {counts['applied']} already applied, "
          f"{counts['keep_all']} kept as they are, {counts['skip']} skipped.")
    if tags:
        print("\nKept together (nothing is changed; a #RENDITION tag would tell them apart in the song list):")
        print("\n".join(tags))
    blocked = [pl for pl in todo if pl.block]
    if blocked:
        print(f"\n{len(blocked)} group(s) blocked: refusing to run; nothing was changed.")
        sys.exit(2)
    if not a.apply:
        print("\ndry run: nothing was changed. Add --apply to move the folders listed above.")
        return
    for pl in todo:
        e = pl.entry
        print(f"applying {e['name']} ...", flush=True)
        for s, t in pl.moves:
            if os.path.exists(t):
                raise RuntimeError(f"target appeared: {t}")
            os.makedirs(os.path.dirname(t), exist_ok=True)
            os.rename(s, t)
        for p, text in pl.notes:
            if not os.path.exists(p):
                with open(p, "x", encoding="utf-8") as f:
                    f.write(text)
        state["groups"][pl.gid] = {"name": e["name"], "keep": e["keep"], "drop": e["drop"],
                                   "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
                                   "moves": [[s, t] for s, t in pl.moves + pl.done]}
        state["library"] = LIB
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=1, ensure_ascii=False)
        os.replace(tmp, state_path)
    print(f"done; record in {state_path}. Rescan the library in the game so it picks up the change.")


if __name__ == "__main__":
    main()
