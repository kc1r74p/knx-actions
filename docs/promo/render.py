"""
Compose all scenes (scenes/NN_name.py, in order) into knx-actions.gif and knx-actions.mp4.
Every scene gets EXTRA seconds (or its own EXTRA): it plays slower and holds its last frame, so there is time to read.

  python render.py                         # full render
  python render.py --preview 03 --times 0,1.5,3.9   # PNG stills of scene 03 into preview/ (for checking)
  python render.py --contact               # one contact sheet with 4 stills per scene -> preview/contact.png

Run inside the render container (see README.md in this folder).
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
EXTRA = 3.0        # seconds added to every scene (a scene can set its own EXTRA): half slows it down evenly, half holds the last frame
MAX_TOTAL = 60.0
sys.path.insert(0, str(HERE))
import style  # noqa: E402


def load_scenes():
    scenes = []
    for p in sorted((HERE / "scenes").glob("[0-9][0-9]_*.py")):
        spec = importlib.util.spec_from_file_location(p.stem, p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        scenes.append((p.stem, mod))
    return scenes


def to_out(img: Image.Image) -> Image.Image:
    assert img.size == (style.W, style.H), f"scene frame must be {style.W}x{style.H}, got {img.size}"
    return img.convert("RGB").resize((style.OUT_W, style.OUT_H), Image.LANCZOS)


def extra(mod) -> float:
    return getattr(mod, "EXTRA", EXTRA)


def duration(mod) -> float:
    return mod.DURATION + extra(mod)


def scene_time(mod, t: float) -> float:
    """Played time -> the scene's own time: slowed by EXTRA/2 spread over the scene, then a hold of EXTRA/2."""
    return min(t * mod.DURATION / (mod.DURATION + extra(mod) / 2), mod.DURATION - 1e-3)


def frames(scenes):
    for name, mod in scenes:
        n = round(duration(mod) * style.FPS)
        for i in range(n):
            yield name, to_out(mod.frame(scene_time(mod, i / style.FPS)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview", help="scene number prefix, e.g. 03")
    ap.add_argument("--times", default="0,1,2", help="comma-separated seconds for --preview")
    ap.add_argument("--contact", action="store_true")
    args = ap.parse_args()

    scenes = load_scenes()
    prev = HERE / "preview"
    total = sum(duration(m) for _, m in scenes)
    print(f"{len(scenes)} scenes, {total:.1f}s: " + ", ".join(f"{n} ({duration(m):.1f}s)" for n, m in scenes))

    if args.preview:
        prev.mkdir(exist_ok=True)
        for name, mod in scenes:
            if name.startswith(args.preview):
                for t in (float(x) for x in args.times.split(",")):
                    out = prev / f"{name}_{t:.2f}.png"
                    mod.frame(min(t, mod.DURATION - 1e-3)).save(out)
                    print("wrote", out)
        return

    if args.contact:
        prev.mkdir(exist_ok=True)
        tw, th = style.OUT_W // 2, style.OUT_H // 2
        sheet = Image.new("RGB", (tw * 4, th * len(scenes)), style.WHITE)
        for r, (name, mod) in enumerate(scenes):
            for c in range(4):
                t = mod.DURATION * (c + 0.5) / 4
                sheet.paste(to_out(mod.frame(t)).resize((tw, th)), (c * tw, r * th))
        sheet.save(prev / "contact.png")
        print("wrote", prev / "contact.png")
        return

    if total > MAX_TOTAL:
        sys.exit(f"total {total:.1f}s is over {MAX_TOTAL:.0f}s")

    imgs = [img for _, img in frames(scenes)]
    # GIF: one shared adaptive palette keeps colors stable between frames (no flicker); no dithering = flat comic look
    # build it from frames sampled across ALL scenes, otherwise colors missing from one frame get mapped wrong
    sample = imgs[:: max(1, len(imgs) // 36)]
    strip = Image.new("RGB", (style.OUT_W, style.OUT_H * len(sample)))
    for i, im in enumerate(sample):
        strip.paste(im, (0, i * style.OUT_H))
    pal = strip.quantize(colors=255, method=Image.Quantize.MEDIANCUT)  # max for GIF: soft LED glows need the shades
    gif = [im.quantize(palette=pal, dither=Image.Dither.NONE) for im in imgs]
    gif_path = HERE / "knx-actions.gif"
    gif[0].save(gif_path, save_all=True, append_images=gif[1:], duration=round(1000 / style.FPS / 10) * 10, loop=0, optimize=True)
    print(f"wrote {gif_path} ({gif_path.stat().st_size / 1e6:.1f} MB, {len(gif)} frames)")

    if shutil.which("ffmpeg"):
        mp4_path = HERE / "knx-actions.mp4"
        p = subprocess.Popen(
            ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{style.OUT_W}x{style.OUT_H}",
             "-r", str(style.FPS), "-i", "-", "-vf", "scale=1280:720:flags=lanczos", "-c:v", "libx264", "-pix_fmt", "yuv420p",
             "-crf", "20", "-movflags", "+faststart", str(mp4_path)],
            stdin=subprocess.PIPE,
        )
        for im in imgs:
            p.stdin.write(im.tobytes())
        p.stdin.close()
        p.wait()
        print(f"wrote {mp4_path} ({mp4_path.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
