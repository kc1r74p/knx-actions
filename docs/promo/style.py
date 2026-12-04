"""
Shared comic style for the knx-actions promo GIF. Every scene uses ONLY these helpers and colors,
so the scenes (written separately) look like one piece.

Coordinates: scenes draw on a 1280x720 canvas (W x H); render.py downsamples to 640x360 for smooth edges.
Scene contract (scenes/<nn>_<name>.py):
    DURATION: float            # seconds
    def frame(t: float) -> Image.Image   # t in [0, DURATION), returns RGB W x H
"""

from __future__ import annotations

import math
import os
from functools import lru_cache

from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 1280, 720          # work resolution (2x of output)
OUT_W, OUT_H = 640, 360   # GIF resolution
FPS = 12
OUTLINE = 6               # standard ink line width at work resolution

# --- palette: flat, basic comic colors -------------------------------------------------------
INK = (26, 26, 26)
PAPER = (255, 248, 231)
WHITE = (255, 255, 255)
RED = (230, 57, 70)
YELLOW = (255, 209, 102)
BLUE = (17, 138, 178)
GREEN = (6, 214, 160)
ORANGE = (244, 162, 97)
PURPLE = (106, 76, 147)
NIGHT = (29, 53, 87)
SKY_DAY = (142, 202, 230)
SKIN = (241, 194, 125)
GREY = (160, 160, 160)
WALL = (250, 232, 200)      # indoor wall
FLOOR = (196, 140, 92)      # wooden floor

# --- fonts --------------------------------------------------------------------------------------
FONT_DIR = os.environ.get("FONT_DIR", "/fonts")


@lru_cache(maxsize=None)
def font(size: int, kind: str = "comic") -> ImageFont.FreeTypeFont:
    """kind: 'comic' (Comic Sans Bold, captions/bubbles), 'sfx' (Impact, onomatopoeia/titles), 'mono' (Consolas Bold, code)."""
    files = {"comic": "comicbd.ttf", "sfx": "impact.ttf", "mono": "consolab.ttf"}
    size = max(1, int(size))  # pop-in scales can round to 0 on the first frame
    try:
        return ImageFont.truetype(os.path.join(FONT_DIR, files[kind]), size)
    except OSError:
        return ImageFont.load_default(size=size)


# --- timing helpers ----------------------------------------------------------------------------
def clamp(x: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def lerp(a: float, b: float, x: float) -> float:
    return a + (b - a) * x


def lerp_color(c1, c2, x: float):
    return tuple(int(round(lerp(a, b, clamp(x)))) for a, b in zip(c1, c2))


def ease(x: float) -> float:
    """ease-in-out, x clamped to 0..1"""
    x = clamp(x)
    return x * x * (3 - 2 * x)


def progress(t: float, start: float, end: float) -> float:
    """0 before start, 1 after end, eased in between."""
    return ease((t - start) / max(1e-6, end - start))


def pop(t: float, start: float, dur: float = 0.35) -> float:
    """Scale factor for a comic 'pop in': 0 -> overshoot 1.15 -> 1. 0 before start."""
    if t < start:
        return 0.0
    x = clamp((t - start) / dur)
    return 1.0 + 0.15 * math.sin(x * math.pi) if x >= 0.6 else ease(x / 0.6) * 1.15


def wobble(t: float, amp: float = 4.0, speed: float = 9.0) -> float:
    return amp * math.sin(t * speed)


# --- canvas -------------------------------------------------------------------------------------
def canvas(bg=PAPER) -> Image.Image:
    return Image.new("RGB", (W, H), bg)


def halftone(img: Image.Image, color, box=None, spacing: int = 22, radius: int = 4, opacity: float = 0.35):
    """Comic halftone dots over box (x0,y0,x1,y1), default full image."""
    x0, y0, x1, y1 = box or (0, 0, W, H)
    over = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    a = int(255 * opacity)
    for j, y in enumerate(range(y0, y1, spacing)):
        off = spacing // 2 if j % 2 else 0
        for x in range(x0 + off, x1, spacing):
            d.ellipse((x - radius, y - radius, x + radius, y + radius), fill=(*color, a))
    img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))


def panel_border(img: Image.Image, width: int = 14):
    """Thick ink frame around the whole panel (call last)."""
    ImageDraw.Draw(img).rectangle((0, 0, W - 1, H - 1), outline=INK, width=width)  # PIL draws the outline inward


def speed_lines(img: Image.Image, center, color=INK, n: int = 28, r0: int = 260, r1: int = 900, width: int = 5):
    """Radial action lines, for emphasis."""
    d = ImageDraw.Draw(img)
    cx, cy = center
    for i in range(n):
        a = i * 2 * math.pi / n
        d.line((cx + r0 * math.cos(a), cy + r0 * math.sin(a), cx + r1 * math.cos(a), cy + r1 * math.sin(a)), fill=color, width=width)


# --- text elements --------------------------------------------------------------------------------
def _text_size(text: str, f) -> tuple[int, int]:
    l, t, r, b = ImageDraw.Draw(Image.new("RGB", (1, 1))).multiline_textbbox((0, 0), text, font=f, spacing=6)
    return r - l, b - t


def caption(img: Image.Image, text: str, xy, bg=YELLOW, size: int = 34, pad: int = 16):
    """Rectangular comic caption box (narration), top-left at xy."""
    d = ImageDraw.Draw(img)
    f = font(size)
    w, h = _text_size(text, f)
    x, y = xy
    d.rectangle((x + 7, y + 7, x + w + 2 * pad + 7, y + h + 2 * pad + 7), fill=INK)  # drop shadow
    d.rectangle((x, y, x + w + 2 * pad, y + h + 2 * pad), fill=bg, outline=INK, width=OUTLINE)
    d.multiline_text((x + pad, y + pad - 4), text, font=f, fill=INK, spacing=6)


def bubble(img: Image.Image, text: str, center, tail_to, size: int = 34, bg=WHITE, scale: float = 1.0):
    """Speech bubble (ellipse) centered at center with a tail pointing to tail_to. scale for pop-in (0 = hidden)."""
    if scale <= 0.01:
        return
    f = font(int(size * scale))
    w, h = _text_size(text, f)
    cx, cy = center
    rx, ry = w / 2 + 34 * scale, h / 2 + 26 * scale
    d = ImageDraw.Draw(img)
    tx, ty = tail_to
    ang = math.atan2(ty - cy, tx - cx)
    base = [(cx + rx * 0.6 * math.cos(ang + s), cy + ry * 0.6 * math.sin(ang + s)) for s in (-0.25, 0.25)]
    d.polygon([base[0], (tx, ty), base[1]], fill=bg, outline=INK, width=OUTLINE)
    d.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=bg, outline=INK, width=OUTLINE)
    d.polygon([(base[0][0], base[0][1]), (cx, cy), (base[1][0], base[1][1])], fill=bg)  # hide tail seam
    d.multiline_text((cx - w / 2, cy - h / 2 - 6 * scale), text, font=f, fill=INK, spacing=6, align="center")


def burst(img: Image.Image, text: str, center, radius: int = 120, color=YELLOW, text_color=RED, scale: float = 1.0, spikes: int = 14, rot: float = 0.0):
    """Jagged starburst with onomatopoeia ('CLICK!', 'POP!'). scale from pop()."""
    if scale <= 0.01:
        return
    d = ImageDraw.Draw(img)
    cx, cy = center
    r = radius * scale
    pts = []
    for i in range(spikes * 2):
        a = rot + i * math.pi / spikes
        rr = r if i % 2 == 0 else r * 0.68
        pts.append((cx + rr * math.cos(a), cy + rr * math.sin(a)))
    d.polygon(pts, fill=color, outline=INK, width=OUTLINE)
    f = font(int(radius * 0.42 * scale), "sfx")
    w, h = _text_size(text, f)
    for dx, dy in ((-3, -3), (3, -3), (-3, 3), (3, 3), (0, 4)):  # ink outline around letters
        d.text((cx - w / 2 + dx, cy - h / 2 - r * 0.08 + dy), text, font=f, fill=INK)
    d.text((cx - w / 2, cy - h / 2 - r * 0.08), text, font=f, fill=text_color)


def clock_badge(img: Image.Image, label: str, xy=(40, 36), bg=WHITE):
    """Round-cornered time badge, e.g. '18:47'. Top-left at xy."""
    d = ImageDraw.Draw(img)
    f = font(44, "sfx")
    w, h = _text_size(label, f)
    x, y = xy
    d.rounded_rectangle((x + 6, y + 6, x + w + 46, y + h + 36), radius=18, fill=INK)
    d.rounded_rectangle((x, y, x + w + 40, y + h + 30), radius=18, fill=bg, outline=INK, width=OUTLINE)
    d.text((x + 20, y + 8), label, font=f, fill=INK)


def rule_card(img: Image.Image, lines: list[str], xy, title: str = "RULE FIRED", scale: float = 1.0, accent=GREEN):
    """Little 'code card' showing the rule that fired. Top-left xy. scale 0..1 for pop/slide-in."""
    if scale <= 0.01:
        return
    d = ImageDraw.Draw(img)
    fm, ft = font(int(24 * scale), "mono"), font(int(24 * scale), "sfx")
    body = "\n".join(lines)
    w, h = _text_size(body, fm)
    tw, th = _text_size(title, ft)
    pad = int(16 * scale)
    x, y = xy
    W2, H2 = max(w, tw) + 2 * pad, h + th + 3 * pad
    d.rectangle((x + 7, y + 7, x + W2 + 7, y + H2 + 7), fill=INK)
    d.rectangle((x, y, x + W2, y + H2), fill=(36, 40, 48), outline=INK, width=OUTLINE)
    d.rectangle((x, y, x + W2, y + th + pad * 1.4), fill=accent, outline=INK, width=OUTLINE)
    d.text((x + pad, y + pad * 0.5), title, font=ft, fill=INK)
    d.multiline_text((x + pad, y + th + pad * 2), body, font=fm, fill=(230, 230, 230), spacing=6)


def phone_toast(img: Image.Image, text: str, xy, scale: float = 1.0):
    """Smartphone with a push notification (ntfy-style). Top-left xy, about 260x420 at scale 1."""
    if scale <= 0.01:
        return
    d = ImageDraw.Draw(img)
    x, y = xy
    pw, ph = 260 * scale, 420 * scale
    d.rounded_rectangle((x + 8, y + 8, x + pw + 8, y + ph + 8), radius=36 * scale, fill=INK)
    d.rounded_rectangle((x, y, x + pw, y + ph), radius=36 * scale, fill=INK)
    d.rounded_rectangle((x + 14 * scale, y + 40 * scale, x + pw - 14 * scale, y + ph - 40 * scale), radius=14 * scale, fill=SKY_DAY)
    nx, ny = x + 22 * scale, y + 70 * scale
    d.rounded_rectangle((nx, ny, x + pw - 22 * scale, ny + 150 * scale), radius=14 * scale, fill=WHITE, outline=INK, width=4)
    d.text((nx + 12 * scale, ny + 10 * scale), "knx-actions", font=font(int(20 * scale), "sfx"), fill=RED)
    d.multiline_text((nx + 12 * scale, ny + 42 * scale), text, font=font(int(20 * scale)), fill=INK, spacing=4)


# --- props ----------------------------------------------------------------------------------------
def person(img: Image.Image, x: float, y: float, scale: float = 1.0, shirt=BLUE, pants=NIGHT, facing: int = 1,
           arm: float = 0.0, walk: float = 0.0, lying: bool = False, eyes_closed: bool = False, mouth: str = "smile"):
    """
    Simple comic character. (x, y) = feet center on the ground (when lying: center of the body).
    facing: 1 right, -1 left. arm: 0 = hanging, 1 = reaching forward/up (pressing a button).
    walk: phase in radians for leg swing (0 = standing). lying: horizontal (in bed).
    """
    d = ImageDraw.Draw(img)
    s = scale
    if lying:
        # head on pillow at left, body under blanket handled by the scene (draw the bed/blanket after)
        hx, hy = x - 120 * s, y - 10 * s
        d.ellipse((hx - 42 * s, hy - 42 * s, hx + 42 * s, hy + 42 * s), fill=SKIN, outline=INK, width=OUTLINE)
        d.chord((hx - 44 * s, hy - 46 * s, hx + 44 * s, hy + 20 * s), 180, 360, fill=INK)  # hair
        _face(d, hx, hy + 6 * s, s, 1, True, "o")
        return
    leg = 22 * math.sin(walk) * s
    hip_y = y - 110 * s
    # legs
    for sign in (-1, 1):
        d.line((x + sign * 12 * s, hip_y, x + sign * 12 * s + sign * leg * 0 + leg * sign, y), fill=pants, width=int(26 * s))
        d.ellipse((x + sign * 12 * s + leg * sign - 18 * s, y - 10 * s, x + sign * 12 * s + leg * sign + 22 * s, y + 10 * s), fill=INK)
    # body
    d.rounded_rectangle((x - 42 * s, y - 250 * s, x + 42 * s, hip_y + 10 * s), radius=26 * s, fill=shirt, outline=INK, width=OUTLINE)
    # arms: back arm hangs, front arm lerps from hanging to reaching forward/up
    sx, sy = x + facing * 30 * s, y - 225 * s
    ang = lerp(math.pi / 2 - facing * 0.15, -0.35 if facing == 1 else math.pi + 0.35, arm)
    ex, ey = sx + 105 * s * math.cos(ang), sy + 105 * s * math.sin(ang)
    d.line((x - facing * 34 * s, sy, x - facing * 38 * s, sy + 100 * s), fill=shirt, width=int(24 * s))
    d.line((sx, sy, ex, ey), fill=shirt, width=int(24 * s))
    d.ellipse((ex - 15 * s, ey - 15 * s, ex + 15 * s, ey + 15 * s), fill=SKIN, outline=INK, width=4)
    # head
    hx, hy = x, y - 300 * s
    d.ellipse((hx - 50 * s, hy - 50 * s, hx + 50 * s, hy + 50 * s), fill=SKIN, outline=INK, width=OUTLINE)
    d.chord((hx - 52 * s, hy - 56 * s, hx + 52 * s, hy + 18 * s), 180, 360, fill=INK)  # hair
    _face(d, hx + facing * 10 * s, hy + 6 * s, s, facing, eyes_closed, mouth)


def sleeper(img: Image.Image, head, x1: float, top: float, bottom: float, breathe: float = 0.0, s: float = 1.0,
            shirt=PURPLE, blanket=BLUE):
    """
    Person asleep on their back: head on the pillow at `head` (center), pyjama shoulder, a blanket that shows
    the body (chest, knees, feet) from the shoulder to x1, one arm resting on top. top/bottom: mattress top and
    where the blanket ends. breathe 0..1 lifts the chest.
    """
    d = ImageDraw.Draw(img)
    hx, hy = head
    xs = hx + 58 * s  # blanket hem (chest)
    L = x1 - xs

    def bump(u, c, w):
        return math.exp(-((u - c) / w) ** 2)

    def blanket_y(x):
        u = clamp((x - xs) / L)
        h = 26 + (30 + 8 * breathe) * bump(u, 0.14, 0.22) + 10 * bump(u, 0.45, 0.2) + 16 * bump(u, 0.7, 0.13) + 22 * bump(u, 0.93, 0.1)
        return top - h * s

    # pyjama torso/shoulder peeking out between head and blanket
    # (lies ON the sheet: flat bottom at the mattress top, nothing hangs over the sheet's edge)
    d.rounded_rectangle((hx + 18 * s, top - 58 * s - 6 * breathe * s, xs + 40 * s, top), radius=28 * s,
                        fill=shirt, outline=INK, width=OUTLINE, corners=(True, True, False, False))
    # head in profile on the pillow, face turned up to the ceiling (forehead left, chin right)
    r = 40 * s
    nx, ny = hx + 2 * s, hy - r + 2 * s  # nose on top
    d.ellipse((nx - 10 * s, ny - 12 * s, nx + 10 * s, ny + 8 * s), fill=SKIN, outline=INK, width=4)
    d.ellipse((hx - r, hy - r, hx + r, hy + r), fill=SKIN, outline=INK, width=OUTLINE)
    d.ellipse((nx - 7 * s, ny - 9 * s, nx + 7 * s, ny + 8 * s), fill=SKIN)  # merge nose into the head
    d.chord((hx - r - 2 * s, hy - r - 2 * s, hx + r + 2 * s, hy + r + 2 * s), 85, 228, fill=INK)  # hair: back of the head, on the pillow
    # features all along the upper edge: eye left of the nose, mouth right of it (toward the chin)
    d.arc((hx - 22 * s, hy - 34 * s, hx - 6 * s, hy - 20 * s), 0, 180, fill=INK, width=5)  # closed eye
    d.ellipse((hx + 17 * s, hy - 32 * s, hx + 26 * s, hy - 22 * s), fill=INK)  # small open mouth
    d.ellipse((hx + 2 * s, hy - 16 * s, hx + 18 * s, hy - 8 * s), fill=lerp_color(SKIN, RED, 0.35))  # blush
    # blanket with the body's silhouette
    pts = [(xs + i * L / 40, blanket_y(xs + i * L / 40)) for i in range(41)]
    poly = [(xs, bottom)] + pts + [(x1, bottom)]
    d.polygon(poly, fill=blanket)
    d.line(poly + [poly[0]], fill=INK, width=OUTLINE, joint="curve")
    hem = lerp_color(blanket, WHITE, 0.45)  # turned-down top edge
    d.rounded_rectangle((xs - 6 * s, blanket_y(xs) - 4 * s, xs + 30 * s, bottom), radius=12 * s, fill=hem, outline=INK, width=4)
    # arm resting on the blanket: shoulder -> elbow -> hand
    p0 = (xs + 8 * s, top - 40 * s)
    p1 = (xs + 52 * s, blanket_y(xs + 52 * s) + 26 * s)
    p2 = (xs + 98 * s, blanket_y(xs + 98 * s) + 12 * s)
    for w, col in ((26 * s, INK), (16 * s, shirt)):
        d.line((*p0, *p1, *p2), fill=col, width=int(w), joint="curve")
    d.ellipse((p2[0] - 14 * s, p2[1] - 12 * s, p2[0] + 14 * s, p2[1] + 12 * s), fill=SKIN, outline=INK, width=4)


def _face(d, x, y, s, facing, closed, mouth):
    for ex in (-16, 16):
        if closed:
            d.arc((x + ex * s - 9 * s, y - 8 * s, x + ex * s + 9 * s, y + 6 * s), 0, 180, fill=INK, width=4)
        else:
            d.ellipse((x + ex * s - 6 * s, y - 8 * s, x + ex * s + 6 * s, y + 4 * s), fill=INK)
    if mouth == "smile":
        d.arc((x - 18 * s, y + 4 * s, x + 18 * s, y + 28 * s), 20, 160, fill=INK, width=4)
    elif mouth == "o":
        d.ellipse((x - 7 * s, y + 14 * s, x + 7 * s, y + 28 * s), outline=INK, width=4)
    elif mouth == "flat":
        d.line((x - 14 * s, y + 20 * s, x + 14 * s, y + 20 * s), fill=INK, width=4)


def wall_switch(img: Image.Image, x: float, y: float, on: bool, scale: float = 1.0, glow: bool = False):
    """KNX push button on the wall, centered at (x, y)."""
    d = ImageDraw.Draw(img)
    s = scale
    if glow:
        d.ellipse((x - 70 * s, y - 70 * s, x + 70 * s, y + 70 * s), fill=YELLOW)
    d.rounded_rectangle((x - 40 * s, y - 50 * s, x + 40 * s, y + 50 * s), radius=10 * s, fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((x - 24 * s, y - 32 * s, x + 24 * s, y + 32 * s), radius=6 * s, fill=GREEN if on else GREY, outline=INK, width=4)


def lamp(img: Image.Image, x: float, y: float, on: float, scale: float = 1.0):
    """Ceiling lamp hanging from y (ceiling) at x. on: 0..1 brightness (draws a light cone)."""
    d = ImageDraw.Draw(img)
    s = scale
    if on > 0.01:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        ImageDraw.Draw(over).polygon([(x - 50 * s, y + 140 * s), (x + 50 * s, y + 140 * s), (x + 260 * s, H), (x - 260 * s, H)], fill=(*YELLOW, int(110 * on)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
        d = ImageDraw.Draw(img)
    d.line((x, y, x, y + 80 * s), fill=INK, width=5)
    d.chord((x - 70 * s, y + 70 * s, x + 70 * s, y + 200 * s), 180, 360, fill=RED, outline=INK, width=OUTLINE)
    bulb = lerp_color(GREY, YELLOW, on)
    d.ellipse((x - 22 * s, y + 118 * s, x + 22 * s, y + 160 * s), fill=bulb, outline=INK, width=4)


def window(img: Image.Image, box, sky, blinds: float = 0.0, sun=None, moon=None, stars: bool = False):
    """Window in a wall: box=(x0,y0,x1,y1), sky color, blinds 0 (open) .. 1 (closed).
    sun/moon: optional (x, y) inside the window (clipped to the window)."""
    x0, y0, x1, y1 = box
    pane = Image.new("RGB", (x1 - x0, y1 - y0), sky)
    pd = ImageDraw.Draw(pane)
    if stars:
        pw, ph = x1 - x0, max(1, int((y1 - y0) * 0.6))
        for i in range(12):
            # golden-ratio sequence: spread evenly, no lines/clumps
            sx, sy = int(((i * 0.618034 + 0.13) % 1) * (pw - 24)), int(((i * 0.381966 * 3 + 0.21) % 1) * ph)
            pd.text((sx, sy), "*", font=font(26), fill=YELLOW)
    if sun:
        sx, sy = sun[0] - x0, sun[1] - y0
        pd.ellipse((sx - 46, sy - 46, sx + 46, sy + 46), fill=YELLOW, outline=INK, width=OUTLINE)
    if moon:
        mx, my = moon[0] - x0, moon[1] - y0
        pd.ellipse((mx - 36, my - 36, mx + 36, my + 36), fill=PAPER, outline=INK, width=OUTLINE)
        pd.ellipse((mx - 16, my - 44, mx + 52, my + 24), fill=sky)
    img.paste(pane, (x0, y0))
    d = ImageDraw.Draw(img)
    if blinds > 0.01:
        by = y0 + (y1 - y0) * clamp(blinds)
        for yy in range(y0, int(by), 22):
            d.rectangle((x0, yy, x1, min(yy + 18, by)), fill=ORANGE, outline=INK, width=2)
    d.rectangle(box, outline=INK, width=OUTLINE + 4)
    d.line(((x0 + x1) / 2, y0, (x0 + x1) / 2, y1), fill=INK, width=OUTLINE)
    d.line((x0, (y0 + y1) / 2, x1, (y0 + y1) / 2), fill=INK, width=OUTLINE)


def zzz(img: Image.Image, x: float, y: float, t: float):
    """Floating 'Z z z' above a sleeper."""
    d = ImageDraw.Draw(img)
    for i in range(3):
        ph = (t * 0.8 + i / 3) % 1.0
        d.text((x + i * 34 + ph * 40, y - ph * 120), "Z", font=font(int(70 - i * 16), "sfx"), fill=lerp_color(INK, NIGHT, ph))


# --- KNX focus elements (v2): make the telegram flow the star of every scene -------------------
KNX_GREEN = (0, 150, 70)   # KNX bus cable is green


def _poly_point(points, p: float):
    """Point at fraction p (0..1) along a polyline."""
    segs = [(a, b, math.dist(a, b)) for a, b in zip(points, points[1:])]
    total = sum(s[2] for s in segs) or 1
    d = clamp(p) * total
    for a, b, L in segs:
        if d <= L or (a, b, L) == segs[-1]:
            x = 0 if L == 0 else min(1, d / L)
            return (lerp(a[0], b[0], x), lerp(a[1], b[1], x))
        d -= L
    return points[-1]


def bus_line(img: Image.Image, points, active: float = 0.0, width: int = 10):
    """KNX bus cable as a green polyline between devices (e.g. switch -> lamp). active 0..1 brightens it."""
    d = ImageDraw.Draw(img)
    col = lerp_color(KNX_GREEN, GREEN, active)
    d.line(points, fill=INK, width=width + 8, joint="curve")
    d.line(points, fill=col, width=width, joint="curve")
    for x, y in (points[0], points[-1]):
        d.ellipse((x - 12, y - 12, x + 12, y + 12), fill=col, outline=INK, width=4)


def telegram(img: Image.Image, points, p: float, label: str, trail: bool = True):
    """A KNX telegram travelling along the bus polyline. p: 0..1 position (hidden outside 0..1).
    label like '1/1/1 = ON'. Draw AFTER bus_line."""
    if p <= 0 or p >= 1.0001:
        return
    d = ImageDraw.Draw(img)
    if trail:
        for k in range(1, 5):
            tx, ty = _poly_point(points, p - k * 0.035)
            r = 12 - k * 2
            d.ellipse((tx - r, ty - r, tx + r, ty + r), fill=YELLOW, outline=INK, width=2)
    x, y = _poly_point(points, p)
    f = font(30, "mono")
    w, h = _text_size(label, f)
    bw, bh = w + 40, h + 30
    d.rounded_rectangle((x - bw / 2 + 6, y - bh / 2 + 6, x + bw / 2 + 6, y + bh / 2 + 6), radius=bh / 2, fill=INK)
    d.rounded_rectangle((x - bw / 2, y - bh / 2, x + bw / 2, y + bh / 2), radius=bh / 2, fill=YELLOW, outline=INK, width=OUTLINE)
    d.text((x - w / 2, y - h / 2 - 6), label, font=f, fill=INK)


def flow_strip(img: Image.Image, when: str, knx: str, then: str, step: float, mid_tag: str = "KNX"):
    """The recurring narration bar at the bottom: WHEN -> KNX -> THEN.
    step: 0 = nothing lit, 1 = WHEN lit, 2 = KNX lit, 3 = THEN lit (fractions fade in). Occupies y 600..700."""
    d = ImageDraw.Draw(img)
    y0, y1 = 606, 694
    d.rectangle((14, y0 - 8, W - 14, H - 14), fill=INK)
    chips = [("WHEN", when, BLUE), (mid_tag, knx, YELLOW), ("THEN", then, GREEN)]
    cw = (W - 28 - 2 * 60) / 3
    for i, (tag, text, col) in enumerate(chips):
        lit = clamp(step - i)
        x0 = 14 + 10 + i * (cw + 60)
        bg = lerp_color((70, 70, 70), col, lit)
        fg = lerp_color((150, 150, 150), INK if col != BLUE else WHITE, lit)
        s = 1 + 0.06 * math.sin(clamp(lit) * math.pi)  # small pop as it lights
        cy, hh = (y0 + y1) / 2, (y1 - y0) / 2 * s
        d.rounded_rectangle((x0, cy - hh, x0 + cw - 20, cy + hh), radius=18, fill=bg, outline=WHITE if lit > 0.5 else (90, 90, 90), width=4)
        d.text((x0 + 16, cy - hh + 6), tag, font=font(24, "sfx"), fill=fg)
        d.text((x0 + 16, cy - hh + 34), text, font=font(30), fill=fg)
        if i < 2:
            ax = x0 + cw - 4
            arrow = lerp_color((90, 90, 90), WHITE, clamp(step - i - 0.5))
            d.polygon([(ax, cy - 18), (ax + 30, cy), (ax, cy + 18)], fill=arrow)


def dim(img: Image.Image, keep, amount: float = 0.55):
    """Darken everything except the box `keep` (x0,y0,x1,y1) to pull the eye to it. amount 0..1."""
    if amount <= 0.01:
        return
    over = Image.new("RGBA", img.size, (*INK, int(255 * amount)))
    hole = ImageDraw.Draw(over)
    hole.rounded_rectangle(keep, radius=30, fill=(0, 0, 0, 0))
    img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))


# --- v3: automation & WLED -----------------------------------------------------------------------
def hub_box(img: Image.Image, box, look: float = 0.0, blink: bool = False):
    """The knx-actions server as a little green box with eyes. box=(x0,y0,x1,y1); look -1..1 moves the pupils."""
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = box
    cx = (x0 + x1) / 2
    d.rectangle((x0 + 7, y0 + 7, x1 + 7, y1 + 7), fill=INK)
    d.rectangle(box, fill=GREEN, outline=INK, width=OUTLINE)
    for ex in (-26, 26):
        if blink:
            d.line((cx + ex - 15, y0 + 32, cx + ex + 15, y0 + 32), fill=INK, width=5)
        else:
            d.ellipse((cx + ex - 17, y0 + 12, cx + ex + 17, y0 + 50), fill=WHITE, outline=INK, width=4)
            d.ellipse((cx + ex - 7 + 8 * look, y0 + 23, cx + ex + 7 + 8 * look, y0 + 39), fill=INK)
    f = font(26, "sfx")
    w, _ = _text_size("knx-actions", f)
    d.text((cx - w / 2, y1 - 46), "knx-actions", font=f, fill=INK)


def tagged_msg(img: Image.Image, points, p: float, label: str, fill, text_color, tag: str, tag_color, arcs: bool = True):
    """A message pill with a small tag on top (e.g. MQTT, WLED) travelling along a polyline, p 0..1."""
    if p <= 0 or p >= 1.0001:
        return
    d = ImageDraw.Draw(img)
    x, y = _poly_point(points, p)
    f, ft = font(28, "mono"), font(22, "sfx")
    w, h = _text_size(label, f)
    bw, bh = w + 40, h + 30
    if arcs:  # wifi arcs: this one goes over the network, not the KNX bus
        for k in range(3):
            r = 26 + k * 18
            ax = x + bw / 2 - 10
            d.arc((ax - r, y - r, ax + r, y + r), -40, 40, fill=fill, width=6)
    d.rounded_rectangle((x - bw / 2 + 6, y - bh / 2 + 6, x + bw / 2 + 6, y + bh / 2 + 6), radius=bh / 2, fill=INK)
    d.rounded_rectangle((x - bw / 2, y - bh / 2, x + bw / 2, y + bh / 2), radius=bh / 2, fill=fill, outline=INK, width=OUTLINE)
    d.text((x - w / 2, y - h / 2 - 6), label, font=f, fill=text_color)
    tw, th = _text_size(tag, ft)
    tx, ty = x - tw / 2 - 10, y - bh / 2 - th - 16
    d.rounded_rectangle((tx, ty, tx + tw + 20, ty + th + 16), radius=8, fill=WHITE, outline=INK, width=3)
    d.text((tx + 10, ty + 1), tag, font=ft, fill=tag_color)


def wled_msg(img: Image.Image, points, p: float, label: str):
    """WLED JSON API call (HTTP): purple pill, 'WLED' tag. Visually distinct from KNX (yellow) and MQTT (blue)."""
    tagged_msg(img, points, p, label, PURPLE, WHITE, "WLED", PURPLE)


def mqtt_msg(img: Image.Image, points, p: float, label: str):
    """MQTT message: blue pill, 'MQTT' tag."""
    tagged_msg(img, points, p, label, BLUE, WHITE, "MQTT", BLUE)


def net_line(img: Image.Image, points, color, width: int = 6, dash: int = 22, gap: int = 16):
    """Dashed line for network (non-KNX) links, e.g. to WLED or MQTT devices."""
    d = ImageDraw.Draw(img)
    for a, b in zip(points, points[1:]):
        L = math.dist(a, b)
        n = max(1, int(L // (dash + gap)))
        for i in range(n + 1):
            s0, s1 = i * (dash + gap) / L, min(1, (i * (dash + gap) + dash) / L)
            if s0 >= 1:
                break
            d.line((lerp(a[0], b[0], s0), lerp(a[1], b[1], s0), lerp(a[0], b[0], s1), lerp(a[1], b[1], s1)), fill=color, width=width)


def led_strip(img: Image.Image, x0: float, x1: float, y: float, color, level: float, t: float = 0.0,
              effect: str | None = None, n: int = 18, glow: bool = True):
    """WLED LED strip (e.g. under a shelf / behind the TV). level 0..1 brightness; color RGB.
    effect: None (solid), 'chase' (running light), 'rainbow'. Draws a soft glow above the strip when lit."""
    d = ImageDraw.Draw(img)
    rainbow = [RED, ORANGE, YELLOW, GREEN, BLUE, PURPLE]
    if glow and level > 0.02:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        od = ImageDraw.Draw(over)
        # soft light: a bright core band, blurred into a halo (no hard edges)
        od.rounded_rectangle((x0 - 70, y - 110, x1 + 70, y + 70), radius=90, fill=(*color, int(255 * 0.75 * level)))
        od.rounded_rectangle((x0 - 10, y - 34, x1 + 10, y + 30), radius=30, fill=(*lerp_color(color, WHITE, 0.5), int(255 * level)))
        over = over.filter(ImageFilter.GaussianBlur(34))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
        d = ImageDraw.Draw(img)
    d.rounded_rectangle((x0 - 8, y - 14, x1 + 8, y + 14), radius=10, fill=(40, 40, 40), outline=INK, width=4)
    for i in range(n):
        x = lerp(x0 + 10, x1 - 10, i / (n - 1))
        c = color
        if effect == "rainbow":
            c = rainbow[(i + int(t * 10)) % len(rainbow)]
        lvl = level
        if effect == "chase":
            lvl = level * (0.35 + 0.65 * (1 if (i - int(t * 14)) % 6 < 2 else 0))
        col = lerp_color((70, 70, 70), c, lvl)
        d.ellipse((x - 10, y - 10, x + 10, y + 10), fill=col, outline=INK, width=2)
        if lvl > 0.4:  # hot white core = "this LED is on"
            core = lerp_color(c, WHITE, 0.75)
            d.ellipse((x - 4, y - 4, x + 4, y + 4), fill=core)


def presence_sensor(img: Image.Image, x: float, y: float, active: float = 0.0, t: float = 0.0):
    """Ceiling presence/motion detector at (x, y = ceiling). active 0..1 shows detection waves + red LED."""
    d = ImageDraw.Draw(img)
    if active > 0.01:
        for k in range(3):
            ph = (t * 1.6 + k / 3) % 1.0
            r = 50 + ph * 170
            col = lerp_color(YELLOW, WALL, ph)
            d.arc((x - r, y - r + 40, x + r, y + r + 40), 35, 145, fill=col, width=max(2, int(8 * active * (1 - ph))))
    d.rectangle((x - 16, y, x + 16, y + 14), fill=WHITE, outline=INK, width=4)
    d.chord((x - 52, y - 6, x + 52, y + 70), 0, 180, fill=WHITE, outline=INK, width=OUTLINE)
    d.ellipse((x - 9, y + 30, x + 9, y + 48), fill=lerp_color(GREY, RED, active), outline=INK, width=3)
