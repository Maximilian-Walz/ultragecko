#!/usr/bin/env python3
"""Generates a made-up demo song library for screenshots and demos.

    python3 scripts/gen-demo-library.py [--out DIR] [--force] [--covers-only]

Output (default testdata/generated/demo-library, gitignored): ~40 UltraStar songs, each a
folder with a .txt chart, a synthesized MP3 backing track (scripts/demo-synth.mjs), a
generated cover and background (scripts/demo_covers.py: several design families, so the
grid looks like a real record collection; at most a quarter neon), a few duets, a few
songs with an abstract generated video (ffmpeg), and a few charts that share a song with
another one, for the song tags: a solo and a duet whose title ends in "[DUET]", a "(Live)"
version, and an English and a Spanish chart of one song (#LANGUAGE); one chart carries a
noisy #EDITION (a song-pack name, which the game must never show as a tag). One title names
a featured artist ("(feat. …)", shown on the artist line), one song is known from a
fictional musical (#ULTRAGECKO-FROM) and four carry #TAGS (Christmas, one long keyword) for
the tag filter. One song has freestyle notes (F: shown, never scored) in its verses: a run
in the middle of most verse lines and one whole spoken line per verse, so a line mixes
scored and freestyle syllables. One rap song stresses the freestyle look: its verses are
fast rap notes (R) alternating with very short freestyle notes in quick runs, plus a few
lines that are all (or nearly all) freestyle. Every artist, title, lyric and picture
is invented here; none of it is, or is derived from, a real song or recording. `#ULTRAGECKO-ORIGIN` uses fictional
first names, so the origin filter has something to show.

Charts: legacy UltraStar 1.x (BPM in quarter beats), 16 beats per bar, two bars per line.
Each song has an intro (long enough for the sing screen's title card), verses, a chorus
whose first line repeats (the chorus guess finds it), golden notes on the chorus' long
notes. The backing track plays the sung melody on a lead synth, so it is singable.

Needs Python 3 with Pillow, Node (for the synth) and ffmpeg. Deterministic: the same
songs, melodies and pictures on every run.
"""
from __future__ import annotations

import argparse
import colorsys
import json
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageChops, ImageDraw, ImageFilter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from demo_covers import pictures  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# (artist, title (hyphenated into syllables), origins, flags[, extras])
# flags: d = duet, v = video, s = short (one verse line pair, two choruses),
#        2 = a second chart of an earlier song (same artist and title, its own folder; the
#            song list tells them apart with tags)
# extras: "suffix" appended to #TITLE only (not sung), "language" (#LANGUAGE, default
#         English), "edition" (#EDITION), "from" (#ULTRAGECKO-FROM: the film, musical or
#         show a song is known from), "tags" (#TAGS, comma-separated keywords),
#         "freestyle" (True: freestyle notes in the verses, see the docstring), "rap"
#         (True: rap verses with rapid freestyle runs, see the docstring).
SONGS: list[tuple] = [
    ("The Velvet Axolotls", "Bask-ing Lamp", "Juno", ""),
    # A featured artist in the title: shown on the artist line ("Mona Glasswing feat. Kip Moonwater").
    ("Mona Glasswing", "Stick-y Feet Se-re-nade", "Felix", "", {"suffix": " (feat. Kip Moonwater)"}),
    ("Lumen & the Night Shift", "Ter-ra-ri-um Hearts", "Juno,Rosa", ""),
    ("Kip Moonwater", "Crick-et Sea-son", "Rosa", ""),
    ("Neon Pebble Choir", "Glass House Par-ty", "Juno", "v"),
    ("Sunny Vandermoss", "Hu-mid-i-ty High", "Felix", ""),
    ("The Tail Droppers", "Grow It Back", "Juno", ""),
    ("Aria Fennimore", "Ul-tra-vi-o-let Sum-mer", "Juno,Felix", "v"),
    ("Dr. Fern & the Spores", "Moss Dis-co", "Rosa", ""),
    ("Pixel Harbour", "Night Bus to No-where", "Felix", ""),
    ("Juniper Static", "Ceil-ing Walk-er", "Juno", ""),
    ("The Lantern Moths", "Porch Light Wal-tz", "Rosa", "", {"tags": "Christmas"}),
    ("Cosmo Velour", "Liz-ard Lounge", "Juno", ""),
    ("Haze Parade", "Trop-i-cal Win-dow", "Felix", ""),
    ("Otto Starling", "Pa-per Moon Ra-di-o", "Juno,Rosa", ""),
    ("Saffron Echo", "Slow Blink", "Rosa", ""),
    ("The Rain Clocks", "Pud-dle Jump-ers", "Juno", ""),
    # A noisy #EDITION (a song-pack name): searchable, never a tag.
    ("Nova Quill", "E-lec-tric Fern", "Felix", "", {"edition": "Party Pack Vol. 3 [SC]"}),
    ("Bramble & Bloom", "Du-et for Two Tea-cups", "Juno", "d", {"tags": "Christmas"}),
    ("Lucky Hatchling", "First Shed", "Rosa", "s"),
    ("Midnight Mango", "Fruit Fly Fe-ver", "Juno", ""),
    ("Rocco Spark", "Pink Stat-ic", "Felix,Juno", ""),
    ("The Glowworms", "Un-der-pass Ha-lo", "Juno", ""),
    ("Coral Tide", "Swim Home Slow-ly", "Rosa", ""),
    ("Felicity Drum", "Tin Roof Rain", "Felix", "", {"tags": "Christmas, Campfire Singalongs for Long Winter Evenings"}),
    ("Velvet Thunder Club", "Big Feel-ings, Small Tank", "Juno", ""),
    ("Momo & Pip", "Hel-lo A-gain, Hel-lo", "Rosa,Felix", "d"),
    # Freestyle notes mixed into the verse lines (the sing screen shows them as not scored).
    ("Synthia Rowe", "La-ser Gar-den", "Juno", "v", {"freestyle": True}),
    ("The Warm Rock Society", "Sun-beam Nap", "Felix", ""),
    ("Echo Lagoon", "Blue Hour Fer-ry", "Juno", ""),
    ("Pepper Moon", "Cha Cha Cha-me-le-on", "Rosa", ""),
    ("Atlas Kettle", "Ket-tle Song", "Felix", "s"),
    ("The Midnight Feeders", "Moth Buf-fet", "Juno", ""),
    ("Ruby Neon & Sol Avery", "Two Lights", "Juno,Rosa", "d"),
    ("Static Gardens", "Gen-tle Volt-age", "Felix", ""),
    ("Lou Marigold", "Dan-de-li-on Drive", "Rosa", ""),
    # Known from a (fictional) musical: a "Known from" tag; also a Christmas song.
    ("Wren Holloway", "Glass-house Lul-la-by", "Juno", "", {"from": "The Moonlit Terrarium", "tags": "christmas"}),
    ("Gecko Gecko Gecko", "Wall to Wall", "Felix", "s"),
    ("Disco Terrarium", "Shake Your Scales", "Juno,Felix", ""),
    ("Night Market Orchestra", "Lan-terns on the Line", "Rosa", "v"),
    # A duet chart of Saffron Echo's "Slow Blink" from another collection; its title says
    # "[DUET]" (the game shows "Slow Blink" and a Duet tag).
    ("Saffron Echo", "Slow Blink", "Felix", "d2", {"suffix": " [DUET]"}),
    # A live version of Otto Starling's "Paper Moon Radio" (tagged Live).
    ("Otto Starling", "Pa-per Moon Ra-di-o", "Rosa", "2", {"suffix": " (Live)"}),
    # A Spanish chart of Lou Marigold's "Dandelion Drive" (the two are tagged by language).
    ("Lou Marigold", "Dan-de-li-on Drive", "Juno", "2", {"language": "Spanish"}),
    # Rap verses: hundreds of tiny freestyle notes between scored rap notes, some lines all
    # freestyle (the sing screen's lyrics and song overview must stay calm).
    ("Quickstep Komodo", "Rap-id Tongue", "Felix", "", {"rap": True}),
]

# Duet voice names (fictional).
DUET_NAMES = {
    "Bramble & Bloom": ("Bramble", "Bloom"),
    "Momo & Pip": ("Momo", "Pip"),
    "Ruby Neon & Sol Avery": ("Ruby", "Sol"),
    "Saffron Echo": ("Saffron", "Tamsin"),
}

VERSE_LINES = [
    "Wait-ing on the warm glass wall",
    "Ti-ny feet and a sil-ver tail",
    "Moon-light hum-ming through the leaves",
    "Count the drops up-on the pane",
    "Ev-ery lamp a lit-tle sun",
    "Hold-ing still and feel-ing fine",
    "Pink and blue a-cross the floor",
    "Crick-ets sing-ing in the dark",
    "Slow-ly climb-ing to the light",
    "Rid-ing on a ner-vous breeze",
    "Ev-ery cor-ner glow-ing soft",
    "Paint-ed sky a-bove the tank",
    "Hum a tune and blink it twice",
    "Lis-ten to the stat-ic rain",
    "Danc-ing on a bask-ing stone",
    "Ev-ery night a-noth-er show",
    "Keep the win-dow o-pen wide",
    "Nev-er knew the night could shine",
    "Fol-low me a-long the vine",
    "Sing-ing to the ne-on sign",
    "Mid-night tea and pa-per stars",
    "Wav-ing at the pass-ing cars",
    "Some-one left the ra-di-o on",
    "Whis-tle all the way back home",
    "Shi-ny shoes and stick-y toes",
    "Wa-ter lil-ies, vel-vet blue",
    "Sun-set fad-ing in-to pink",
    "Hun-dred lights a-cross the bay",
    "Turn the dial and let it play",
    "Clouds are roll-ing soft and slow",
    "Cit-y hum-ming like a choir",
    "Ev-ery step a lit-tle spark",
    "Swing-ing on the gar-den gate",
    "Hold the note and let it glow",
]
# Rap verses (one syllable per beat, sixteenth notes at the song's tempo).
RAP_LINES = [
    "Tick tock on the rock, I nev-er stop, I keep the beat a-live on the hot top",
    "Tongue out, look a-round, ev-ery bug in town is run-ning when I come a-round",
    "Ten toes on the glass, I climb it fast, the ceil-ing is my floor and that will last",
    "Scales shine in the light, the lamp is bright, I bask all day and then I rap all night",
    "Quick-step, side-step, nev-er miss a lit-tle cric-ket in the moss, a hit",
    "Hot rock, cool spot, ev-ery-thing I got is in this lit-tle tank and that's a lot",
    "Mist falls, drip-ping walls, the wa-ter calls, I lick it off the leaves in the halls",
    "Blink twice, that's nice, I roll the dice and drop my tail a-gain, it's worth the price",
    "Night shift, quick lift, a lit-tle gift, a moth up on the lamp and off I drift",
    "Last line, feel-ing fine, the ne-on sign is blink-ing out the beat in a dou-ble time",
]
REFRAINS = [
    "Oh, oh, light it up a-gain",
    "La la li, la la lo",
    "Shim-mer, shim-mer, all night long",
    "Ooh, we're glow-ing in the dark",
    "Hey, hey, sing it out loud",
    "Na na na, na na na na",
    "Turn it up and let it shine",
    "Ba da ba, ba da bee",
    "All my friends are on the wall",
    "Glow-ing, glow-ing, here we go",
    "Ooh la la, the ne-on night",
    "Sing it once and sing it twice",
]
TITLE_TAILS = ["", "oh oh", "to-night", "yeah", "for you", "a-gain"]
GENRES = ["Synthpop", "Disco", "Indie Pop", "City Pop", "Funk", "Ballad", "Electro", "Dream Pop", "Pop"]

# Neon palettes: (light 1, light 2, dark background top, dark background bottom).
PALETTES = [
    ("#ff4fd8", "#3ff2ff", "#1a0b33", "#07040f"),
    ("#ffb347", "#9d6bff", "#2a0f2e", "#0a0514"),
    ("#b6ff5c", "#ff4fd8", "#0b1f2a", "#05060f"),
    ("#3ff2ff", "#ffe066", "#0d1636", "#04050d"),
    ("#ff5c7a", "#4f7bff", "#25081f", "#06040e"),
    ("#ffe066", "#ff4fd8", "#2d0b2a", "#0b0414"),
    ("#5cffc8", "#9d6bff", "#0a1f2b", "#050712"),
    ("#ff8a3d", "#3ff2ff", "#2b0f1f", "#08050f"),
    ("#c792ff", "#5cffc8", "#170a33", "#060410"),
    ("#ff4f9a", "#ffd166", "#2a0a2a", "#0a0410"),
]


def hexrgb(c: str) -> tuple[int, int, int]:
    c = c.lstrip("#")
    return tuple(int(c[i : i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def slug(text: str) -> str:
    return text.replace("-", "")


# ------------------------------------------------------------------------------- pictures


def gradient(w: int, h: int, top: str, bottom: str, radial: bool = False) -> Image.Image:
    mask = Image.radial_gradient("L") if radial else Image.linear_gradient("L")
    mask = mask.resize((w, h))
    return Image.composite(Image.new("RGB", (w, h), hexrgb(bottom)), Image.new("RGB", (w, h), hexrgb(top)), mask)


def glow(layer: Image.Image, scale: float) -> Image.Image:
    """Neon glow of a layer of bright strokes on black: core + soft halos, added together."""
    s = max(1.0, scale)
    wide = layer.filter(ImageFilter.GaussianBlur(28 * s))
    mid = layer.filter(ImageFilter.GaussianBlur(9 * s))
    out = ImageChops.add(wide, wide)
    out = ImageChops.add(out, mid)
    out = ImageChops.add(out, layer)
    # A white-hot core where the stroke is.
    core = layer.filter(ImageFilter.GaussianBlur(0.8 * s)).point(lambda v: max(0, v - 90) * 2)
    return ImageChops.add(out, core)


def mix(c1: str, c2: str, t: float) -> tuple[int, int, int]:
    a, b = hexrgb(c1), hexrgb(c2)
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))  # type: ignore[return-value]


def art(style: int, w: int, h: int, pal: tuple[str, str, str, str], rnd: random.Random, dim: float = 1.0) -> Image.Image:
    """One abstract neon picture. `style` picks the composition, `rnd` its details."""
    c1, c2, top, bottom = pal
    bg = gradient(w, h, top, bottom, radial=style in (1, 4, 7))
    lay = Image.new("RGB", (w, h), (0, 0, 0))
    d = ImageDraw.Draw(lay)
    u = min(w, h) / 100  # 1 % of the short side
    lw = max(2, round(1.1 * u))
    cx, cy = w * rnd.uniform(0.35, 0.65), h * rnd.uniform(0.35, 0.6)

    if style == 0:  # synthwave sun over a grid
        r = 30 * u
        sy = h * 0.52
        sun = Image.new("L", (w, h), 0)
        sd = ImageDraw.Draw(sun)
        sd.ellipse([cx - r, sy - r, cx + r, sy + r], fill=255)
        for k in range(6):
            y = sy + r * (0.1 + k * 0.16)
            sd.rectangle([0, y, w, y + u * (0.6 + k * 0.5)], fill=0)
        sd.rectangle([0, sy + r * 0.02 + r, w, h], fill=0)
        sungrad = Image.composite(Image.new("RGB", (w, h), hexrgb(c2)), Image.new("RGB", (w, h), hexrgb(c1)), Image.linear_gradient("L").resize((w, h)))
        lay.paste(sungrad, (0, 0), sun)
        hy = sy + r
        d.line([0, hy, w, hy], fill=hexrgb(c1), width=lw)
        for k in range(1, 9):
            y = hy + (h - hy) * (k / 8) ** 1.8
            d.line([0, y, w, y], fill=mix(c1, c2, 0.5), width=max(1, lw // 2))
        for k in range(-10, 11):
            d.line([cx + k * 2 * u, hy, cx + k * 22 * u, h], fill=mix(c1, c2, 0.5), width=max(1, lw // 2))
    elif style == 1:  # concentric rings
        for k in range(rnd.randint(4, 7)):
            r = (8 + k * rnd.uniform(6, 9)) * u
            col = hexrgb(c1 if k % 2 == 0 else c2)
            d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=col, width=lw if k % 3 else lw * 2)
        for _ in range(14):
            x, y, s = rnd.uniform(0, w), rnd.uniform(0, h), rnd.uniform(0.4, 1.2) * u
            d.ellipse([x - s, y - s, x + s, y + s], fill=hexrgb(c2))
    elif style == 2:  # overlapping tube shapes
        shapes = rnd.sample(["circle", "triangle", "square", "diamond"], 3)
        for k, s in enumerate(shapes):
            r = rnd.uniform(18, 30) * u
            x = w * (0.3 + 0.2 * k) + rnd.uniform(-5, 5) * u
            y = h * rnd.uniform(0.35, 0.65)
            col = hexrgb([c1, c2, mix(c1, "#ffffff", 0.3)][k] if k < 2 else "#ffffff") if k < 2 else mix(c1, c2, 0.5)
            if s == "circle":
                d.ellipse([x - r, y - r, x + r, y + r], outline=col, width=lw * 2)
            else:
                n = {"triangle": 3, "square": 4, "diamond": 4}[s]
                rot = rnd.uniform(0, math.pi) if s != "diamond" else math.pi / 4
                pts = [(x + r * math.cos(rot + 2 * math.pi * i / n), y + r * math.sin(rot + 2 * math.pi * i / n)) for i in range(n)]
                d.line(pts + [pts[0], pts[1]], fill=col, width=lw * 2, joint="curve")
    elif style == 3:  # stacked waves
        n = rnd.randint(7, 11)
        amp, freq, ph = rnd.uniform(4, 9) * u, rnd.uniform(1.2, 2.4), rnd.uniform(0, 6)
        for k in range(n):
            y0 = h * (0.2 + 0.6 * k / (n - 1))
            pts = [(x, y0 + amp * math.sin(freq * 2 * math.pi * x / w + ph + k * 0.45)) for x in range(0, w + 8, 8)]
            d.line(pts, fill=mix(c1, c2, k / (n - 1)), width=lw, joint="curve")
    elif style == 4:  # soft colour blobs and one ring
        blobs = Image.new("RGB", (w, h), (0, 0, 0))
        bd = ImageDraw.Draw(blobs)
        for k in range(4):
            r = rnd.uniform(18, 32) * u
            x, y = rnd.uniform(0.15, 0.85) * w, rnd.uniform(0.15, 0.85) * h
            bd.ellipse([x - r, y - r, x + r, y + r], fill=mix([c1, c2][k % 2], "#000000", 0.35))
        bg = ImageChops.add(bg, blobs.filter(ImageFilter.GaussianBlur(18 * u)))
        r = rnd.uniform(20, 30) * u
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=hexrgb("#ffffff"), width=lw)
    elif style == 5:  # diagonal stripes inside a circle
        mask = Image.new("L", (w, h), 0)
        r = 34 * u
        ImageDraw.Draw(mask).ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
        st = Image.new("RGB", (w, h), (0, 0, 0))
        sd = ImageDraw.Draw(st)
        step = rnd.uniform(6, 9) * u
        for k in range(-30, 30):
            x = k * step
            sd.line([x, 0, x + h, h], fill=hexrgb(c1 if k % 2 else c2), width=max(2, round(step * 0.35)))
        lay.paste(st, (0, 0), mask)
        d.ellipse([cx - r - 3 * u, cy - r - 3 * u, cx + r + 3 * u, cy + r + 3 * u], outline=hexrgb(c2), width=lw)
    elif style == 6:  # night mountains, moon, stars
        for _ in range(60):
            x, y, s = rnd.uniform(0, w), rnd.uniform(0, h * 0.55), rnd.uniform(0.15, 0.5) * u
            d.ellipse([x - s, y - s, x + s, y + s], fill=(200, 200, 255))
        mx, my, mr = w * rnd.uniform(0.6, 0.8), h * 0.25, 9 * u
        d.ellipse([mx - mr, my - mr, mx + mr, my + mr], fill=hexrgb(c2))
        d.ellipse([mx - mr + 3.5 * u, my - mr - 1.5 * u, mx + mr + 3.5 * u, my + mr - 1.5 * u], fill=(0, 0, 0))
        for k in range(3):
            base = h * (0.62 + k * 0.12)
            pts = [(0, base)]
            x = 0.0
            while x < w:
                x += rnd.uniform(8, 18) * u
                pts.append((x, base - rnd.uniform(4, 16) * u * (1 - k * 0.25)))
            d.line(pts, fill=mix(c1, c2, k / 2), width=lw, joint="curve")
    elif style == 7:  # halftone dots
        step = 5 * u
        for gy in range(int(h / step) + 1):
            for gx in range(int(w / step) + 1):
                x, y = gx * step + (step / 2 if gy % 2 else 0), gy * step
                dist = math.hypot(x - cx, y - cy) / (min(w, h) * 0.55)
                s = max(0.0, 1 - dist) * step * 0.42
                if s > 0.3:
                    d.ellipse([x - s, y - s, x + s, y + s], fill=mix(c1, c2, min(1, dist * 1.3)))
    elif style == 8:  # equaliser bars
        n = rnd.randint(9, 13)
        bw = w / (n * 1.6)
        for k in range(n):
            x = w * 0.12 + k * (w * 0.76) / (n - 1) - bw / 2
            hh = h * (0.12 + 0.55 * abs(math.sin(k * 0.7 + rnd.uniform(0, 3))))
            y1 = h * 0.82
            d.rounded_rectangle([x, y1 - hh, x + bw * 0.55, y1], radius=bw * 0.27, outline=mix(c1, c2, k / (n - 1)), width=lw)
        d.line([w * 0.08, h * 0.86, w * 0.92, h * 0.86], fill=hexrgb(c2), width=lw)
    else:  # zigzag bolt and a frame
        m = 12 * u
        d.rounded_rectangle([m, m, w - m, h - m], radius=6 * u, outline=hexrgb(c2), width=lw)
        pts, x, y = [], w * 0.3, h * 0.15
        for k in range(6):
            pts.append((x, y))
            x += (1 if k % 2 == 0 else -0.6) * rnd.uniform(10, 16) * u
            y += h * 0.13
        d.line(pts, fill=hexrgb(c1), width=lw * 2, joint="curve")

    if style in (0, 5):  # filled shapes: keep their colour instead of burning out to white
        lay = lay.point(lambda v: round(v * 0.62))
    lit = glow(lay, u / 5)
    if dim != 1.0:
        lit = lit.point(lambda v: round(v * dim))
    out = ImageChops.add(bg, lit)
    # Fine grain, a soft vignette.
    grain = Image.effect_noise((w, h), 18).convert("RGB")
    out = Image.blend(out, ImageChops.multiply(out, grain.point(lambda v: 200 + v // 5)), 0.35)
    vign = Image.radial_gradient("L").resize((w, h)).point(lambda v: 255 - max(0, v - 150))
    return ImageChops.multiply(out, Image.merge("RGB", [vign] * 3))


# ------------------------------------------------------------------------------- charts


def syllables(line: str) -> list[str]:
    """'Glow-ing in the dark' -> ['Glow', 'ing', ' in', ' the', ' dark']."""
    out: list[str] = []
    for wi, word in enumerate(line.split()):
        for si, syl in enumerate(word.split("-")):
            out.append((" " if wi > 0 and si == 0 else "") + syl)
    return out


MAJOR = [0, 2, 4, 5, 7, 9, 11]
MINOR = [0, 2, 3, 5, 7, 8, 10]


def rhythm(n: int, rnd: random.Random) -> list[int]:
    """Slots (beats) for n syllables in one two-bar line (32 beats), last note long."""
    slots = [rnd.choice([2, 4, 4, 4, 2, 6]) for _ in range(n - 1)] + [rnd.choice([6, 8, 8])]
    while sum(slots) > 28:
        i = max(range(n - 1), key=lambda k: slots[k]) if n > 1 else 0
        if slots[i] <= 2:
            break
        slots[i] -= 2
    while sum(slots) < 20:
        slots[rnd.randrange(n)] += 2
    return slots


class Song:
    def __init__(self, idx: int, artist: str, title_h: str, origins: str, flags: str, extras: dict | None = None):
        self.idx = idx
        extras = extras or {}
        self.title_suffix: str = extras.get("suffix", "")
        self.language: str = extras.get("language", "English")
        self.edition: str | None = extras.get("edition")
        self.known_from: str | None = extras.get("from")
        self.tags: str | None = extras.get("tags")
        self.freestyle: bool = extras.get("freestyle", False)
        self.rap: bool = extras.get("rap", False)
        self.artist = artist
        self.title_h = title_h
        self.title = slug(title_h)
        self.origins = origins
        self.duet = "d" in flags
        self.video = "v" in flags
        self.short = "s" in flags
        r = random.Random(f"song-{idx}-{title_h}")
        self.rnd = r
        self.qpm = r.choice([96, 104, 112, 120, 120, 128, 136]) if not self.short else 132
        self.minor = r.random() < 0.3
        self.root = r.randint(55, 62)  # tonic (MIDI) of the melody's octave
        self.year = r.randint(1979, 2025)
        self.genre = r.choice(GENRES)
        self.intro_bars = 4
        self.folder = f"{artist} - {self.title}" + ((" (Duet)" if self.duet else " (2)") if "2" in flags else "")
        if "2" in flags and self.language != "English":
            self.folder = f"{artist} - {self.title} ({self.language})"


def build_song(s: Song) -> dict:
    """Notes per voice (beats) and the backing events (seconds)."""
    r = s.rnd
    scale = MINOR if s.minor else MAJOR
    beat_s = 60 / (s.qpm * 4)
    bar_s = 16 * beat_s
    verse_pool = r.sample(RAP_LINES, 10) if s.rap else r.sample(VERSE_LINES, 6)
    refrains = r.sample(REFRAINS, 2)
    tail = r.choice(TITLE_TAILS)
    title_line = s.title_h.replace(",", "") + ("," + " " + tail if tail else "")
    chorus = [title_line, refrains[0], title_line, refrains[1]]
    if s.short:
        sections = [("verse", verse_pool[:2]), ("chorus", chorus), ("chorus", chorus)]
    elif s.rap:
        sections = [("verse", verse_pool[:6]), ("chorus", chorus), ("verse", verse_pool[6:10]), ("chorus", chorus)]
    else:
        sections = [("verse", verse_pool[:4]), ("chorus", chorus), ("verse", verse_pool[4:6]), ("chorus", chorus)]

    def degree_midi(deg: int, base: int) -> int:
        o, k = divmod(deg, 7)
        return base + 12 * o + scale[k]

    # Melodies are fixed per distinct lyric line, so a repeated chorus is sung the same way.
    memo: dict[str, list[tuple[int, int, int, str, bool]]] = {}

    def rap_melody(text: str) -> list[tuple[int, int, int, str, bool]]:
        """One syllable per beat (a few held two), the pitch wandering a little."""
        syl = syllables(text)
        slots = [1] * len(syl)
        for k in range(len(syl) - 1):
            if sum(slots) < 30 and r.random() < 0.12:
                slots[k] = 2
        notes, at, deg = [], 0, r.choice([0, 2])
        for txt, sl in zip(syl, slots):
            deg = max(-1, min(4, deg + r.choice([-1, 0, 0, 1])))
            notes.append((at, 1, degree_midi(deg, s.root), txt, False))
            at += sl
        return notes

    def melody(text: str, chorus_line: bool) -> list[tuple[int, int, int, str, bool]]:
        if text in memo:
            return memo[text]
        if s.rap and not chorus_line:
            memo[text] = rap_melody(text)
            return memo[text]
        syl = syllables(text)
        slots = rhythm(len(syl), r)
        deg = r.choice([2, 4]) if chorus_line else r.choice([0, 2])
        notes, at = [], 0
        for k, (txt, sl) in enumerate(zip(syl, slots)):
            if k:
                deg += r.choice([-2, -1, -1, 0, 1, 1, 2])
            lo, hi = (2, 9) if chorus_line else (-1, 6)
            deg = max(lo, min(hi, deg))
            if k == len(syl) - 1:
                deg = r.choice([0, 2, 4, 7]) if not chorus_line else r.choice([4, 7])
            midi = degree_midi(deg, s.root)
            length = sl - 1 if sl >= 4 else sl
            golden = chorus_line and k == len(syl) - 1 and text == title_line
            notes.append((at, length, midi, txt, golden))
            at += sl
        memo[text] = notes
        return notes

    voices: list[list] = [[], []] if s.duet else [[]]
    events: list[dict] = []
    progs = [[0, 4, 5, 3], [5, 3, 0, 4], [0, 5, 3, 4], [1, 4, 0, 5]]
    verse_prog, chorus_prog = r.sample(progs, 2)
    bar = s.intro_bars
    line_no = 0
    plan = [("intro", s.intro_bars, chorus_prog)]
    for name, lines in sections:
        plan.append((name, len(lines) * 2, chorus_prog if name == "chorus" else verse_prog))
        start_beat = (bar - s.intro_bars) * 16
        for li, text in enumerate(lines):
            b0 = start_beat + li * 32
            mel = melody(text, name == "chorus")
            if s.duet and name == "verse":
                targets = [line_no % 2]
            else:
                targets = list(range(len(voices)))
            # Note type: "*" golden, ":" normal, "F" freestyle (verse line 2 entirely, the
            # middle third of the other verse lines' syllables).
            n = len(mel)
            free = set()
            if s.freestyle and name == "verse":
                free = set(range(n)) if li == 1 else set(range(n // 3, max(n // 3 + 1, (2 * n) // 3)))
            kinds = ["F" if k in free else ("*" if g else ":") for k, (_a, _ln, _m, _t, g) in enumerate(mel)]
            if s.rap and name == "verse":
                # Rap: scored rap notes (R) and freestyle ones in runs of one to three; the
                # second and fourth line of a verse all freestyle, the fifth all but two notes.
                if li in (1, 3):
                    kinds = ["F"] * n
                elif li == 4:
                    kinds = ["R" if k in (n // 3, (2 * n) // 3) else "F" for k in range(n)]
                else:
                    kinds, kd = [], "R"
                    while len(kinds) < n:
                        kinds += [kd] * r.choice([1, 1, 2, 3])
                        kd = "F" if kd == "R" else "R"
                    kinds = kinds[:n]
            for v in targets:
                shift = -3 if (s.duet and v == 1 and name == "chorus") else 0
                voices[v].append([(b0 + a, ln, max(48, degree_midi_shift(m, shift, scale, s.root)), t, kd) for (a, ln, m, t, _g), kd in zip(mel, kinds)])
            for a, ln, m, t, g in mel:
                events.append({"i": "lead", "t": (s.intro_bars * 16 + b0 + a) * beat_s, "d": ln * beat_s, "m": m, "v": 1.0})
            line_no += 1
        bar += len(lines) * 2
    plan.append(("outro", 2, chorus_prog))
    total_bars = bar + 2

    # Backing: pads, bass, arpeggio, drums, bar by bar.
    b = 0
    for name, bars, prog in plan:
        for k in range(bars):
            t = (b + k) * bar_s
            deg = prog[k % 4]
            root = degree_midi(deg, s.root - 12)
            triad = [degree_midi(deg, s.root - 12), degree_midi(deg + 2, s.root - 12), degree_midi(deg + 4, s.root - 12)]
            for m in triad:
                events.append({"i": "pad", "t": t, "d": bar_s * 0.98, "m": m, "v": 0.8 if name == "verse" else 1})
            bass = root - 12 if root - 12 >= 33 else root
            for q in range(4):
                events.append({"i": "bass", "t": t + q * 4 * beat_s, "d": 3 * beat_s, "m": bass, "v": 1})
            if name != "outro" or k == 0:
                for e8 in range(8):
                    events.append({"i": "arp", "t": t + e8 * 2 * beat_s, "d": 1.6 * beat_s, "m": triad[e8 % 3] + 12 + (12 if e8 % 4 == 3 else 0), "v": 1})
            if name == "intro" and k < 2:
                continue
            for q in range(4):
                tq = t + q * 4 * beat_s
                if q in (0, 2) or (name == "chorus" and q == 3 and k % 2):
                    events.append({"i": "kick", "t": tq, "v": 1})
                if q in (1, 3) and name != "intro":
                    events.append({"i": "snare", "t": tq, "v": 1})
                events.append({"i": "hat", "t": tq, "v": 1})
                events.append({"i": "hat", "t": tq + 2 * beat_s, "v": 0.6})
        b += bars
    seconds = total_bars * bar_s + 1.5
    first_chorus_bar = s.intro_bars + (4 if s.short else 8)
    return {
        "voices": voices,
        "events": events,
        "seconds": seconds,
        "gap_ms": round(s.intro_bars * bar_s * 1000),
        "preview_s": round((first_chorus_bar * bar_s) - 1.0, 2),
        "beat_s": beat_s,
    }


def degree_midi_shift(m: int, shift: int, scale: list[int], root: int) -> int:
    """Moves a melody note `shift` scale degrees (duet harmony)."""
    if shift == 0:
        return m
    pcs = sorted({(root + p) % 12 for p in scale})
    cur = m
    steps = abs(shift)
    while steps:
        cur += -1 if shift < 0 else 1
        if cur % 12 in pcs:
            steps -= 1
    return cur


def chart(s: Song, data: dict, files: dict[str, str]) -> str:
    h = [
        "#VERSION:1.1.0",
        f"#TITLE:{s.title}{s.title_suffix}",
        f"#ARTIST:{s.artist}",
        f"#LANGUAGE:{s.language}",
        f"#GENRE:{s.genre}",
        f"#YEAR:{s.year}",
        "#CREATOR:ultragecko demo generator",
        *([f"#EDITION:{s.edition}"] if s.edition else []),
        *([f"#TAGS:{s.tags}"] if s.tags else []),
        *([f"#ULTRAGECKO-FROM:{s.known_from}"] if s.known_from else []),
        f"#AUDIO:{files['audio']}",
        f"#MP3:{files['audio']}",
        f"#COVER:{files['cover']}",
        f"#BACKGROUND:{files['background']}",
    ]
    if "video" in files:
        h += [f"#VIDEO:{files['video']}", "#VIDEOGAP:0"]
    h += [f"#BPM:{s.qpm}", f"#GAP:{data['gap_ms']}", f"#PREVIEWSTART:{data['preview_s']}"]
    if s.duet:
        a, b = DUET_NAMES[s.artist]
        h += [f"#P1:{a}", f"#P2:{b}"]
    h.append(f"#ULTRAGECKO-ORIGIN:{s.origins}")
    body: list[str] = []
    for v, lines in enumerate(data["voices"]):
        if s.duet:
            body.append(f"P{v + 1}")
        for li, notes in enumerate(lines):
            for a, ln, m, t, kind in notes:
                body.append(f"{kind} {a} {ln} {m - 60} {t}")
            if li < len(lines) - 1:
                last = notes[-1]
                nxt = lines[li + 1][0][0]
                body.append(f"- {min(last[0] + last[1] + 2, nxt)}")
    body.append("E")
    return "\n".join(h + body) + "\n"


def draw_pictures(s: Song, folder: str) -> str:
    """Writes the song's cover and background; returns the cover family."""
    i = s.idx
    pal = PALETTES[(i * 3 + i // 10) % len(PALETTES)]
    neon = lambda w, h, dim: art(i % 10, w, h, pal, random.Random(f"art-{i}"), dim=dim)  # noqa: E731
    cover, bg, fam = pictures(i, s.title, s.artist, neon)
    cover.save(os.path.join(folder, f"{s.folder} [CO].jpg"), quality=88)
    bg.save(os.path.join(folder, f"{s.folder} [BG].jpg"), quality=85)
    return fam


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "testdata", "generated", "demo-library"))
    ap.add_argument("--force", action="store_true", help="regenerate everything (else existing songs are kept)")
    ap.add_argument("--covers-only", action="store_true", help="only redraw covers and backgrounds of existing songs")
    args = ap.parse_args()
    out = os.path.abspath(args.out)
    if args.covers_only:
        fams: dict[str, int] = {}
        for i, entry in enumerate(SONGS):
            s = Song(i, *entry)
            folder = os.path.join(out, s.folder)
            if os.path.isdir(folder):
                f = draw_pictures(s, folder)
                fams[f] = fams.get(f, 0) + 1
        print(f"covers {sum(fams.values())}: {fams}")
        return
    if args.force and os.path.isdir(out):
        shutil.rmtree(out)
    os.makedirs(out, exist_ok=True)
    work = tempfile.mkdtemp(prefix="ug-demo-")
    jobs, encode = [], []
    try:
        for i, entry in enumerate(SONGS):
            s = Song(i, *entry)
            folder = os.path.join(out, s.folder)
            txt = os.path.join(folder, f"{s.folder}.txt")
            if os.path.exists(txt):
                # Kept; only its chart is rewritten when the generator now writes it
                # differently (e.g. a new header): melodies and media are deterministic.
                files = {"audio": f"{s.folder}.mp3", "cover": f"{s.folder} [CO].jpg", "background": f"{s.folder} [BG].jpg"}
                if s.video:
                    files["video"] = f"{s.folder}.mp4"
                text = chart(s, build_song(s), files)
                with open(txt, encoding="utf-8") as f:
                    if f.read() != text:
                        with open(txt, "w", encoding="utf-8", newline="\n") as w:
                            w.write(text)
                        print(f"chart  {s.folder} (updated)")
                continue
            os.makedirs(folder, exist_ok=True)
            data = build_song(s)
            files = {"audio": f"{s.folder}.mp3", "cover": f"{s.folder} [CO].jpg", "background": f"{s.folder} [BG].jpg"}
            if s.video:
                files["video"] = f"{s.folder}.mp4"
            pal = PALETTES[(i * 3 + i // 10) % len(PALETTES)]
            draw_pictures(s, folder)
            wav = os.path.join(work, f"{i}.wav")
            jobs.append({"out": wav, "seconds": data["seconds"], "events": data["events"], "echo": 3 * 4 * data["beat_s"] / 2})
            encode.append((wav, os.path.join(folder, files["audio"]), s, data, pal, files))
            with open(txt, "w", encoding="utf-8", newline="\n") as f:
                f.write(chart(s, data, files))
            print(f"chart  {s.folder}{'  (duet)' if s.duet else ''}{'  (video)' if s.video else ''}")
        if jobs:
            jf = os.path.join(work, "jobs.json")
            with open(jf, "w") as f:
                json.dump(jobs, f)
            print(f"synth  {len(jobs)} backing tracks")
            run(["node", os.path.join(ROOT, "scripts", "demo-synth.mjs"), jf])
        for wav, mp3, s, data, pal, files in encode:
            run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", wav, "-c:a", "libmp3lame", "-q:a", "5", mp3])
            if "video" in files:
                video(os.path.join(os.path.dirname(mp3), files["video"]), data["seconds"], pal, s.idx)
        print(f"done   {out}")
    finally:
        shutil.rmtree(work, ignore_errors=True)


def video(path: str, seconds: float, pal: tuple[str, str, str, str], idx: int) -> None:
    """An abstract video: slowly sweeping neon light beams (no audio track)."""
    c1, c2, top, bottom = pal
    dark = lambda c, f: "0x%02x%02x%02x" % tuple(round(v * f) for v in hexrgb(c))  # noqa: E731
    src = (
        f"gradients=s=1280x720:r=30:d={seconds:.2f}:c0={dark(bottom, 1)}:c1={dark(c1, 0.55)}:c2={dark(top, 1.2)}:"
        f"c3={dark(c2, 0.5)}:c4={dark(bottom, 1)}:nb_colors=5:speed=0.01:type=linear:seed={idx}"
    )
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", src,
        "-vf", "noise=alls=6:allf=t,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30",
        "-movflags", "+faststart", path,
    ])


if __name__ == "__main__":
    sys.exit(main())
