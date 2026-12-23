"""Carries out the decisions made on the review page. A DRY RUN unless given --apply.

  python3 tools/library-review/apply.py --library DIR --proposals DIR --decisions FILE
      --staging DIR --safety DIR --backups DIR [--apply]

--safety   where moved-away entries go (e.g. EXTRAS/duplicates); each gets <group>/<folder>
           plus a .why.txt next to it, the same layout as tools/library-compare.
--backups  every chart is copied here (mirroring its library path) before it is edited; the
           log, the restart state and the temporary copies of staged songs live here too.

Order: (1) prepare: every staged song chosen on the page is copied to BACKUPS/install-tmp/ with
the chosen variant applied (header values, a media file taken from the library, files left out);
(2) retire: duplicates and the sources of staged songs move to --safety; (3) install: the
prepared folders are renamed into the library; (4) chart edits (backup first; UTF-8, line
endings, BOM and header order kept; only the touched lines change); (5) folder renames, only if
chosen on the page.

Before changing anything, every step is planned and every edit is tried in memory: a missing
file, an occupied target, a value that is no longer what the page showed, a move across file
systems, open conflicts, changed inputs or a path in the proposals or decisions that leads out
of the library / staging folder make the run refuse and change nothing. A run that
was interrupted can simply be started again: finished steps are recognised and skipped.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import review as rv  # noqa: E402

BOM = "﻿"


def safe(name: str) -> str:
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name).strip().rstrip(".")
    return s[:150] or "unnamed"


def same_fs(a: str, b: str) -> bool:
    while not os.path.exists(b):
        b = os.path.dirname(b)
    while not os.path.exists(a):
        a = os.path.dirname(a)
    return os.stat(a).st_dev == os.stat(b).st_dev


def read_chart(path: str) -> tuple[str, bool]:
    with open(path, "rb") as f:
        raw = f.read()
    text = raw.decode("utf-8")          # refuses (raises) on anything that is not UTF-8
    if text.startswith(BOM):
        return text[1:], True
    return text, False


def write_atomic(path: str, text: str, bom: bool) -> None:
    tmp = f"{path}.review-tmp"
    with open(tmp, "wb") as f:
        f.write(((BOM if bom else "") + text).encode("utf-8"))
        f.flush()
        os.fsync(f.fileno())
    try:
        shutil.copymode(path, tmp)
    except OSError:
        pass
    os.replace(tmp, path)


def inside(path: str, root: str) -> bool:
    """True if `path`, resolved (symlinks, ".."), is strictly inside `root` (also resolved)."""
    rp, rr = os.path.realpath(path), os.path.realpath(root)
    return rp != rr and rp.startswith(rr.rstrip(os.sep) + os.sep)


def plain_name(name) -> bool:
    """A single folder or file name: no separator, not "." or "..", not empty."""
    return (isinstance(name, str) and name not in ("", ".", "..") and "/" not in name
            and os.sep not in name and (os.altsep is None or os.altsep not in name) and "\x00" not in name)


def media_files(path: str) -> set[str]:
    """Names of the files a chart refers to (that exist next to it)."""
    folder = os.path.dirname(path)
    try:
        hdr = rv.parse_chart(read_chart(path)[0])["headers"]
    except (OSError, UnicodeDecodeError):
        return set()
    out = set()
    for k in ("MP3", "AUDIO", "VIDEO", "COVER", "BACKGROUND", "INSTRUMENTAL", "VOCALS"):
        p = rv.resolve(folder, hdr.get(k))
        if p:
            out.add(os.path.basename(p))
    return out


class Run:
    def __init__(self, a):
        self.a = a
        self.lib = os.path.realpath(a.library)
        self.block: list[str] = []
        self.block_keys: set[str] = set()
        self.info: list[str] = []
        self.steps: list[tuple] = []     # (kind, ...) in execution order
        self.log_lines: list[str] = []
        self.state_path = os.path.join(a.backups, "apply-state.json")
        self.state = rv.load_json(self.state_path, {}) or {}
        self.state.setdefault("prepared", {})
        self.state.setdefault("installed", [])
        self.state.setdefault("edited", {})
        self.state.setdefault("retired", [])
        self.state.setdefault("renamed", {})

    def log(self, s: str) -> None:
        print(s)
        self.log_lines.append(s)

    def save_state(self) -> None:
        if self.a.apply:
            rv.write_json_atomic(self.state_path, self.state)

    # ---------------------------------------------------------------- plan
    def plan(self, P: dict, dec: dict) -> dict:
        a = self.a
        pl = rv.compile_plan(P, dec)
        # proposals.json and the decisions are files on disk: every path in them must stay
        # inside the library / staging folder before anything is looked at or changed.
        if not self.check_paths(pl):
            return pl
        for c in pl["conflicts"]:
            self.block.append("conflict: " + c)
        self.check_inputs(P)
        now = rv.now()
        installs = pl["installs"]
        install_names = {i["staged"] for i in installs}
        tmp_root = os.path.join(a.backups, "install-tmp")

        # 1. prepare staged songs
        prepared = {}
        for ins in installs:
            name = ins["staged"]
            src = os.path.join(a.staging, name)
            tmp = os.path.join(tmp_root, name)
            final = os.path.join(self.lib, name)
            prepared[name] = tmp
            if name in self.state["installed"]:
                if not os.path.isdir(final):
                    self.block.append(f"{name}: recorded as installed but {final} is missing")
                continue
            if os.path.isdir(tmp) and self.state["prepared"].get(name):
                continue
            if not os.path.isdir(src):
                self.block.append(f"staged folder missing: {src}")
                continue
            files = [f for f in ins["files"] if f not in (ins.get("skip") or [])]
            for f in files:
                if not os.path.isfile(os.path.join(src, f)):
                    self.block.append(f"staged file missing: {name}/{f}")
            for dst_name, lib_rel in (ins.get("media") or {}).items():
                if not os.path.isfile(os.path.join(self.lib, lib_rel)):
                    self.block.append(f"{name}: media for the chosen alternative not found in the library: {lib_rel}")
            for f, hv in (ins.get("header") or {}).items():
                if f not in files:
                    self.block.append(f"{name}: header change for a file that is not installed: {f}")
                for k, v in (hv or {}).items():
                    try:
                        rv.check_text(f"{name}/{f}: #{k}", k)
                        rv.check_text(f"{name}/{f}: #{k}", v)
                    except rv.EditError as ex:
                        self.block.append(str(ex))
            self.steps.append(("prepare", ins, src, tmp))

        # 2. retire
        by_folder: dict = {}
        for e in pl["retire"]:
            by_folder.setdefault(os.path.dirname(e["chart"]), []).append(e)
        retiring = {e["chart"] for e in pl["retire"]}
        freed = set()
        targets = []
        for folder_rel, es in sorted(by_folder.items()):
            folder = os.path.join(self.lib, folder_rel)
            if not folder_rel or os.path.realpath(folder) == self.lib:
                self.block.append(f"{es[0]['chart']} is not inside a song folder; move it by hand")
                continue
            group = es[0]["group"]
            gdir = os.path.join(a.safety, safe(group))
            tdir = os.path.join(gdir, os.path.basename(folder))
            why = (f"Moved here by tools/library-review (apply.py) on {now}.\n"
                   f"Song: {group}\n"
                   + "".join(f"Moved: {e.get('letter', '?')} {e['chart']}\n  why: {e['why']}\n" for e in es)
                   + f"From: {folder}\n"
                   f"Decisions: {os.path.abspath(a.decisions)}\n"
                   "To undo: move what is next to this note back to the folder named under From, then rescan the library.\n")
            note = tdir + ".why.txt"
            if folder_rel in self.state["retired"]:
                missing = [e["chart"] for e in es if not os.path.exists(os.path.join(tdir, os.path.basename(e["chart"])))]
                if missing:
                    self.block.append(f"{folder_rel}: recorded as moved, but not found in {tdir}: {missing}")
                else:
                    self.info.append(f"already moved: {folder_rel}")
                freed.add(folder_rel)
                continue
            present = [e for e in es if os.path.exists(os.path.join(self.lib, e["chart"]))]
            if not present:
                moved = [os.path.join(tdir, os.path.basename(e["chart"])) for e in es]
                if all(os.path.exists(m) for m in moved):
                    self.info.append(f"already moved: {folder_rel}")
                    if not os.path.exists(note):
                        self.steps.append(("note", note, why))
                    self.steps.append(("retired", folder_rel))
                    freed.add(folder_rel)
                    continue
                self.block.append(f"chart to move is missing and not in {tdir}: {es[0]['chart']}")
                continue
            if len(present) != len(es):
                self.block.append(f"{folder_rel}: some charts to move are already gone, others not; sort it out by hand")
                continue
            if os.path.exists(note):
                self.block.append(f"target exists: {note}")
            others = [n for n in os.listdir(folder) if n.lower().endswith(".txt")
                      and f"{folder_rel}/{n}" not in retiring]
            if not others:
                if os.path.exists(tdir):
                    self.block.append(f"target exists: {tdir}")
                self.steps.append(("move", folder, tdir))
                targets.append(tdir)
                freed.add(folder_rel)
            else:
                used = set()
                for n in others:
                    used |= media_files(os.path.join(folder, n))
                mine = set()
                for e in es:
                    p = os.path.join(self.lib, e["chart"])
                    mine.add(os.path.basename(p))
                    mine |= {m for m in media_files(p) if m not in used}
                self.info.append(f"{folder_rel} also holds {', '.join(sorted(others))}, which stays; only {len(mine)} file(s) move")
                charts = {os.path.basename(e["chart"]) for e in es}
                for n in sorted(mine, key=lambda n: (n in charts, n)):
                    t = os.path.join(tdir, n)
                    if os.path.exists(t):
                        self.block.append(f"target exists: {t}")
                    self.steps.append(("move", os.path.join(folder, n), t))
                    targets.append(t)
            self.steps.append(("note", note, why))
            self.steps.append(("retired", folder_rel))
        if len(set(targets)) != len(targets):
            self.block.append("two entries would move to the same target; move them by hand")
        for s in self.steps:
            if s[0] == "move" and not same_fs(s[1], s[2]):
                self.block.append(f"{s[1]} -> {s[2]}: different file systems, refusing (a move would be a copy + delete)")

        # 3. install
        for ins in installs:
            name = ins["staged"]
            if name in self.state["installed"]:
                self.info.append(f"already installed: {name}")
                continue
            final = os.path.join(self.lib, name)
            if os.path.lexists(final) and name not in freed:
                self.block.append(f"install target exists and is not moved away first: {final}")
            # a different folder that differs only in case is fine on Linux, but warn
            low = [n for n in os.listdir(self.lib) if n.casefold() == name.casefold() and n != name and n not in freed]
            if low:
                self.block.append(f"install target {name!r} differs only in case from existing {low}; refusing")
            if not same_fs(a.backups, self.lib) and "backups-fs" not in self.block_keys:
                self.block_keys.add("backups-fs")
                self.block.append("--backups is on another file system than the library; installing staged songs would copy")
            self.steps.append(("install", name, prepared[name], final))

        # 4. edits, tried in memory now
        target_text = {}
        for ins in installs:
            for c in ins.get("charts", []):
                target_text[f"{ins['staged']}/{c['file']}"] = (ins, c["file"])
        new_texts = {}
        self.where = {}
        for rel0 in pl["charts"]:
            he, le = pl["header_edits"].get(rel0, []), pl["line_edits"].get(rel0, [])
            d0 = os.path.dirname(rel0)
            rel = os.path.join(self.state["renamed"].get(d0, d0), os.path.basename(rel0))
            self.where[rel0] = rel
            path = os.path.join(self.lib, rel)
            if rel in target_text and os.path.basename(os.path.dirname(rel)) not in self.state["installed"]:
                ins, f = target_text[rel]
                src = os.path.join(a.staging, ins["staged"], f)
                if not os.path.isfile(src):
                    continue   # reported above
                text, bom = read_chart(src)
                try:
                    text = self.apply_overrides(text, (ins.get("header") or {}).get(f) or {}, P)
                except rv.EditError as ex:
                    self.block.append(f"{rel}: {ex}")
                    continue
            elif rel in target_text or os.path.isfile(path):
                if not os.path.isfile(path):
                    self.block.append(f"chart to edit is missing: {rel}")
                    continue
                text, bom = read_chart(path)
            else:
                self.block.append(f"chart to edit is missing: {rel}")
                continue
            try:
                new, msgs = rv.edit_chart_text(text, he, le, P.get("rules") or {})
            except rv.EditError as ex:
                self.block.append(f"{rel}: {ex}")
                continue
            new_texts[rel0] = (new, bom, msgs, new != text)
        for rel, (new, bom, msgs, changed) in sorted(new_texts.items()):
            if changed:
                self.steps.append(("edit", rel, msgs))
            else:
                self.info.append(f"already edited: {rel}")

        # 5. folder renames
        if pl["rename_folders"]:
            self.steps.append(("rename_folders",))
        return pl

    def check_paths(self, pl: dict) -> bool:
        """Refuses (adds to self.block) every path of the plan that would leave its root."""
        a = self.a
        lib = self.lib
        bad = []

        def rel_in(rel, root: str, what: str) -> None:
            if not isinstance(rel, str) or not rel or os.path.isabs(rel) or "\x00" in rel \
                    or not inside(os.path.join(root, rel), root):
                bad.append(f"{what} is not inside {root}: {rel!r}")

        if pl["installs"] and not a.staging:
            bad.append("staged songs are to be installed, but no --staging folder was given")
        staging = os.path.realpath(a.staging) if a.staging else None
        tmp_root = os.path.join(a.backups, "install-tmp")
        for ins in pl["installs"]:
            name = ins.get("staged")
            if not plain_name(name):
                bad.append(f"staged song is not a folder name: {name!r}")
                continue
            if staging:
                rel_in(name, staging, "staged song")
            rel_in(name, lib, "install target")
            rel_in(name, tmp_root, "install copy")
            files = ins.get("files") or []
            for f in list(files) + list(ins.get("skip") or []) + list((ins.get("header") or {}).keys()):
                if not plain_name(f):
                    bad.append(f"{name}: file is not a file name: {f!r}")
            for dst_name, lib_rel in (ins.get("media") or {}).items():
                if not plain_name(dst_name):
                    bad.append(f"{name}: media target is not a file name: {dst_name!r}")
                rel_in(lib_rel, lib, f"{name}: media taken from the library")
            for c in ins.get("charts", []):
                if not plain_name(c.get("file")):
                    bad.append(f"{name}: chart is not a file name: {c.get('file')!r}")
        for e in pl["retire"]:
            rel_in(e.get("chart"), lib, "chart to move away")
            if isinstance(e.get("chart"), str) and os.path.dirname(e["chart"]):
                rel_in(os.path.dirname(e["chart"]), lib, "song folder to move away")
        for rel0 in pl["charts"]:
            rel_in(rel0, lib, "chart to edit")
            if isinstance(rel0, str):
                d0 = os.path.dirname(rel0)
                if d0 in self.state["renamed"]:
                    rel_in(os.path.join(self.state["renamed"][d0], os.path.basename(rel0)), lib, "renamed chart to edit")
                rel_in(rel0, os.path.join(a.backups, "charts"), "chart backup")
        for b in dict.fromkeys(bad):
            self.block.append(b)
        return not bad

    def apply_overrides(self, text: str, hv: dict, P: dict) -> str:
        if not hv:
            return text
        lines, eol = rv.split_lines(text)
        hi = rv.header_index(lines)
        for k, v in hv.items():
            cur = lines[hi[k]].split(":", 1)[1].strip() if k in hi else None
            rv.apply_header(lines, {"key": k, "old": cur, "new": v}, P.get("rules") or {})
            hi = rv.header_index(lines)
        return eol.join(lines)

    def check_inputs(self, P: dict) -> None:
        for name, sha in (P.get("inputs") or {}).items():
            for d in (self.a.proposals, os.path.dirname(os.path.abspath(self.a.proposals))):
                p = os.path.join(d, name)
                if os.path.isfile(p):
                    h = hashlib.sha256(open(p, "rb").read()).hexdigest()[: len(sha)]
                    if h != sha:
                        self.block.append(f"{p} changed since the proposals were generated; generate them again")
                    break
            else:
                self.info.append(f"input {name} not found next to the proposals; not checked")

    # ---------------------------------------------------------------- execute
    def execute(self, P: dict, dec: dict, pl: dict) -> None:
        a = self.a
        rules = P.get("rules") or {}
        for s in self.steps:
            kind = s[0]
            if kind == "prepare":
                ins, src, tmp = s[1], s[2], s[3]
                if os.path.isdir(tmp):
                    shutil.rmtree(tmp)
                os.makedirs(tmp)
                for f in ins["files"]:
                    if f in (ins.get("skip") or []):
                        continue
                    shutil.copy2(os.path.join(src, f), os.path.join(tmp, f))
                for dst_name, lib_rel in (ins.get("media") or {}).items():
                    shutil.copy2(os.path.join(self.lib, lib_rel), os.path.join(tmp, dst_name))
                for f, hv in (ins.get("header") or {}).items():
                    p = os.path.join(tmp, f)
                    text, bom = read_chart(p)
                    write_atomic(p, self.apply_overrides(text, hv, P), bom)
                self.state["prepared"][ins["staged"]] = rv.now()
                self.save_state()
                self.log(f"prepared {ins['staged']} in {tmp}")
            elif kind == "move":
                os.makedirs(os.path.dirname(s[2]), exist_ok=True)
                os.rename(s[1], s[2])
                self.log(f"moved {s[1]} -> {s[2]}")
            elif kind == "note":
                os.makedirs(os.path.dirname(s[1]), exist_ok=True)
                with open(s[1], "w", encoding="utf-8") as f:
                    f.write(s[2])
                self.log(f"wrote {s[1]}")
            elif kind == "install":
                name, tmp, final = s[1], s[2], s[3]
                if os.path.lexists(final):
                    raise SystemExit(f"STOP: {final} appeared during the run")
                os.rename(tmp, final)
                self.state["installed"].append(name)
                self.save_state()
                self.log(f"installed {name}")
            elif kind == "retired":
                self.state["retired"].append(s[1])
                self.save_state()
            elif kind == "edit":
                rel = s[1]
                path = os.path.join(self.lib, self.where[rel])
                bpath = os.path.join(a.backups, "charts", rel)
                if not os.path.exists(bpath):
                    os.makedirs(os.path.dirname(bpath), exist_ok=True)
                    shutil.copy2(path, bpath)
                text, bom = read_chart(path)
                new, msgs = rv.edit_chart_text(text, pl["header_edits"].get(rel, []), pl["line_edits"].get(rel, []), rules)
                write_atomic(path, new, bom)
                self.state["edited"][rel] = hashlib.sha256(new.encode()).hexdigest()[:16]
                self.save_state()
                self.log(f"edited {rel}: " + "; ".join(msgs))
            elif kind == "rename_folders":
                self.rename_folders(pl)

    def rename_folders(self, pl: dict) -> None:
        for folder in sorted(os.listdir(self.lib)):
            d = os.path.join(self.lib, folder)
            if not os.path.isdir(d):
                continue
            charts = [n for n in os.listdir(d) if n.lower().endswith(".txt")]
            names = set()
            for n in charts:
                h = rv.parse_chart(read_chart(os.path.join(d, n))[0])["headers"]
                names.add(safe(f"{h.get('ARTIST', '')} - {h.get('TITLE', '')}"))
            if len(names) != 1:
                continue
            want = names.pop()
            if want == folder:
                continue
            if os.path.lexists(os.path.join(self.lib, want)):
                self.log(f"not renamed (target exists): {folder} -> {want}")
                continue
            if self.a.apply:
                os.rename(d, os.path.join(self.lib, want))
                self.state["renamed"][folder] = want
                self.save_state()
            self.log(f"{'renamed' if self.a.apply else 'would rename'} {folder} -> {want}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--library", required=True)
    ap.add_argument("--proposals", required=True)
    ap.add_argument("--decisions", required=True)
    ap.add_argument("--staging", default="")
    ap.add_argument("--safety", required=True)
    ap.add_argument("--backups", required=True)
    ap.add_argument("--apply", action="store_true", help="really change the library (default: dry run)")
    ap.add_argument("--verbose", action="store_true", help="list every step in a dry run")
    a = ap.parse_args(argv)
    a.proposals = os.path.abspath(a.proposals)
    P = rv.load_json(os.path.join(a.proposals, "proposals.json"))
    if not P:
        sys.exit("no proposals.json")
    if not os.path.isfile(a.decisions):
        sys.exit(f"no decisions file: {a.decisions}")
    dec = rv.load_decisions(a.decisions, P)
    for p in (a.safety, a.backups):
        if rv.under(p, a.library):
            sys.exit(f"{p} must not be inside the library")
    run = Run(a)
    pl = run.plan(P, dec)
    kinds: dict = {}
    for s in run.steps:
        if s[0] != "retired":
            kinds[s[0]] = kinds.get(s[0], 0) + 1
    run.log(f"{'APPLY' if a.apply else 'DRY RUN'} {rv.now()}  library={a.library}")
    run.log(f"open questions: {sum(1 for i in P['items'] if i['type'] in ('question', 'staged') and rv.item_state(i, dec)['status'] in ('open', 'later'))} "
            f"(they change nothing); duplicates list confirmed: {pl['duplicates_confirmed']}")
    run.log("steps: " + ", ".join(f"{k} {v}" for k, v in kinds.items()) + f"; skipped edits on moved charts: {len(pl['skipped'])}; "
            f"carried over to staged songs: {len(pl['retargeted'])}")
    for i in run.info:
        run.log("  info: " + i)
    if run.block:
        for b in run.block:
            run.log("  REFUSED: " + b)
        run.log("Nothing was changed.")
        write_log(run)
        sys.exit(2)
    if not a.apply:
        for s in run.steps:
            if s[0] != "retired" and (a.verbose or s[0] != "edit"):
                run.log("  would " + describe(s))
        if not a.verbose:
            run.log(f"  (+ {kinds.get('edit', 0)} chart edits; --verbose lists them)")
        run.log("Dry run: nothing was changed. Add --apply to do it.")
        write_log(run)
        return
    os.makedirs(a.backups, exist_ok=True)
    try:
        run.execute(P, dec, pl)
    except Exception as ex:
        run.log(f"STOPPED by an error: {ex!r}. Fix it and run again; finished steps are skipped.")
        write_log(run)
        raise
    run.log("Done. Rescan the library in the game.")
    write_log(run)


def describe(s: tuple) -> str:
    if s[0] == "prepare":
        return f"prepare staged {s[1]['staged']} -> {s[3]}"
    if s[0] == "move":
        return f"move {s[1]} -> {s[2]}"
    if s[0] == "note":
        return f"write {s[1]}"
    if s[0] == "install":
        return f"install {s[2]} -> {s[3]}"
    if s[0] == "edit":
        return f"edit {s[1]}: " + "; ".join(s[2])
    return s[0]


def write_log(run: Run) -> None:
    d = run.a.backups if run.a.apply else os.path.join(run.a.backups, "dry-runs")
    try:
        os.makedirs(d, exist_ok=True)
        p = os.path.join(d, time.strftime("apply-%Y%m%d-%H%M%S.log"))
        with open(p, "w", encoding="utf-8") as f:
            f.write("\n".join(run.log_lines) + "\n")
        print(f"log: {p}")
    except OSError as ex:
        print(f"log not written: {ex}")


if __name__ == "__main__":
    main()
