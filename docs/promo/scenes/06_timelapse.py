"""Scene 06: night time-lapse. Person sleeps, clocks spin 23:30 -> 06:45, sky goes from night to sunrise."""

from style import *  # noqa: F401,F403
from style import _text_size

DURATION = 3.0

T0, T1 = 0.25, 2.55            # time-lapse runs between these seconds
START_MIN = 23 * 60 + 30       # 23:30
END_MIN = 24 * 60 + 6 * 60 + 45  # 06:45 next day

WIN = (860, 120, 1200, 420)
STARS = [(40, 30), (130, 70), (230, 25), (300, 95), (80, 130), (190, 150), (270, 180), (25, 200)]


def sky_at(x: float):
    stops = [NIGHT, PURPLE, ORANGE, SKY_DAY]
    x = clamp(x) * (len(stops) - 1)
    i = min(int(x), len(stops) - 2)
    return lerp_color(stops[i], stops[i + 1], x - i)


def minutes_at(t: float) -> int:
    return int(lerp(START_MIN, END_MIN, progress(t, T0, T1)))


def label(mins: int) -> str:
    mins = (mins // 5) * 5
    return f"{(mins // 60) % 24:02d}:{mins % 60:02d}"


def wall_clock(img, cx, cy, r, mins, t):
    d = ImageDraw.Draw(img)
    d.ellipse((cx - r + 8, cy - r + 8, cx + r + 8, cy + r + 8), fill=INK)
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=WHITE, outline=INK, width=OUTLINE + 2)
    for i in range(12):
        a = i * math.pi / 6
        r0 = r * (0.74 if i % 3 == 0 else 0.84)
        d.line((cx + r0 * math.cos(a), cy + r0 * math.sin(a), cx + r * 0.92 * math.cos(a), cy + r * 0.92 * math.sin(a)), fill=INK, width=6 if i % 3 == 0 else 3)
    ma = mins / 60 * 2 * math.pi - math.pi / 2
    ha = (mins / 60) / 12 * 2 * math.pi - math.pi / 2
    spinning = T0 < t < T1
    if spinning:  # motion blur fan behind the minute hand
        for k in range(1, 4):
            a = ma - k * 0.35
            d.line((cx, cy, cx + r * 0.78 * math.cos(a), cy + r * 0.78 * math.sin(a)), fill=lerp_color(WHITE, GREY, 1 - k / 4), width=6)
    d.line((cx, cy, cx + r * 0.5 * math.cos(ha), cy + r * 0.5 * math.sin(ha)), fill=INK, width=12)
    d.line((cx, cy, cx + r * 0.8 * math.cos(ma), cy + r * 0.8 * math.sin(ma)), fill=RED, width=7)
    d.ellipse((cx - 10, cy - 10, cx + 10, cy + 10), fill=INK)


def server_box(img, x, y, t):
    """Little knx-actions box on the nightstand, wide awake. (x, y) = bottom center."""
    d = ImageDraw.Draw(img)
    bw, bh = 120, 90
    x0, y0 = x - bw / 2, y - bh
    d.rectangle((x0 + 6, y0 + 6, x0 + bw + 6, y + 6), fill=INK)
    d.rectangle((x0, y0, x0 + bw, y), fill=GREEN, outline=INK, width=OUTLINE)
    # wide-open eyes looking around
    look = 6 * math.sin(t * 5)
    for ex in (-24, 24):
        d.ellipse((x + ex - 16, y0 + 14, x + ex + 16, y0 + 50), fill=WHITE, outline=INK, width=4)
        d.ellipse((x + ex - 7 + look, y0 + 24, x + ex + 7 + look, y0 + 40), fill=INK)
    f = font(20, "sfx")
    w, _ = _text_size("knx-actions", f)
    d.text((x - w / 2, y - 34), "knx-actions", font=f, fill=INK)
    led = YELLOW if int(t * 6) % 2 == 0 else RED
    d.ellipse((x0 + bw - 22, y0 - 26, x0 + bw - 6, y0 - 10), fill=led, outline=INK, width=3)
    d.line((x0 + bw - 14, y0 - 10, x0 + bw - 14, y0), fill=INK, width=4)


def ff_tag(img, x, y, t, scale):
    """'>> 7 HOURS LATER' fast-forward tag (top-left xy)."""
    if scale <= 0.01:
        return
    d = ImageDraw.Draw(img)
    f = font(int(46 * scale), "sfx")
    text = "7 HOURS LATER"
    w, h = _text_size(text, f)
    aw = 90 * scale
    pad = 18 * scale
    bw, bh = aw + w + 3 * pad, h + 2 * pad + 10 * scale
    d.rectangle((x + 8, y + 8, x + bw + 8, y + bh + 8), fill=INK)
    d.rectangle((x, y, x + bw, y + bh), fill=RED, outline=INK, width=OUTLINE)
    # double play arrows, blinking forward
    shift = (t * 4 % 1) * 10 * scale
    ay = y + bh / 2
    for k in range(2):
        ax = x + pad + k * 40 * scale + shift
        d.polygon([(ax, ay - 24 * scale), (ax + 38 * scale, ay), (ax, ay + 24 * scale)], fill=YELLOW, outline=INK, width=4)
    tx, ty = x + 2 * pad + aw, y + pad - 4 * scale
    for dx, dy in ((-3, -3), (3, -3), (-3, 3), (3, 3)):
        d.text((tx + dx, ty + dy), text, font=f, fill=INK)
    d.text((tx, ty), text, font=f, fill=WHITE)


def frame(t: float) -> Image.Image:
    x = progress(t, T0, T1)              # 0 = deep night, 1 = morning
    sky = sky_at(x)
    wall = lerp_color(lerp_color(WALL, NIGHT, 0.7), lerp_color(WALL, ORANGE, 0.15), progress(t, 1.4, 2.7))
    img = canvas(wall)
    d = ImageDraw.Draw(img)

    # floor
    floor = lerp_color(lerp_color(FLOOR, NIGHT, 0.6), FLOOR, progress(t, 1.4, 2.7))
    d.rectangle((0, 600, W, H), fill=floor, outline=INK, width=OUTLINE)

    # window: moon sets to the lower left, sun rises from the lower right
    x0, y0, x1, y1 = WIN
    moon = (lerp(x0 + 90, x0 + 20, x), lerp(y0 + 90, y1 + 80, progress(t, T0, 1.6)))
    sun = (lerp(x1 - 40, x1 - 110, x), lerp(y1 + 70, y0 + 110, progress(t, 1.5, T1)))
    window(img, WIN, sky, sun=sun if t > 1.3 else None, moon=moon)
    # stars fading into the sky
    fade = progress(t, 0.5, 1.6)
    if fade < 0.99:
        sf = font(28)
        for sx, sy in STARS:
            tw = 0.25 * (1 + math.sin(t * 9 + sx))
            d.text((x0 + sx, y0 + sy), "*", font=sf, fill=lerp_color(YELLOW, sky, clamp(fade + tw * 0.4)))
        d.rectangle(WIN, outline=INK, width=OUTLINE + 4)
        d.line(((x0 + x1) / 2, y0, (x0 + x1) / 2, y1), fill=INK, width=OUTLINE)
        d.line((x0, (y0 + y1) / 2, x1, (y0 + y1) / 2), fill=INK, width=OUTLINE)
    # sunlight sliver on the floor once the sun is up
    sl = progress(t, 2.1, 2.9)
    if sl > 0.01:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        ImageDraw.Draw(over).polygon([(x0, y1), (x1, y1), (x1 - 80, 640), (x0 - 260, 640)], fill=(*YELLOW, int(90 * sl)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
        d = ImageDraw.Draw(img)

    # big wall clock spinning
    mins = minutes_at(t)
    if T0 < t < T1:  # speed lines around the spinning clock
        speed_lines(img, (690, 250), color=lerp_color(wall, WHITE, 0.35), n=18, r0=125, r1=170, width=4)
    wall_clock(img, 690, 250, 100, mins, t)
    clock_badge(img, label(mins), (620, 370))

    # nightstand + awake knx-actions box
    d.rectangle((900, 500, 1080, 600), fill=lerp_color(FLOOR, INK, 0.25), outline=INK, width=OUTLINE)
    d.line((900, 545, 1080, 545), fill=INK, width=4)
    d.ellipse((975, 565, 1005, 580), fill=YELLOW, outline=INK, width=3)
    server_box(img, 990, 500, t)

    # bed: headboard, mattress, pillow, sleeper, blanket
    bx0, bx1 = 110, 600
    d.rectangle((bx0 - 30, 400, bx0 + 10, 620), fill=lerp_color(FLOOR, INK, 0.3), outline=INK, width=OUTLINE)
    d.rectangle((bx1 - 20, 520, bx1 + 10, 620), fill=lerp_color(FLOOR, INK, 0.3), outline=INK, width=OUTLINE)
    d.rectangle((bx0, 500, bx1, 570), fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((bx0 + 20, 445, bx0 + 150, 505), radius=26, fill=WHITE, outline=INK, width=OUTLINE)
    breathe = 4 * math.sin(t * 3.0)
    person(img, 315, 480, 1.0, lying=True, eyes_closed=True)
    d.rounded_rectangle((bx0 + 145, 455 - breathe, bx1 + 6, 560), radius=30, fill=BLUE, outline=INK, width=OUTLINE)
    d.line((bx0 + 190, 470 - breathe, bx0 + 190, 556), fill=lerp_color(BLUE, INK, 0.3), width=5)
    for k in range(4):  # blanket polka dots
        cx = bx0 + 240 + k * 72
        d.ellipse((cx - 12, 495 - breathe, cx + 12, 519 - breathe), fill=YELLOW, outline=INK, width=3)
    for i in range(3):  # light zzz (readable on the dark night wall)
        ph = (t * 0.8 + i / 3) % 1.0
        f = font(int(70 - i * 16), "sfx")
        zx, zy = 230 + i * 34 + ph * 40, 330 - ph * 120
        for dx, dy in ((-3, -3), (3, -3), (-3, 3), (3, 3)):
            d.text((zx + dx, zy + dy), "Z", font=f, fill=INK)
        d.text((zx, zy), "Z", font=f, fill=lerp_color(WHITE, wall, ph * 0.8))

    # captions
    caption(img, "Meanwhile... knx-actions\nnever sleeps.", (40, 36), bg=YELLOW, size=34)
    ps = pop(t, 0.35, 0.4)
    ff_tag(img, 300, 615, t, ps if ps >= 0.15 else 0.0)

    panel_border(img)
    return img
