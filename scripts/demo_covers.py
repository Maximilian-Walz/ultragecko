"""Cover art for the demo library (used by scripts/gen-demo-library.py).

A made-up record collection should look like one: different eras and design habits, light
and dark. Each song gets one of these families (at most a quarter neon):

  neon      glowing tubes on night violet (drawn by gen-demo-library.py's `art`)
  typo      typographic: the fictional title/artist as the design, several treatments
  bauhaus   flat geometric shapes in muted or pastel colours on paper
  duotone   two-colour grainy gradient with small type
  collage   torn paper shapes with shadows on a paper ground, a type label
  minimal   dark (or white) ground with one small mark and tiny type
  pop       bright flat colour blocks and bold type
  photo     soft "photo" of a sky and hills (or water) built from gradients and noise

Everything is drawn here from scratch; type uses only the fonts bundled with the game
(Fontsource packages in node_modules) and Pillow's default font. No logos, no real
artists, no imitations of existing covers.
"""
from __future__ import annotations

import glob
import math
import os
import random
from typing import Callable

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 1024  # drawing size; covers are saved at 512

FAMILIES = ["neon"] * 8 + ["typo"] * 7 + ["bauhaus"] * 4 + ["duotone"] * 5 + ["collage"] * 4 + ["minimal"] * 4 + ["pop"] * 4 + ["photo"] * 4


def _font_file(pkg_glob: str, name: str) -> str | None:
    hits = glob.glob(os.path.join(ROOT, "node_modules", ".pnpm", pkg_glob, "node_modules", "@fontsource*", "*", "files", name))
    return hits[0] if hits else None


FONT_FILES = {
    "condensed": _font_file("@fontsource-variable+big-shoulders-display@*", "big-shoulders-display-latin-wght-normal.woff2"),
    "sans": _font_file("@fontsource-variable+atkinson-hyperlegible-next@*", "atkinson-hyperlegible-next-latin-wght-normal.woff2"),
    "italic": _font_file("@fontsource-variable+atkinson-hyperlegible-next@*", "atkinson-hyperlegible-next-latin-wght-italic.woff2"),
    "round": _font_file("@fontsource+tilt-neon@*", "tilt-neon-latin-400-normal.woff2"),
}


def font(kind: str, size: int, weight: int | None = None) -> ImageFont.FreeTypeFont:
    path = FONT_FILES.get(kind)
    if kind == "default" or not path:
        return ImageFont.load_default(size)
    f = ImageFont.truetype(path, size)
    if weight is not None:
        try:
            f.set_variation_by_axes([weight])
        except Exception:  # not a variable font
            pass
    return f


def rgb(c: str) -> tuple[int, int, int]:
    c = c.lstrip("#")
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))


def lerp(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return (round(a[0] + (b[0] - a[0]) * t), round(a[1] + (b[1] - a[1]) * t), round(a[2] + (b[2] - a[2]) * t))


def grain(im: Image.Image, amount: float, sigma: int = 40) -> Image.Image:
    noise = Image.effect_noise(im.size, sigma).convert("RGB")
    return Image.blend(im, ImageChops.overlay(im, noise), amount)


def fit(text: str, kind: str, weight: int | None, max_w: float, max_size: int, min_size: int = 10) -> ImageFont.FreeTypeFont:
    size = max_size
    while size > min_size:
        f = font(kind, size, weight)
        l, t, r, b = f.getbbox(text)
        if r - l <= max_w:
            return f
        size = int(size * 0.94)
    return font(kind, min_size, weight)


def spaced(d: ImageDraw.ImageDraw, xy: tuple[float, float], text: str, f: ImageFont.FreeTypeFont, fill, track: float, anchor: str = "l") -> None:
    """Letter-spaced text; anchor l (left) or m (centred) on x, baseline-ish top on y."""
    widths = [f.getlength(ch) for ch in text]
    total = sum(widths) + track * (len(text) - 1)
    x = xy[0] - (total / 2 if anchor == "m" else total if anchor == "r" else 0)
    for ch, w in zip(text, widths):
        d.text((x, xy[1]), ch, font=f, fill=fill)
        x += w + track


PASTEL = ["#f1e9d8", "#e9dcc4", "#dfe6dd", "#f3d9cf", "#e4e1ef", "#f4ecc9"]
MUTED = ["#c8664b", "#d9a441", "#243a5e", "#3f7f7a", "#7a7f3a", "#a9b8a0", "#e8b4a6", "#9cc3d5", "#1f1d1b", "#8c4a5e", "#5d6d8c"]
POP = ["#ff3b30", "#ffcc00", "#0057ff", "#00c389", "#ff7ab6", "#7b2cff", "#ff8a00", "#111111", "#ffffff", "#00b3ff"]
DUOS = [("#1d2b64", "#f8a86b"), ("#3b1e54", "#f6b6c8"), ("#0f3d3e", "#c7e56b"), ("#5a1f1f", "#f3c969"), ("#20252f", "#8fd3e8"),
        ("#2d1b3d", "#ff8f6b"), ("#123524", "#e9d8a6"), ("#3a2e8c", "#7ee0c3")]
SKIES = [
    ["#2b3a67", "#c96f73", "#f2c48f"],  # sunset
    ["#a8c0d8", "#f7d9c4", "#f4b6a2"],  # dawn
    ["#3f7fbf", "#94c8ea", "#e6f2f8"],  # clear day
    ["#191b38", "#4f437c", "#c98aa6"],  # dusk
    ["#7f8b96", "#bfc8ce", "#e2e5e7"],  # fog
    ["#0d2235", "#2f5b73", "#b9c9a8"],  # teal evening
]


# ----------------------------------------------------------------------------- families


def typo(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    v = nth % 5
    if v == 0:  # stacked condensed caps filling the cover
        bg, fg = r.choice([("#f1e9d8", "#1f1d1b"), ("#1f1d1b", "#f1e9d8"), ("#c8664b", "#f4ecc9"), ("#243a5e", "#f3d9cf"), ("#ffcc00", "#111111")])
        im = Image.new("RGB", (S, S), bg)
        d = ImageDraw.Draw(im)
        words = title.upper().split()
        y = 70
        lines = words if len(words) > 1 else [words[0][: len(words[0]) // 2 + 1], words[0][len(words[0]) // 2 + 1 :]]
        h_each = (S - 260) / len(lines)
        for w in lines:
            f = fit(w, "condensed", 850, S - 140, int(h_each * 1.25))
            l, t, rr, b = f.getbbox(w)
            d.text((70 - l, y - t), w, font=f, fill=fg)
            y += (b - t) + 26
        fs = font("sans", 34, 600)
        d.text((72, S - 110), artist, font=fs, fill=fg)
        d.line([72, S - 130, S - 72, S - 130], fill=fg, width=3)
        return grain(im, 0.12)
    if v == 1:  # quiet light lowercase with a rule
        bg = r.choice(PASTEL)
        ink = r.choice(["#1f1d1b", "#243a5e", "#5a1f1f", "#123524"])
        im = Image.new("RGB", (S, S), bg)
        d = ImageDraw.Draw(im)
        f = fit(title.lower(), "sans", 250, S - 200, 120)
        d.text((S / 2, S * 0.46), title.lower(), font=f, fill=ink, anchor="ms")
        d.line([S / 2 - 60, S * 0.52, S / 2 + 60, S * 0.52], fill=ink, width=3)
        spaced(d, (S / 2, S * 0.56), artist.upper(), font("sans", 28, 700), ink, 9, "m")
        return grain(im, 0.1)
    if v == 2:  # title running up the left edge, colour block
        bg, block, fg = r.choice([("#141414", "#d9a441", "#f1e9d8"), ("#f3d9cf", "#8c4a5e", "#1f1d1b"), ("#e4e1ef", "#3a2e8c", "#1f1d1b"), ("#123524", "#e9d8a6", "#e9d8a6")])
        im = Image.new("RGB", (S, S), bg)
        d = ImageDraw.Draw(im)
        bx = int(S * r.uniform(0.42, 0.55))
        d.rectangle([bx, 0, S, S], fill=block)
        txt = Image.new("RGBA", (S, 300), (0, 0, 0, 0))
        f = fit(title.upper(), "condensed", 700, S - 120, 230)
        ImageDraw.Draw(txt).text((60, 20), title.upper(), font=f, fill=fg)
        im.paste(txt.rotate(90, expand=True), (40, 0), txt.rotate(90, expand=True))
        spaced(d, (bx + 40, 60), artist.upper(), font("sans", 30, 700), bg, 6)
        return grain(im, 0.12)
    if v == 3:  # one huge word bleeding off the edge, default font
        bg, fg, acc = r.choice([("#e9dcc4", "#c8664b", "#1f1d1b"), ("#0057ff", "#ffffff", "#ffcc00"), ("#1f1d1b", "#ff7ab6", "#f1e9d8"), ("#dfe6dd", "#3f7f7a", "#1f1d1b")])
        im = Image.new("RGB", (S, S), bg)
        d = ImageDraw.Draw(im)
        word = max(title.replace(",", "").split(), key=len)
        f = font("default", 520)
        d.text((-40, S * 0.18), word.lower(), font=f, fill=fg)
        fs = font("default", 40)
        d.text((60, S - 150), title, font=fs, fill=acc)
        d.text((60, S - 100), artist, font=font("default", 30), fill=acc)
        return grain(im, 0.1)
    # repeated title as a pattern, alternating colours
    bg, a, b = r.choice([("#f4ecc9", "#c8664b", "#243a5e"), ("#111111", "#ff3b30", "#f1e9d8"), ("#e4e1ef", "#7b2cff", "#00b3ff"), ("#3b1e54", "#f6b6c8", "#f8a86b")])
    im = Image.new("RGB", (S, S), bg)
    d = ImageDraw.Draw(im)
    f = font("condensed", 96, 800)
    line = (title.upper() + " · ") * 4
    for k in range(11):
        d.text((-((k * 137) % 400), 20 + k * 92), line, font=f, fill=a if k % 2 else b)
    box_w, box_h = S * 0.62, 150
    d.rectangle([(S - box_w) / 2, S / 2 - box_h / 2, (S + box_w) / 2, S / 2 + box_h / 2], fill=bg)
    spaced(d, (S / 2, S / 2 - 22), artist.upper(), font("sans", 40, 700), a, 8, "m")
    return grain(im, 0.1)


def bauhaus(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    bg = rgb(r.choice(PASTEL))
    cols = [rgb(c) for c in r.sample(MUTED, 4)]
    im = Image.new("RGB", (S, S), bg)
    d = ImageDraw.Draw(im)
    n = r.choice([2, 3, 3, 4])
    m = 90
    cell = (S - 2 * m) / n
    for gy in range(n):
        for gx in range(n):
            if r.random() < 0.25:
                continue
            x0, y0 = m + gx * cell, m + gy * cell
            x1, y1 = x0 + cell, y0 + cell
            c = r.choice(cols)
            k = r.randrange(6)
            if k == 0:
                d.ellipse([x0 + 6, y0 + 6, x1 - 6, y1 - 6], fill=c)
            elif k == 1:  # quarter circle from a corner
                cx, cy = r.choice([(x0, y0), (x1, y0), (x0, y1), (x1, y1)])
                d.ellipse([cx - cell, cy - cell, cx + cell, cy + cell], fill=c)
            elif k == 2:  # half circle
                d.pieslice([x0, y0, x1, y1], r.choice([0, 90, 180, 270]), r.choice([0, 90, 180, 270]) + 180, fill=c)
            elif k == 3:
                d.rectangle([x0, y0 + cell * 0.3, x1, y1 - cell * 0.3], fill=c)
            elif k == 4:
                d.polygon([(x0, y1), (x1, y1), (x0 + cell / 2, y0)], fill=c)
            else:
                for s in range(4):
                    d.rectangle([x0, y0 + s * cell / 4, x1, y0 + s * cell / 4 + cell / 10], fill=c)
    # Shapes bleed between cells: mask back to the margin.
    frame = Image.new("RGB", (S, S), bg)
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rectangle([m, m, S - m, S - m], fill=255)
    im = Image.composite(im, frame, mask)
    d = ImageDraw.Draw(im)
    ink = lerp(cols[0], (20, 20, 20), 0.5)
    spaced(d, (m, S - m + 22), artist.upper(), font("sans", 26, 700), ink, 5)
    spaced(d, (S - m, S - m + 22), title, font("sans", 26, 400), ink, 1, "r")
    return grain(im, 0.14, 30)


def duotone(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    a, b = (rgb(c) for c in DUOS[(nth * 3) % len(DUOS)])
    if r.random() < 0.4:
        a, b = b, a
    im = Image.new("RGB", (S, S), a)
    blobs = Image.new("L", (S, S), 0)
    bd = ImageDraw.Draw(blobs)
    for _ in range(r.randint(2, 4)):
        rad = r.uniform(180, 380)
        x, y = r.uniform(0.1, 0.9) * S, r.uniform(0.1, 0.9) * S
        bd.ellipse([x - rad, y - rad, x + rad, y + rad], fill=r.randint(170, 255))
    blobs = blobs.filter(ImageFilter.GaussianBlur(r.uniform(90, 160)))
    im = Image.composite(Image.new("RGB", (S, S), b), im, blobs)
    im = grain(im, 0.45, 70)
    d = ImageDraw.Draw(im)
    v = nth % 3

    def ink_for(box: tuple[int, int, int, int]) -> tuple[int, int, int]:
        """Near-white or near-black, whichever reads on the gradient under the text."""
        m = im.crop(box).resize((1, 1), Image.BOX).getpixel((0, 0))
        lum = 0.3 * m[0] + 0.59 * m[1] + 0.11 * m[2]
        return (246, 240, 232) if lum < 140 else (22, 18, 26)

    ink = ink_for((60, S - 200, S // 2, S - 50) if v == 0 else (60, 40, S - 60, 230) if v == 2 else (0, S - 160, S, S))
    if v == 0:
        d.text((70, S - 120), title.lower(), font=font("sans", 54, 300), fill=ink)
        d.text((70, S - 170), artist.lower(), font=font("sans", 30, 600), fill=ink)
    elif v == 1:
        spaced(d, (S / 2, 80), artist.upper(), font("sans", 30, 700), ink_for((0, 50, S, 130)), 12, "m")
        d.text((S / 2, S - 80), title, font=font("italic", 50, 400), fill=ink, anchor="ms")
    else:
        d.text((70, 60), title.upper(), font=fit(title.upper(), "condensed", 300, S - 140, 150), fill=ink)
        d.text((70, S - 100), artist, font=font("sans", 32, 500), fill=ink_for((60, S - 120, S // 2, S - 50)))
    return im


def torn(poly: list[tuple[float, float]], r: random.Random, jag: float) -> list[tuple[float, float]]:
    out = []
    for i, (x0, y0) in enumerate(poly):
        x1, y1 = poly[(i + 1) % len(poly)]
        steps = max(2, int(math.hypot(x1 - x0, y1 - y0) / 14))
        for s in range(steps):
            t = s / steps
            out.append((x0 + (x1 - x0) * t + r.uniform(-jag, jag), y0 + (y1 - y0) * t + r.uniform(-jag, jag)))
    return out


def collage(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    paper = rgb(r.choice(["#efe6d2", "#ece4d6", "#e8e2d0", "#f2ece0"]))
    im = grain(Image.new("RGB", (S, S), paper), 0.25, 25)
    cols = [rgb(c) for c in r.sample(MUTED + ["#2b4a6f", "#b5523b", "#d8c27a"], 5)]
    for k in range(r.randint(3, 6)):
        w, h = r.uniform(0.25, 0.65) * S, r.uniform(0.15, 0.5) * S
        cx, cy = r.uniform(0.25, 0.75) * S, r.uniform(0.25, 0.75) * S
        ang = math.radians(r.uniform(-25, 25))
        pts = [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]
        if r.random() < 0.3:  # a torn circle instead
            rad = min(w, h) / 1.6
            pts = [(rad * math.cos(t / 24 * 2 * math.pi), rad * math.sin(t / 24 * 2 * math.pi)) for t in range(24)]
        pts = [(cx + x * math.cos(ang) - y * math.sin(ang), cy + x * math.sin(ang) + y * math.cos(ang)) for x, y in pts]
        shape = torn(pts, r, 5)
        shadow = Image.new("L", (S, S), 0)
        ImageDraw.Draw(shadow).polygon([(x + 10, y + 14) for x, y in shape], fill=110)
        im = Image.composite(Image.new("RGB", (S, S), (40, 32, 24)), im, shadow.filter(ImageFilter.GaussianBlur(12)))
        layer = grain(Image.new("RGB", (S, S), cols[k % len(cols)]), 0.3, 30)
        mask = Image.new("L", (S, S), 0)
        ImageDraw.Draw(mask).polygon(shape, fill=255)
        im = Image.composite(layer, im, mask)
    # A typed label strip.
    label = Image.new("RGBA", (int(S * 0.7), 130), (250, 247, 240, 255))
    ld = ImageDraw.Draw(label)
    ld.text((24, 14), title.upper(), font=fit(title.upper(), "condensed", 700, S * 0.7 - 48, 70), fill=(30, 28, 26))
    ld.text((26, 88), artist, font=font("sans", 26, 500), fill=(90, 80, 70))
    lab = label.rotate(r.uniform(-6, 6), expand=True, resample=Image.BICUBIC)
    im.paste(lab, (int(S * r.uniform(0.08, 0.22)), int(S * r.choice([0.08, 0.72]))), lab)
    return im


def minimal(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    light = nth % 2 == 1
    bg = rgb(r.choice(["#f4f2ee", "#ebe8e2"])) if light else rgb(r.choice(["#121212", "#1a1c21", "#12201a", "#1b1426", "#201a16"]))
    acc = rgb(r.choice(["#c8664b", "#d9a441", "#e9e4da", "#9cc3d5", "#e8b4a6"] if not light else ["#1f1d1b", "#c8664b", "#243a5e"]))
    im = Image.new("RGB", (S, S), bg)
    d = ImageDraw.Draw(im)
    cx, cy = S / 2 + r.choice([0, 0, -120, 120]), S * r.choice([0.42, 0.45, 0.5])
    k = nth % 5
    if k == 0:
        d.ellipse([cx - 70, cy - 70, cx + 70, cy + 70], outline=acc, width=5)
    elif k == 1:
        d.ellipse([cx - 22, cy - 22, cx + 22, cy + 22], fill=acc)
    elif k == 2:
        d.line([cx - 160, cy, cx + 160, cy], fill=acc, width=4)
    elif k == 3:
        d.rectangle([cx - 45, cy - 45, cx + 45, cy + 45], outline=acc, width=5)
    else:
        for j in range(5):
            d.line([cx - 90, cy - 60 + j * 30, cx + 90, cy - 60 + j * 30], fill=acc, width=3)
    ink = lerp(bg, (255, 255, 255) if not light else (0, 0, 0), 0.75)
    spaced(d, (S / 2, S - 150), artist.upper(), font("sans", 26, 600), ink, 10, "m")
    spaced(d, (S / 2, S - 110), title.lower(), font("sans", 24, 300), lerp(ink, bg, 0.3), 4, "m")
    return grain(im, 0.12, 25)


def pop(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    cols = [rgb(c) for c in r.sample(POP, 4)]
    im = Image.new("RGB", (S, S), cols[0])
    d = ImageDraw.Draw(im)
    v = nth % 3
    if v == 0:  # diagonal split and a big disc
        d.polygon([(0, S), (S, 0), (S, S)], fill=cols[1])
        rad = r.uniform(200, 300)
        cx, cy = r.uniform(0.3, 0.7) * S, r.uniform(0.3, 0.7) * S
        d.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=cols[2])
    elif v == 1:  # thick stripes
        w = S / r.choice([5, 6, 7])
        for k in range(10):
            if k % 2:
                d.rectangle([k * w, 0, k * w + w, S], fill=cols[1 + k % 2])
    else:  # blocks
        x = r.uniform(0.35, 0.6) * S
        y = r.uniform(0.35, 0.6) * S
        d.rectangle([0, 0, x, y], fill=cols[1])
        d.rectangle([x, y, S, S], fill=cols[2])
        d.ellipse([x - 90, y - 90, x + 90, y + 90], fill=cols[3])
    text = title.upper()
    f = fit(text, "condensed", 900, S - 120, 220)
    ink = (17, 17, 17) if sum(cols[3]) > 400 else (255, 255, 255)
    tx, ty = 60, S - 80
    d.text((tx + 8, ty + 8), text, font=f, fill=cols[3], anchor="ls")
    d.text((tx, ty), text, font=f, fill=ink, anchor="ls")
    d.rectangle([60, 50, 60 + font("sans", 30, 800).getlength(artist.upper()) + 30, 104], fill=(17, 17, 17))
    d.text((75, 58), artist.upper(), font=font("sans", 30, 800), fill=(255, 255, 255))
    return grain(im, 0.08, 20)


def ridge(r: random.Random, base: float, amp: float) -> list[float]:
    """Midpoint-displacement hill line, S+1 points."""
    n = 64
    pts = [base + r.uniform(-amp, amp), base + r.uniform(-amp, amp)]
    span = amp
    while len(pts) < n + 1:
        nxt = []
        for a, b in zip(pts, pts[1:]):
            nxt += [a, (a + b) / 2 + r.uniform(-span, span)]
        nxt.append(pts[-1])
        pts = nxt
        span *= 0.55
    return [pts[int(i * (len(pts) - 1) / S)] for i in range(S + 1)]


def photo(r: random.Random, title: str, artist: str, nth: int) -> Image.Image:
    sky = [rgb(c) for c in SKIES[(nth * 2 + 1) % len(SKIES)]]
    col = Image.new("RGB", (1, S))
    for y in range(S):
        t = y / (S * 0.65)
        c = lerp(sky[0], sky[1], min(1, t * 2)) if t < 0.5 else lerp(sky[1], sky[2], min(1, (t - 0.5) * 2))
        col.putpixel((0, y), c)
    im = col.resize((S, S))
    # Sun or moon, soft.
    glow = Image.new("L", (S, S), 0)
    sx, sy, sr = r.uniform(0.25, 0.75) * S, r.uniform(0.3, 0.55) * S, r.uniform(40, 80)
    ImageDraw.Draw(glow).ellipse([sx - sr, sy - sr, sx + sr, sy + sr], fill=255)
    im = Image.composite(Image.new("RGB", (S, S), lerp(sky[2], (255, 250, 235), 0.7)), im, glow.filter(ImageFilter.GaussianBlur(sr * 0.6)))
    # Clouds: blurred noise, thresholded softly.
    clouds = Image.effect_noise((S // 16, S // 16), 90).resize((S, S), Image.BICUBIC).filter(ImageFilter.GaussianBlur(30))
    clouds = clouds.point(lambda v: max(0, v - 150) * 2)
    im = Image.composite(Image.new("RGB", (S, S), lerp(sky[2], (255, 255, 255), 0.4)), im, clouds.point(lambda v: v // 3))
    water = r.random() < 0.35
    layers = 3 if water else 4
    horizon = S * r.uniform(0.58, 0.68)
    for k in range(layers):
        t = (k + 1) / layers
        c = lerp(lerp(sky[1], sky[2], 0.5), lerp(sky[0], (10, 12, 18), 0.6), t)
        line = ridge(r, horizon + k * S * 0.06, S * (0.07 - k * 0.01))
        mask = Image.new("L", (S, S), 0)
        ImageDraw.Draw(mask).polygon([(x, line[x]) for x in range(S + 1)] + [(S, S), (0, S)], fill=255)
        im = Image.composite(Image.new("RGB", (S, S), c), im, mask.filter(ImageFilter.GaussianBlur(2.5 - k * 0.5)))
    if water:
        wl = int(horizon + layers * S * 0.06 + 30)
        refl = im.crop((0, 2 * wl - S, S, wl)).transpose(Image.FLIP_TOP_BOTTOM).filter(ImageFilter.GaussianBlur(6))
        refl = Image.blend(refl, Image.new("RGB", refl.size, lerp(sky[0], (0, 0, 0), 0.4)), 0.35)
        im.paste(refl, (0, wl))
    im = im.filter(ImageFilter.GaussianBlur(1.2))
    im = grain(im, 0.22, 30)
    d = ImageDraw.Draw(im)
    if r.random() < 0.6:
        spaced(d, (S / 2, 80), artist.upper(), font("sans", 28, 600), (250, 248, 242), 10, "m")
        d.text((S / 2, 150), title, font=font("italic", 44, 400), fill=(250, 248, 242), anchor="ms")
    else:
        d.text((60, S - 70), f"{artist} — {title}", font=font("sans", 30, 500), fill=(250, 248, 242))
    return im


DRAW: dict[str, Callable[[random.Random, str, str, int], Image.Image]] = {
    "typo": typo, "bauhaus": bauhaus, "duotone": duotone, "collage": collage, "minimal": minimal, "pop": pop, "photo": photo,
}


def family(idx: int) -> tuple[str, int]:
    """The song's cover family and how many songs before it have the same one."""
    order = FAMILIES[:]
    random.Random("demo-cover-families").shuffle(order)
    fam = order[idx % len(order)]
    return fam, order[: idx % len(order)].count(fam)


def pictures(idx: int, title: str, artist: str, neon: Callable[[int, int, float], Image.Image]) -> tuple[Image.Image, Image.Image, str]:
    """(cover 512x512, background 1280x720, family name) for song `idx`."""
    fam, nth = family(idx)
    if fam == "neon":
        return neon(S, S, 1.0).resize((512, 512), Image.LANCZOS), neon(1280, 720, 0.7), fam
    big = DRAW[fam](random.Random(f"cover-{idx}-{title}"), title, artist, nth)
    # Background: the cover widened, blurred and dimmed, as many real songs ship it.
    bg = big.resize((1280, 1280), Image.LANCZOS).crop((0, 280, 1280, 1000)).filter(ImageFilter.GaussianBlur(28))
    bg = Image.blend(bg, Image.new("RGB", bg.size, (8, 6, 14)), 0.45)
    return big.resize((512, 512), Image.LANCZOS), bg, fam
