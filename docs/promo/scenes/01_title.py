"""01 - Title card: knx-actions logo bursts in, a cocky light switch flexes, tagline caption."""

from style import *

DURATION = 2.5

RAY = lerp_color(RED, ORANGE, 0.45)


def sfx_text(img, parts, center, size, scale=1.0, rot=0.0, sw=9, shadow=12):
    """Impact text with ink stroke + drop shadow. parts = [(text, color), ...] drawn side by side."""
    if scale <= 0.01:
        return
    f = font(max(8, int(size * scale)), "sfx")
    sw = max(2, int(sw * scale))
    sh = int(shadow * scale)
    widths = [f.getbbox(p, stroke_width=sw)[2] - f.getbbox(p, stroke_width=sw)[0] - 2 * sw for p, _ in parts]
    full = "".join(p for p, _ in parts)
    l, tp, r, b = f.getbbox(full, stroke_width=sw)
    w, h = r - l + sh + 30, b - tp + sh + 30
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ox, oy = 15 - l, 15 - tp
    ld.text((ox + sh, oy + sh), full, font=f, fill=INK, stroke_width=sw, stroke_fill=INK)
    x = ox
    for (p, col), pw in zip(parts, widths):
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


def switch_buddy(img, cx, cy, s, flex, smirk=True):
    """Cartoon KNX push button with face and arms flexing (flex 0..1)."""
    d = ImageDraw.Draw(img)
    # legs
    for sx in (-1, 1):
        d.line((cx + sx * 34 * s, cy + 100 * s, cx + sx * 46 * s, cy + 178 * s), fill=INK, width=int(14 * s))
        d.ellipse((cx + sx * 46 * s - 26 * s, cy + 166 * s, cx + sx * 46 * s + 26 * s, cy + 190 * s), fill=INK)
    # arms (behind plate at the shoulder)
    for sx in (-1, 1):
        sh = (cx + sx * 70 * s, cy - 5 * s)
        el = (cx + sx * 165 * s, cy + 10 * s - flex * 10 * s)
        hand = (cx + sx * (150 - flex * 15) * s, cy - (60 + flex * 50) * s)
        thick(d, sh, el, 26 * s, WHITE)
        # biceps bump
        bx, by = (sh[0] + el[0]) / 2, (sh[1] + el[1]) / 2 - (14 + flex * 16) * s
        br = (22 + flex * 14) * s
        d.ellipse((bx - br - 6, by - br - 6, bx + br + 6, by + br * 0.8 + 6), fill=INK)
        d.ellipse((bx - br, by - br, bx + br, by + br * 0.8), fill=WHITE)
        thick(d, el, hand, 24 * s, WHITE)
        fr = 26 * s
        d.ellipse((hand[0] - fr, hand[1] - fr, hand[0] + fr, hand[1] + fr), fill=WHITE, outline=INK, width=OUTLINE)
    # plate
    d.rounded_rectangle((cx - 88 * s + 8, cy - 118 * s + 8, cx + 88 * s + 8, cy + 118 * s + 8), radius=20 * s, fill=INK)
    d.rounded_rectangle((cx - 88 * s, cy - 118 * s, cx + 88 * s, cy + 118 * s), radius=20 * s, fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((cx - 60 * s, cy - 88 * s, cx + 60 * s, cy + 88 * s), radius=12 * s, fill=YELLOW, outline=INK, width=OUTLINE)
    # face
    for ex, brow in ((-24, -1), (24, 1)):
        x = cx + ex * s
        d.ellipse((x - 10 * s, cy - 38 * s, x + 10 * s, cy - 14 * s), fill=INK)
        lift = 14 * s if (smirk and brow == 1) else 0
        d.line((x - 16 * s, cy - 52 * s - lift + brow * 4 * s, x + 16 * s, cy - 52 * s - lift - brow * 4 * s), fill=INK, width=int(7 * s))
    # cheeky smirk
    d.arc((cx - 30 * s, cy - 6 * s, cx + 34 * s, cy + 40 * s), 15, 150, fill=INK, width=int(7 * s))
    d.line((cx + 26 * s, cy + 18 * s, cx + 38 * s, cy + 10 * s), fill=INK, width=int(6 * s))
    # blush
    for ex in (-38, 38):
        d.ellipse((cx + ex * s - 10 * s, cy + 4 * s, cx + ex * s + 10 * s, cy + 14 * s), fill=lerp_color(YELLOW, RED, 0.5))


def sburst(img, *a, scale=1.0, **k):
    """burst() that skips tiny scales (style.burst crashes with font size 0 for scale < ~0.03)."""
    if scale >= 0.08:
        burst(img, *a, scale=scale, **k)


def sbubble(img, *a, scale=1.0, **k):
    if scale >= 0.08:
        bubble(img, *a, scale=scale, **k)


def frame(t: float) -> Image.Image:
    img = canvas(RED)
    d = ImageDraw.Draw(img)
    # rotating sunburst rays
    cx, cy = 520, 290
    rot = t * 0.25
    n = 16
    for i in range(n):
        a0 = rot + i * 2 * math.pi / n
        a1 = a0 + math.pi / n
        d.polygon([(cx, cy), (cx + 1600 * math.cos(a0), cy + 1600 * math.sin(a0)), (cx + 1600 * math.cos(a1), cy + 1600 * math.sin(a1))], fill=RAY)
    halftone(img, YELLOW, spacing=26, radius=5, opacity=0.25)

    # flash on impact
    s_logo = pop(t, 0.12, 0.4)
    if 0.12 <= t < 0.4:
        speed_lines(img, (cx, cy), color=WHITE, n=36, r0=330, r1=900, width=7)

    # big jagged burst behind logo
    sburst(img, "", (cx, cy), radius=400, color=YELLOW, scale=pop(t, 0.0, 0.3), spikes=18, rot=t * 0.4)

    # logo
    sfx_text(img, [("knx", RED), ("-actions", WHITE)], (cx + wobble(t, 2, 5), cy - 10), 170, scale=s_logo, rot=6 + wobble(t, 1.0, 4))

    # "rules for KNX" ribbon
    rs = pop(t, 0.55, 0.3)
    if rs > 0.08:
        f = font(int(36 * rs), "comic")
        txt = "rules for your KNX house"
        tw = f.getlength(txt)
        rx, ry = cx - tw / 2 + 10, cy + 115
        d = ImageDraw.Draw(img)
        d.rectangle((rx - 20 + 7, ry - 8 + 7, rx + tw + 20 + 7, ry + 52 * rs + 7), fill=INK)
        d.rectangle((rx - 20, ry - 8, rx + tw + 20, ry + 52 * rs), fill=NIGHT, outline=INK, width=OUTLINE)
        d.text((rx, ry - 4), txt, font=f, fill=WHITE)

    # cheeky switch slides up from the bottom and flexes
    up = progress(t, 0.6, 1.0)
    by = lerp(H + 260, 410, up) + (pop(t, 0.6, 0.5) - 1) * -20 if t >= 0.6 else H + 300
    flex = 0.5 + 0.5 * math.sin((t - 1.0) * 9) if t > 1.0 else 0.0
    if t >= 0.6:
        switch_buddy(img, 1080, by - flex * 6, 0.95, flex)
    # FLEX! sfx
    fs = pop(t, 1.25, 0.3)
    sburst(img, "FLEX!", (1125, 165), radius=100, color=WHITE, text_color=RED, scale=fs, spikes=12, rot=0.2)

    # tagline caption slides in
    cp = progress(t, 1.05, 1.35)
    if cp > 0:
        caption(img, "Your light switch has been holding back.", (lerp(-900, 60, cp), 600), bg=YELLOW, size=42)

    panel_border(img)
    return img
