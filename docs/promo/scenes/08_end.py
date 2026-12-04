"""08 - End card: logo, tagline, open-source line; person waves, the switch buddy flexes; confetti; red iris into the loop."""

from style import *

DURATION = 3.0

RAY = lerp_color(PURPLE, BLUE, 0.35)
CONFETTI = [RED, YELLOW, GREEN, ORANGE, WHITE, SKY_DAY]


def sfx_text(img, parts, center, size, scale=1.0, rot=0.0, sw=9, shadow=12):
    """Impact text with ink stroke + drop shadow. parts = [(text, color), ...] drawn side by side."""
    if scale <= 0.01:
        return
    f = font(max(8, int(size * scale)), "sfx")
    sw = max(2, int(sw * scale))
    sh = int(shadow * scale)
    full = "".join(p for p, _ in parts)
    l, tp, r, b = f.getbbox(full, stroke_width=sw)
    layer = Image.new("RGBA", (r - l + sh + 30, b - tp + sh + 30), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ox, oy = 15 - l, 15 - tp
    ld.text((ox + sh, oy + sh), full, font=f, fill=INK, stroke_width=sw, stroke_fill=INK)
    x = ox
    for p, col in parts:
        ld.text((x, oy), p, font=f, fill=col, stroke_width=sw, stroke_fill=INK)
        x += f.getlength(p)
    if rot:
        layer = layer.rotate(rot, expand=True, resample=Image.BICUBIC)
    img.paste(layer, (int(center[0] - layer.width / 2), int(center[1] - layer.height / 2)), layer)


def thick(d, p0, p1, w, col):
    d.line((*p0, *p1), fill=INK, width=int(w + 12))
    d.line((*p0, *p1), fill=col, width=int(w))
    for p in (p0, p1):
        r = w / 2
        d.ellipse((p[0] - r, p[1] - r, p[0] + r, p[1] + r), fill=col)


def switch_buddy(img, cx, cy, s, flex, wink=False):
    """Cartoon KNX push button (same character as the title card), flexing (flex 0..1)."""
    d = ImageDraw.Draw(img)
    for sx in (-1, 1):
        d.line((cx + sx * 34 * s, cy + 100 * s, cx + sx * 46 * s, cy + 178 * s), fill=INK, width=int(14 * s))
        d.ellipse((cx + sx * 46 * s - 26 * s, cy + 166 * s, cx + sx * 46 * s + 26 * s, cy + 190 * s), fill=INK)
    for sx in (-1, 1):
        sh = (cx + sx * 70 * s, cy - 5 * s)
        el = (cx + sx * 165 * s, cy + 10 * s - flex * 10 * s)
        hand = (cx + sx * (150 - flex * 15) * s, cy - (60 + flex * 50) * s)
        thick(d, sh, el, 26 * s, WHITE)
        bx, by = (sh[0] + el[0]) / 2, (sh[1] + el[1]) / 2 - (14 + flex * 16) * s
        br = (22 + flex * 14) * s
        d.ellipse((bx - br - 6, by - br - 6, bx + br + 6, by + br * 0.8 + 6), fill=INK)
        d.ellipse((bx - br, by - br, bx + br, by + br * 0.8), fill=WHITE)
        thick(d, el, hand, 24 * s, WHITE)
        fr = 26 * s
        d.ellipse((hand[0] - fr, hand[1] - fr, hand[0] + fr, hand[1] + fr), fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((cx - 88 * s + 8, cy - 118 * s + 8, cx + 88 * s + 8, cy + 118 * s + 8), radius=20 * s, fill=INK)
    d.rounded_rectangle((cx - 88 * s, cy - 118 * s, cx + 88 * s, cy + 118 * s), radius=20 * s, fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((cx - 60 * s, cy - 88 * s, cx + 60 * s, cy + 88 * s), radius=12 * s, fill=GREEN, outline=INK, width=OUTLINE)
    for ex in (-24, 24):
        x = cx + ex * s
        if wink and ex > 0:
            d.line((x - 12 * s, cy - 26 * s, x + 12 * s, cy - 26 * s), fill=INK, width=int(7 * s))
        else:
            d.ellipse((x - 10 * s, cy - 38 * s, x + 10 * s, cy - 14 * s), fill=INK)
    # big open grin
    d.chord((cx - 34 * s, cy - 10 * s, cx + 34 * s, cy + 46 * s), 0, 180, fill=INK)
    d.chord((cx - 18 * s, cy + 22 * s, cx + 18 * s, cy + 44 * s), 0, 180, fill=RED)


def centered_box(img, lines, cy, size, bg, fg=INK, kind="comic", scale=1.0, pad=22):
    if scale <= 0.01:
        return
    f = font(max(8, int(size * scale)), kind)
    d = ImageDraw.Draw(img)
    text = "\n".join(lines)
    l, tp, r, b = d.multiline_textbbox((0, 0), text, font=f, spacing=8, align="center")
    w, h = r - l, b - tp
    p = pad * scale
    x0, y0 = W / 2 - w / 2 - p, cy - h / 2 - p
    x1, y1 = W / 2 + w / 2 + p, cy + h / 2 + p
    d.rectangle((x0 + 8, y0 + 8, x1 + 8, y1 + 8), fill=INK)
    d.rectangle((x0, y0, x1, y1), fill=bg, outline=INK, width=OUTLINE)
    d.multiline_text((W / 2 - w / 2 - l, cy - h / 2 - tp), text, font=f, fill=fg, spacing=8, align="center")


def frame(t: float) -> Image.Image:
    img = canvas(PURPLE)
    d = ImageDraw.Draw(img)
    cx, cy = 640, 170
    n = 18
    rot = -t * 0.3
    for i in range(n):
        a0 = rot + i * 2 * math.pi / n
        a1 = a0 + math.pi / n
        d.polygon([(cx, cy), (cx + 1700 * math.cos(a0), cy + 1700 * math.sin(a0)), (cx + 1700 * math.cos(a1), cy + 1700 * math.sin(a1))], fill=RAY)
    halftone(img, WHITE, spacing=26, radius=4, opacity=0.18)

    # confetti raining down (deterministic)
    d = ImageDraw.Draw(img)
    for i in range(46):
        x0 = (i * 263) % 1240 + 20
        speed = 180 + (i * 37) % 160
        y = ((i * 719) % 900) + t * speed
        y = (y % 900) - 120
        x = x0 + 18 * math.sin(t * 3 + i)
        a = t * 4 + i
        sz = 10 + (i % 3) * 4
        pts = [(x + sz * math.cos(a + k * math.pi / 2), y + sz * 0.6 * math.sin(a + k * math.pi / 2)) for k in range(4)]
        d.polygon(pts, fill=CONFETTI[i % len(CONFETTI)], outline=INK)

    # logo
    sfx_text(img, [("knx", RED), ("-actions", WHITE)], (cx, cy + wobble(t, 4, 4)), 150, scale=pop(t, 0.0, 0.4), rot=-4 + wobble(t, 1.0, 3))

    # tagline
    centered_box(img, ["If you can imagine it,", "your house can do it."], 375, 52, YELLOW, scale=pop(t, 0.45, 0.35))

    # small open-source line
    sp = progress(t, 1.0, 1.3)
    if sp > 0:
        centered_box(img, ["Open source · MIT · KNX + MQTT + Webhooks"], lerp(H + 60, 560, sp), 28, NIGHT, fg=WHITE, kind="mono", pad=14)

    # person waving on the left
    ps = progress(t, 0.2, 0.6)
    wave = 0.75 + 0.25 * math.sin(t * 12)
    person(img, lerp(-120, 150, ps), 690, scale=0.8, shirt=BLUE, facing=1, arm=wave, mouth="smile")
    # switch buddy flexing on the right
    bp = progress(t, 0.3, 0.7)
    flex = 0.5 + 0.5 * math.sin(t * 8)
    switch_buddy(img, lerp(W + 220, 1125, bp), 500 - abs(math.sin(t * 8)) * 8, 0.72, flex, wink=1.6 < t < 2.0)

    # iris wipe to red -> loops into the title card
    ip = progress(t, 2.7, 2.97)
    if ip > 0:
        r = lerp(0, 820, ip)
        d = ImageDraw.Draw(img)
        d.ellipse((W / 2 - r, H / 2 - r, W / 2 + r, H / 2 + r), fill=RED, outline=INK, width=OUTLINE * 2)

    panel_border(img)
    return img
