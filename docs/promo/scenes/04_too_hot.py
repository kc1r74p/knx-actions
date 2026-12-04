"""Scene 04: living room too hot. Thermometer climbs to 26.5 C, blinds close, passive-aggressive push."""

from style import *

DURATION = 3.5

FLOOR_Y = 600
WIN = (380, 180, 700, 450)
HOT_SKY = lerp_color(ORANGE, YELLOW, 0.3)
PX, PY = 830, 640

# thermometer geometry
TX0, TX1 = 92, 192
TY_TOP, TY_BOT = 190, 540
BULB = (142, 575, 62)
T_MIN, T_MAX = 18.0, 28.0


def _temp(t):
    return lerp(21.0, 26.5, progress(t, 0.1, 1.2))


def _thermometer(img, t):
    d = ImageDraw.Draw(img)
    temp = _temp(t)
    hot = progress(t, 0.6, 1.2)
    merc = lerp_color(ORANGE, RED, hot)
    cx = (TX0 + TX1) / 2
    jig = wobble(t, 3, 40) if t > 1.1 else 0.0
    bx, by, br = BULB
    bx += jig
    x0, x1 = TX0 + jig, TX1 + jig
    # shadow
    d.rounded_rectangle((x0 + 8, TY_TOP + 8, x1 + 8, TY_BOT + 8), radius=50, fill=INK)
    d.ellipse((bx - br + 8, by - br + 8, bx + br + 8, by + br + 8), fill=INK)
    # tube
    d.rounded_rectangle((x0, TY_TOP, x1, TY_BOT + 20), radius=50, fill=WHITE, outline=INK, width=OUTLINE)
    level = lerp(TY_BOT, TY_TOP + 40, clamp((temp - T_MIN) / (T_MAX - T_MIN)))
    d.rectangle((cx - 22 + jig, level, cx + 22 + jig, by), fill=merc)
    d.ellipse((cx - 22 + jig, level - 22, cx + 22 + jig, level + 22), fill=merc)
    d.ellipse((bx - br, by - br, bx + br, by + br), fill=merc, outline=INK, width=OUTLINE)
    d.rectangle((cx - 22 + jig, by - br - 2, cx + 22 + jig, by - br + 30), fill=merc)
    # ticks
    for i in range(6):
        yy = lerp(TY_BOT, TY_TOP + 40, i / 5)
        d.line((x1 - 26, yy, x1 - 4, yy), fill=INK, width=4)
    # the "26" danger mark
    y26 = lerp(TY_BOT, TY_TOP + 40, (26 - T_MIN) / (T_MAX - T_MIN))
    d.line((x0 - 14, y26, x0 + 14, y26), fill=RED, width=6)
    # readout tag that rides the mercury
    label = f"{temp:.1f}°C"
    f = font(40, "sfx")
    l, tp, r, b = d.textbbox((0, 0), label, font=f)
    tx, ty = x1 + 26, level - (b - tp) / 2 - 18
    bg = lerp_color(WHITE, RED, hot)
    d.rounded_rectangle((tx + 5, ty + 5, tx + r - l + 34 + 5, ty + b - tp + 26 + 5), radius=12, fill=INK)
    d.rounded_rectangle((tx, ty, tx + r - l + 34, ty + b - tp + 26), radius=12, fill=bg, outline=INK, width=5)
    d.polygon([(tx, ty + 18), (tx - 18, ty + (b - tp + 26) / 2), (tx, ty + b - tp + 8)], fill=INK)
    d.text((tx + 17 - l, ty + 13 - tp), label, font=f, fill=WHITE if hot > 0.5 else INK)


def _heat_lines(img, t, x, y):
    d = ImageDraw.Draw(img)
    for k in range(3):
        xs = x + (k - 1) * 46
        pts = []
        for j in range(12):
            yy = y - j * 10
            pts.append((xs + 9 * math.sin(j * 0.9 + t * 12 + k), yy))
        d.line(pts, fill=RED, width=5)


def _sweat(img, t, hx, hy):
    d = ImageDraw.Draw(img)
    for i, (ox, oy, ph) in enumerate(((-62, -20, 0.0), (58, -30, 0.45), (-50, 30, 0.7))):
        p = (t * 1.6 + ph) % 1.0
        sx, sy = hx + ox + (ox / abs(ox)) * p * 18, hy + oy + p * 60
        d.polygon([(sx, sy - 18), (sx - 10, sy + 2), (sx + 10, sy + 2)], fill=SKY_DAY)
        d.ellipse((sx - 10, sy - 8, sx + 10, sy + 12), fill=SKY_DAY, outline=INK, width=3)


def frame(t: float) -> Image.Image:
    heat = progress(t, 0.2, 1.2) * (1 - 0.6 * progress(t, 2.2, 3.2))
    wall = lerp_color(WALL, ORANGE, 0.35 * heat)
    img = canvas(wall)
    d = ImageDraw.Draw(img)
    d.rectangle((0, FLOOR_Y, W, H), fill=FLOOR)
    d.line((0, FLOOR_Y, W, FLOOR_Y), fill=INK, width=OUTLINE)
    halftone(img, RED, (20, 20, 1262, FLOOR_Y), spacing=26, radius=4, opacity=0.18 * heat)

    blinds = progress(t, 1.35, 2.2)
    window(img, WIN, HOT_SKY, blinds=blinds, sun=(560, 300))

    # sweaty person fanning himself, facing the thermometer
    fan = 0.55 + 0.4 * math.sin(t * 16) if t < 2.3 else 0.0
    cool = t >= 2.5
    person(img, PX, PY, shirt=RED, facing=-1, arm=fan, mouth="smile" if cool else "o", eyes_closed=cool)
    if not cool:
        _sweat(img, t, PX - 10, PY - 300)
        _heat_lines(img, t, PX, PY - 380)

    _thermometer(img, t)

    # rule fires
    burst(img, "PING!", (1100, 120), radius=95, color=YELLOW, scale=pop(t, 1.2, 0.3) * (1 - progress(t, 1.8, 2.0)), rot=0.3)
    rule_card(img, ["when: 2/1/1 above 26", "then: blinds down, notify", "cooldown: 2h"], (330, 470),
              scale=pop(t, 1.3, 0.35))

    ts = pop(t, 1.6, 0.4)
    phone_toast(img, "Living room 26.5°C\nClosing blinds.\nYou're welcome.", (972 + (1 - ts) * 60, 175 - wobble(t, 4, 5)), scale=ts)

    if t >= 2.1:
        caption(img, "Too hot? Blinds down + a passive-aggressive\nnotification. Max once every 2h.", (40, 30), size=30)

    panel_border(img)
    return img
