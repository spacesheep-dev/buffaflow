#!/usr/bin/env python3
"""Buffaflow.app's icon: the mascot (buffalo.svg, pixel art) on a white rounded-square tile, every size an .icns holds.

`python3 icon.py <out.icns> [--png <preview.png>]`, run by bundle.sh. Python's standard library and macOS's iconutil
only. buffalo.svg is a copy of the final mascot art, never edited: replace the file to change the art.

Layout follows Apple's 1024 grid: an 824 px tile with a soft shadow, the buffalo centred on it. The buffalo is scaled
by a whole number with nearest-neighbour only, so its pixels stay square and sharp at every size; only the tile's edge
and shadow are smoothed. Below 128 px the tile fills the canvas, so the buffalo keeps at least one pixel per cell.
"""
import math
import os
import re
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
TILE = 824 / 1024  # the tile's side, of the canvas (Apple's macOS icon grid)
RADIUS = 185.4 / 824  # its corner radius, of its side
FILL = 0.62  # the buffalo's height, at most, of the tile's
SHADOW = (12 / 1024, 32 / 1024, 0.24)  # its shadow: drop and blur, of the canvas, and darkest alpha
# The .iconset's files: name, pixels.
SIZES = [(f"icon_{s}x{s}{'@2x' if x == 2 else ''}.png", s * x) for s in (16, 32, 128, 256, 512) for x in (1, 2)]


def cells(svg):
    """The art's cells: (column, row, rgb), painted in order, and its width and height in cells."""
    out, cell = [], None
    for fill, d in re.findall(r'<path fill="#([0-9a-fA-F]{6})" d="([^"]+)"', svg):
        rgb = tuple(int(fill[i : i + 2], 16) for i in (0, 2, 4))
        for x, y, w, h in re.findall(r"M(\d+) (\d+)h(\d+)v(\d+)h-\d+z", d):
            cell = cell or int(w)
            assert int(w) == int(h) == cell, "buffalo.svg: every cell is the same square"
            out.append((int(x) // cell, int(y) // cell, rgb))
    w, h = re.search(r'viewBox="0 0 (\d+) (\d+)"', svg).groups()
    return out, int(w) // cell, int(h) // cell


def rounded(px, py, c, half, r):
    """Signed distance from (px, py) to a rounded square: centre c, half side, corner radius r (negative inside)."""
    qx, qy = abs(px - c) - (half - r), abs(py - c) - (half - r)
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r


def render(size, art):
    """One size's RGBA pixels, as rows of bytes."""
    painted, cols, rows = art
    tile = round(size * TILE) if size >= 128 else size
    off = (size - tile) / 2
    half, r, c = tile / 2, tile * RADIUS, size / 2
    drop, blur, dark = (SHADOW[0] * size, SHADOW[1] * size, SHADOW[2]) if size >= 128 else (0, 0, 0)
    px = [[0.0, 0.0, 0.0, 0.0] for _ in range(size * size)]
    for y in range(size):
        for x in range(size):
            cx, cy = x + 0.5, y + 0.5
            cover = min(max(0.5 - rounded(cx, cy, c, half, r), 0.0), 1.0)
            shade = 0.0
            if dark and cover < 1:
                d = rounded(cx, cy - drop, c, half, r)
                t = min(max(d / blur, 0.0), 1.0)
                shade = dark * (1 - t) * (1 - t)
            # White over the shadow: alpha a, colour premultiplied then divided back.
            a = cover + shade * (1 - cover)
            v = 255 * cover / a if a else 0
            px[y * size + x] = [v, v, v, a]
    k = (tile * FILL if size >= 128 else size - 2) // rows
    k = max(int(k), 1)
    x0 = int(off + (tile - cols * k) // 2)
    y0 = int(off + (tile - rows * k) // 2)
    for col, row, rgb in painted:
        for y in range(y0 + row * k, y0 + (row + 1) * k):
            for x in range(x0 + col * k, x0 + (col + 1) * k):
                px[y * size + x] = [*rgb, 1.0]
    return [
        bytes(b for p in px[y * size : (y + 1) * size] for b in (round(p[0]), round(p[1]), round(p[2]), round(p[3] * 255)))
        for y in range(size)
    ]


def png(path, size, rows):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + row for row in rows)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)))
        f.write(chunk(b"IDAT", zlib.compress(raw, 9)))
        f.write(chunk(b"IEND", b""))


def main(argv):
    if not argv or argv[0].startswith("-"):
        sys.exit("usage: icon.py <out.icns> [--png <preview-1024.png>]")
    icns, preview = argv[0], argv[argv.index("--png") + 1] if "--png" in argv else None
    with open(os.path.join(HERE, "buffalo.svg")) as f:
        art = cells(f.read())
    made = {}
    with tempfile.TemporaryDirectory() as tmp:
        iconset = os.path.join(tmp, "AppIcon.iconset")
        os.mkdir(iconset)
        for name, size in SIZES:
            made.setdefault(size, render(size, art))
            png(os.path.join(iconset, name), size, made[size])
        subprocess.run(["iconutil", "-c", "icns", "-o", icns, iconset], check=True)
    if preview:
        png(preview, 1024, made[1024])


if __name__ == "__main__":
    main(sys.argv[1:])
