"""Minimal UltraStar .txt reader for the sync analysis (stdlib only).

Handles: UTF-8 / UTF-8-BOM with CP1252 fallback, decimal comma in #BPM/#GAP,
#RELATIVE:yes (beats relative to the last line break), duet markers P1/P2
(notes of all players are kept, tagged with the player).

Timing: beat_s = 60 / (BPM * 4); note time = GAP/1000 + beat * beat_s.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


@dataclass
class Note:
    kind: str        # ':' normal, '*' golden, 'F' freestyle, 'R' rap, 'G' golden rap
    beat: int
    length: int
    pitch: int       # UltraStar pitch, 0 = C4 (MIDI 60)
    text: str
    player: int = 1


@dataclass
class Chart:
    path: str
    headers: dict = field(default_factory=dict)
    notes: list = field(default_factory=list)
    bpm: float = 0.0
    gap_ms: float = 0.0
    relative: bool = False
    duet: bool = False
    encoding: str = "utf-8"
    warnings: list = field(default_factory=list)
    line_starts: list = field(default_factory=list)   # note indices that begin a new lyric line

    @property
    def beat_s(self) -> float:
        return 60.0 / (self.bpm * 4.0)

    def note_times(self, gap_ms: float | None = None, bpm: float | None = None):
        """Yield (start_s, end_s, note) for every note."""
        gap = self.gap_ms if gap_ms is None else gap_ms
        b = 60.0 / ((self.bpm if bpm is None else bpm) * 4.0)
        for n in self.notes:
            t0 = gap / 1000.0 + n.beat * b
            yield t0, t0 + n.length * b, n

    def span_s(self):
        ts = list(self.note_times())
        if not ts:
            return None, None
        return ts[0][0], max(t[1] for t in ts)


def _num(s: str) -> float:
    return float(s.strip().replace(",", "."))


def read_text(path: str) -> tuple[str, str]:
    raw = open(path, "rb").read()
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8"), "utf-8-sig"
    try:
        return raw.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace"), "cp1252"


def parse(path: str) -> Chart:
    text, enc = read_text(path)
    c = Chart(path=path, encoding=enc)
    lines = [l.rstrip("\r") for l in text.splitlines()]
    c.relative = any(l.upper().replace(" ", "").startswith("#RELATIVE:YES") for l in lines)
    player = 1
    rel_offset = 0
    for line in lines:
        if not line.strip():
            continue
        if line.startswith("#"):
            k, _, v = line[1:].partition(":")
            c.headers[k.strip().upper()] = v.strip()
            continue
        tag = line[0]
        if tag == "E":
            break
        if tag == "P":
            c.duet = True
            try:
                player = int(line[1:].strip() or 1)
            except ValueError:
                c.warnings.append(f"bad player line {line!r}")
            continue
        if tag == "-":
            c.line_starts.append(len(c.notes))
            if c.relative:
                # "- a b": the next line's beats are relative to rel_offset + b (or + a)
                parts = line[1:].split()
                try:
                    rel_offset += int(parts[-1])
                except (ValueError, IndexError):
                    c.warnings.append(f"bad line break {line!r}")
            continue
        if tag in ":*FRG":
            parts = line[1:].lstrip(" ").split(" ", 3)
            try:
                beat, length, pitch = int(parts[0]), int(parts[1]), int(parts[2])
            except (ValueError, IndexError):
                c.warnings.append(f"bad note line {line!r}")
                continue
            txt = parts[3] if len(parts) > 3 else ""
            c.notes.append(Note(tag, beat + rel_offset, length, pitch, txt, player))
            continue
        c.warnings.append(f"unknown line {line[:30]!r}")
    try:
        c.bpm = _num(c.headers.get("BPM", "0"))
    except ValueError:
        c.warnings.append("bad BPM")
    try:
        c.gap_ms = _num(c.headers.get("GAP", "0"))
    except ValueError:
        c.warnings.append("bad GAP")
    return c


def find_chart(song_dir: str) -> str | None:
    txts = [f for f in os.listdir(song_dir) if f.lower().endswith(".txt")]
    return os.path.join(song_dir, txts[0]) if len(txts) == 1 else None


def find_charts(song_dir: str) -> list[str]:
    """All .txt charts in a song folder (a folder may hold e.g. a solo and a [DUET] variant)."""
    return sorted(os.path.join(song_dir, f) for f in os.listdir(song_dir)
                  if f.lower().endswith(".txt") and os.path.isfile(os.path.join(song_dir, f)))


def merge_players(c: Chart) -> Chart:
    """For duets: one time-ordered note list over all players, since the vocal stem holds every
    singer. Notes sung by both players (same beat, length, pitch) are kept once. Line starts of
    either player are mapped onto the merged order. Per-line proposals on a merged chart refer to
    merged note indices, not to the file. No-op for single-player charts."""
    if not c.duet:
        return c
    starts = set(id(c.notes[i]) for i in c.line_starts if 0 <= i < len(c.notes))
    order = sorted(c.notes, key=lambda n: (n.beat, n.player, n.length))
    seen, merged, new_starts = {}, [], set()
    for n in order:
        k = (n.beat, n.length, n.pitch, n.kind)
        if k not in seen:
            seen[k] = len(merged)
            merged.append(n)
        if id(n) in starts:
            new_starts.add(seen[k])
    c.notes = merged
    c.line_starts = sorted(new_starts)
    return c


def audio_path(chart: Chart) -> str | None:
    name = chart.headers.get("AUDIO") or chart.headers.get("MP3")
    if not name:
        return None
    p = os.path.join(os.path.dirname(chart.path), name)
    if os.path.exists(p):
        return p
    # case-insensitive fallback
    d = os.path.dirname(chart.path)
    for f in os.listdir(d):
        if f.lower() == name.lower():
            return os.path.join(d, f)
    return None
