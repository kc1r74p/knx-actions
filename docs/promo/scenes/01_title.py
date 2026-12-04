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


def box_buddy(img, cx, cy, s, wave):
    """The knx-actions green box as a cute mascot: big sparkly eyes, blush, stubby legs, one arm waving (wave -1..1)."""
    d = ImageDraw.Draw(img)
    bw, bh = 120 * s, 100 * s  # half width / height of the box
    # stubby legs
    for sx in (-1, 1):
        lx = cx + sx * 48 * s
        d.rounded_rectangle((lx - 16 * s, cy + bh - 10 * s, lx + 16 * s, cy + bh + 52 * s), radius=10 * s, fill=GREEN, outline=INK, width=OUTLINE)
        d.ellipse((lx - 30 * s, cy + bh + 38 * s, lx + 26 * s, cy + bh + 66 * s), fill=INK)
    # arms: left one rests on the hip, right one waves hello
    thick(d, (cx - bw + 6 * s, cy + 20 * s), (cx - bw - 38 * s, cy + 58 * s), 18 * s, GREEN)
    d.ellipse((cx - bw - 58 * s, cy + 40 * s, cx - bw - 22 * s, cy + 76 * s), fill=GREEN, outline=INK, width=OUTLINE)
    sh = (cx + bw - 6 * s, cy + 10 * s)
    ang = -math.pi / 2 + 0.55 + 0.35 * wave  # mostly up, swinging
    hand = (sh[0] + 92 * s * math.cos(ang), sh[1] + 92 * s * math.sin(ang))
    thick(d, sh, hand, 18 * s, GREEN)
    d.ellipse((hand[0] - 20 * s, hand[1] - 20 * s, hand[0] + 20 * s, hand[1] + 20 * s), fill=GREEN, outline=INK, width=OUTLINE)
    for k in range(2):  # little wave lines next to the hand
        r = (34 + 14 * k) * s
        d.arc((hand[0] - r, hand[1] - r, hand[0] + r, hand[1] + r), -60 + 25 * wave, -10 + 25 * wave, fill=INK, width=int(5 * s))
    # antenna with a bobbing ball
    ax, atop = cx + 40 * s, cy - bh - 46 * s + 4 * wave * s
    d.line((ax, cy - bh, ax, atop), fill=INK, width=int(6 * s))
    d.ellipse((ax - 13 * s, atop - 13 * s, ax + 13 * s, atop + 13 * s), fill=YELLOW, outline=INK, width=int(5 * s))
    # the box (same look as the server box in the story, rounded a bit)
    d.rounded_rectangle((cx - bw + 9, cy - bh + 9, cx + bw + 9, cy + bh + 9), radius=22 * s, fill=INK)
    d.rounded_rectangle((cx - bw, cy - bh, cx + bw, cy + bh), radius=22 * s, fill=GREEN, outline=INK, width=OUTLINE)
    # big round eyes with sparkles
    for ex in (-42, 42):
        x, y = cx + ex * s, cy - 38 * s
        d.ellipse((x - 30 * s, y - 32 * s, x + 30 * s, y + 32 * s), fill=WHITE, outline=INK, width=OUTLINE)
        d.ellipse((x - 18 * s, y - 14 * s, x + 18 * s, y + 24 * s), fill=INK)
        d.ellipse((x - 10 * s, y - 8 * s, x + 2 * s, y + 4 * s), fill=WHITE)
        d.ellipse((x + 5 * s, y + 8 * s, x + 11 * s, y + 14 * s), fill=WHITE)
    # happy open mouth + blush
    d.chord((cx - 22 * s, cy - 6 * s, cx + 22 * s, cy + 34 * s), 0, 180, fill=INK)
    d.chord((cx - 12 * s, cy + 14 * s, cx + 12 * s, cy + 32 * s), 0, 180, fill=lerp_color(RED, WHITE, 0.3))
    for ex in (-80, 80):
        d.ellipse((cx + (ex - 16) * s, cy + 2 * s, cx + (ex + 16) * s, cy + 18 * s), fill=lerp_color(RED, WHITE, 0.45))
    f = font(int(30 * s), "sfx")
    w = d.textlength("knx-actions", font=f)
    d.text((cx - w / 2, cy + bh - 52 * s), "knx-actions", font=f, fill=INK)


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

    # beat 2 (0.4-0.75): the knx-actions box hops up on the right and waves hello
    up = progress(t, 0.4, 0.75)
    if up > 0:
        wave = math.sin((t - 0.75) * 9) if t > 0.75 else 0.0
        hop = abs(math.sin((t - 0.75) * 4.5)) * 8 if t > 0.75 else 0.0
        box_buddy(img, 1075, lerp(H + 260, 380, up) - hop, 0.95, wave)

    # beat 3 (0.7-0.95): the one line of copy; hold everything from ~1.0s to 2.0s
    cp = progress(t, 0.7, 0.95)
    if cp > 0:
        caption(img, "Your light switch has been holding back.", (lerp(-900, 60, cp), 590), bg=YELLOW, size=44)

    panel_border(img)
    return img
