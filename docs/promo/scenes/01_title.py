"""01 - Title card: knx-actions logo pops in, a cocky light switch slides up, one tagline. Then hold."""

from style import *

DURATION = 2.0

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


def frame(t: float) -> Image.Image:
    img = canvas(RED)
    d = ImageDraw.Draw(img)
    # slowly rotating sunburst rays (calm background)
    cx, cy = 520, 260
    rot = t * 0.12
    n = 16
    for i in range(n):
        a0 = rot + i * 2 * math.pi / n
        a1 = a0 + math.pi / n
        d.polygon([(cx, cy), (cx + 1600 * math.cos(a0), cy + 1600 * math.sin(a0)), (cx + 1600 * math.cos(a1), cy + 1600 * math.sin(a1))], fill=RAY)
    halftone(img, YELLOW, spacing=26, radius=5, opacity=0.25)

    # beat 1 (0.0-0.35): burst + logo pop in
    burst(img, "", (cx, cy), radius=380, color=YELLOW, scale=pop(t, 0.0, 0.3), spikes=18, rot=t * 0.2)
    sfx_text(img, [("knx", RED), ("-actions", WHITE)], (cx, cy - 10), 170, scale=pop(t, 0.08, 0.35), rot=6)

    # beat 2 (0.4-0.75): cocky switch buddy slides up on the right, then flexes gently
    up = progress(t, 0.4, 0.75)
    if up > 0:
        flex = 0.5 - 0.5 * math.cos((t - 0.75) * 7) if t > 0.75 else 0.0
        switch_buddy(img, 1080, lerp(H + 260, 400, up) - flex * 6, 0.95, flex)

    # beat 3 (0.7-0.95): the one line of copy; hold everything from ~1.0s to 2.0s
    cp = progress(t, 0.7, 0.95)
    if cp > 0:
        caption(img, "Your light switch has been holding back.", (lerp(-900, 60, cp), 590), bg=YELLOW, size=44)

    panel_border(img)
    return img
