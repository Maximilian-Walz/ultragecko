#!/usr/bin/env python3
"""Shrinks screenshots for the README: 256-colour palette PNGs via libimagequant (as
pngquant does; Pillow is built with it), dithered, maximum zlib compression.

    python3 scripts/optimize-png.py OUT_DIR file.png [...]

Writes OUT_DIR/<name>.png for every input and prints the sizes. Falls back to Pillow's
own quantizer when libimagequant is missing.
"""
import os
import sys

from PIL import Image, features


def main() -> None:
    out, files = sys.argv[1], sys.argv[2:]
    os.makedirs(out, exist_ok=True)
    method = Image.Quantize.LIBIMAGEQUANT if features.check("libimagequant") else Image.Quantize.MEDIANCUT
    for f in files:
        im = Image.open(f).convert("RGB")
        q = im.quantize(colors=256, method=method, dither=Image.Dither.FLOYDSTEINBERG)
        target = os.path.join(out, os.path.basename(f))
        q.save(target, optimize=True)
        print(f"{os.path.getsize(f) / 1e6:5.2f} MB -> {os.path.getsize(target) / 1e6:5.2f} MB  {target}")


if __name__ == "__main__":
    main()
