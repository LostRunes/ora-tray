"""Draws Ora's pixel-art icons from a 16x16 grid and writes every size Tauri needs.

    python scripts/make-icons.py

Each size is the grid scaled up with nearest-neighbour (no smoothing), centred on a
transparent canvas when the size is not a multiple of the grid. Writes:
  src-tauri/icons/*.png, icon.ico, icon.icns   app / installer / taskbar icons (dark tile)
  src-tauri/icons/tray.png                     tray icon (ring only, no tile)
"""
from pathlib import Path
from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"

RING = [
    "................",
    "......####......",
    "....#######@@...",
    "...###....#@@...",
    "..###......###..",
    "..##........##..",
    ".###........###.",
    ".##..........##.",
    ".##..........##.",
    ".###........###.",
    "..##........##..",
    "..###......###..",
    "...###....###...",
    "....########....",
    "......####......",
    "................",
]
# Stepped pink -> purple bands along the diagonal, like the old smooth gradient.
BANDS = [(0xF0, 0x7A, 0x9E), (0xD8, 0x72, 0xC0), (0xB2, 0x6C, 0xE0), (0x8E, 0x63, 0xF5)]
DOT = (0xF5, 0xF3, 0xFF)
TILE = (0x1C, 0x19, 0x26)


def grid(tile: bool) -> Image.Image:
    n = len(RING)
    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    px = img.load()
    for y, row in enumerate(RING):
        for x, c in enumerate(row):
            if tile and not ((x in (0, n - 1)) and (y in (0, n - 1))):  # corners cut = rounded
                px[x, y] = TILE + (255,)
            if c == "#":
                band = min(len(BANDS) - 1, (x + y) * len(BANDS) // (2 * n - 1))
                px[x, y] = BANDS[band] + (255,)
            elif c == "@":
                px[x, y] = DOT + (255,)
    return img


def sized(src: Image.Image, size: int) -> Image.Image:
    n = src.width
    k = max(1, size // n)
    big = src.resize((n * k, n * k), Image.NEAREST)
    if big.width == size:
        return big
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    off = (size - big.width) // 2
    canvas.paste(big, (off, off))
    return canvas


def main() -> None:
    app, tray = grid(tile=True), grid(tile=False)
    pngs = {
        "32x32.png": 32, "64x64.png": 64, "128x128.png": 128, "128x128@2x.png": 256, "icon.png": 512,
        "Square30x30Logo.png": 30, "Square44x44Logo.png": 44, "Square71x71Logo.png": 71,
        "Square89x89Logo.png": 89, "Square107x107Logo.png": 107, "Square142x142Logo.png": 142,
        "Square150x150Logo.png": 150, "Square284x284Logo.png": 284, "Square310x310Logo.png": 310,
        "StoreLogo.png": 50,
    }
    for name, size in pngs.items():
        sized(app, size).save(OUT / name)
    sized(tray, 32).save(OUT / "tray.png")
    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    sized(app, 256).save(OUT / "icon.ico", sizes=[(s, s) for s in ico_sizes],
                         append_images=[sized(app, s) for s in ico_sizes])
    sized(app, 1024).save(OUT / "icon.icns")
    print(f"wrote {len(pngs) + 3} files to {OUT}")


if __name__ == "__main__":
    main()
