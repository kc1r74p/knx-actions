"""Scene 05: 23:30, the good-night button. Telegram 1/1/2 = OFF -> lamps off -> status 1/1/12 = OFF travels back -> VERIFIED."""

from style import *
from style import _poly_point, _text_size

DURATION = 5.0

FLOOR_Y = 600
PX, PY = 330, 640              # person feet, facing left
SW_X, SW_Y = 202, 380          # good night switch
LAMPS = (560, 760, 960)
WIN = (1030, 130, 1240, 380)
DARK_WALL = lerp_color(WALL, NIGHT, 0.6)
DARK_FLOOR = lerp_color(FLOOR, NIGHT, 0.6)
BUS_Y = 52
ACT = (1080, 26, 1170, 80)     # KNX switch actuator on the ceiling feeding the lamps

T_PRESS = 0.7
T_TG = (1.1, 2.2)              # 1/1/2 = OFF  switch -> actuator
T_OFF = (2.2, 2.5)             # lamps go dark
T_ST = (2.8, 3.8)              # status 1/1/12 = OFF  actuator -> switch
T_STAMP = 3.85

BUS = [(SW_X, SW_Y), (SW_X, BUS_Y), (ACT[0], BUS_Y)]
BUS_BACK = list(reversed(BUS))


def _status_telegram(img, points, p, label):
    """Like style.telegram, but green with a 'status' tag: the feedback coming back."""
    if p <= 0 or p >= 1.0001:
        return
    d = ImageDraw.Draw(img)
    for k in range(1, 5):
        tx, ty = _poly_point(points, p - k * 0.035)
        r = 12 - k * 2
        d.ellipse((tx - r, ty - r, tx + r, ty + r), fill=GREEN, outline=INK, width=2)
    x, y = _poly_point(points, p)
    f = font(30, "mono")
    w, h = _text_size(label, f)
    bw, bh = w + 40, h + 30
    d.rounded_rectangle((x - bw / 2 + 6, y - bh / 2 + 6, x + bw / 2 + 6, y + bh / 2 + 6), radius=bh / 2, fill=INK)
    d.rounded_rectangle((x - bw / 2, y - bh / 2, x + bw / 2, y + bh / 2), radius=bh / 2, fill=GREEN, outline=INK, width=OUTLINE)
    d.text((x - w / 2, y - h / 2 - 6), label, font=f, fill=INK)
    # little 'status' tab under the pill
    ft = font(22, "sfx")
    tw, th = _text_size("STATUS", ft)
    tx0, ty0 = x - tw / 2 - 10, y + bh / 2 - 2
    d.rounded_rectangle((tx0, ty0, tx0 + tw + 20, ty0 + th + 14), radius=8, fill=INK)
    d.text((tx0 + 10, ty0 + 2), "STATUS", font=ft, fill=GREEN)


def _actuator(img, col):
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = ACT
    d.rectangle((x0 + 5, y0 + 5, x1 + 5, y1 + 5), fill=INK)
    d.rectangle(ACT, fill=col, outline=INK, width=5)
    d.text((x0 + 22, y0 + 10), "KNX", font=font(26, "sfx"), fill=INK)


def _stamp(img, t, center, start):
    s = pop(t, start, 0.3)
    if s <= 0.01:
        return
    sc = lerp(1.8, 1.0, progress(t, start, start + 0.18)) if t < start + 0.18 else s
    lw, lh = 620, 230
    layer = Image.new("RGBA", (lw, lh), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle((12, 12, lw - 12, lh - 12), radius=26, fill=(*WHITE, 235), outline=(*GREEN, 255), width=16)
    d.rounded_rectangle((32, 32, lw - 32, lh - 32), radius=16, outline=(*GREEN, 255), width=5)
    pts = [(70, 118), (118, 168), (205, 66)]
    d.line(pts, fill=(*INK, 255), width=40, joint="curve")
    d.line(pts, fill=(*GREEN, 255), width=26, joint="curve")
    f = font(104, "sfx")
    l, tp, r, b = d.textbbox((0, 0), "VERIFIED", font=f)
    tx, ty = 236 - l, (lh - (b - tp)) / 2 - tp
    for dx, dy in ((-3, -3), (3, -3), (-3, 3), (3, 3), (0, 5)):
        d.text((tx + dx, ty + dy), "VERIFIED", font=f, fill=(*INK, 255))
    d.text((tx, ty), "VERIFIED", font=f, fill=(*GREEN, 255))
    layer = layer.resize((max(1, int(lw * sc)), max(1, int(lh * sc))), Image.BILINEAR)
    layer = layer.rotate(8, resample=Image.BICUBIC, expand=True)
    img.paste(layer, (int(center[0] - layer.width / 2), int(center[1] - layer.height / 2)), layer)


def frame(t: float) -> Image.Image:
    dark = progress(t, *T_OFF)
    wall = lerp_color(WALL, DARK_WALL, dark)
    img = canvas(wall)
    d = ImageDraw.Draw(img)
    d.rectangle((0, FLOOR_Y, W, H), fill=lerp_color(FLOOR, DARK_FLOOR, dark))
    d.line((0, FLOOR_Y, W, FLOOR_Y), fill=INK, width=OUTLINE)

    for x in LAMPS:
        lamp(img, x, 0, 1 - dark, scale=0.9)
    window(img, WIN, NIGHT, stars=True, moon=(1180, 300))

    # KNX bus: switch <-> actuator (which feeds the lamps)
    active = 1.0 if (T_TG[0] <= t < T_TG[1] + 0.15 or T_ST[0] <= t < T_ST[1] + 0.15) else 0.0
    bus_line(img, BUS, active)
    if T_TG[1] - 0.05 <= t < T_OFF[1] + 0.2:
        act_col = YELLOW
    elif T_ST[0] - 0.1 <= t < T_ST[0] + 0.3:
        act_col = GREEN
    else:
        act_col = GREY
    _actuator(img, act_col)

    pressed = T_PRESS <= t < T_PRESS + 0.45
    confirmed = t >= T_ST[1]
    wall_switch(img, SW_X, SW_Y, on=t < T_PRESS or confirmed, glow=pressed or T_ST[1] <= t < T_ST[1] + 0.4)
    d = ImageDraw.Draw(img)
    d.text((SW_X - 52, SW_Y + 62), "GOOD NIGHT", font=font(22, "sfx"), fill=INK if dark < 0.5 else PAPER)

    # sleepy person in pyjamas, yawning
    arm = progress(t, 0.2, T_PRESS) * (1 - progress(t, 1.3, 1.7))
    sway = wobble(t, 6, 3)
    person(img, PX + sway, PY, shirt=PURPLE, pants=lerp_color(PURPLE, NIGHT, 0.5), facing=-1, arm=arm,
           eyes_closed=True, mouth="o")
    d = ImageDraw.Draw(img)
    for yy in range(415, 520, 26):
        d.line((PX + sway - 36, yy, PX + sway + 36, yy), fill=lerp_color(PURPLE, WHITE, 0.45), width=6)
    yawn = 0.5 + 0.5 * math.sin(t * 3.5)
    mx, my = PX + sway - 10, PY - 300 + 27
    d.ellipse((mx - 10, my - 6 - 8 * yawn, mx + 10, my + 10 + 8 * yawn), fill=INK)

    clock_badge(img, "23:30", (40, 36), bg=YELLOW)

    if T_PRESS <= t < T_TG[0]:
        burst(img, "CLICK!", (SW_X + 40, 220), radius=100, scale=pop(t, T_PRESS, 0.25), rot=0.2)

    # outgoing command, then the status feedback travelling back
    if t < T_TG[1] + 0.2:
        telegram(img, BUS, progress(t, *T_TG), "1/1/2 = OFF")
    if t < T_ST[1] + 0.15:
        _status_telegram(img, BUS_BACK, progress(t, *T_ST), "1/1/12 = OFF")

    _stamp(img, t, (720, 300), T_STAMP)

    step = (1.0 if t >= T_PRESS else 0.0) + (1.0 if t >= T_TG[0] else 0.0) \
        + 0.6 * progress(t, T_OFF[0], T_OFF[0] + 0.1) + 0.4 * (1.0 if t >= T_STAMP else 0.0)
    flow_strip(img, "good night button", "1/1/2 = OFF", "lights off, verified", step)

    panel_border(img)
    return img
