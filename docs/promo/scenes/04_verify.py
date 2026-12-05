"""Scene 04: did it really switch? The bathroom heater used its 500 Wh, knx-actions writes OFF, then reads the
actuator's status object: still ON. Retry: still ON (welded relay). So it pushes an alert instead of trusting
the write. Verified writes with onFail."""

from style import *  # noqa: F401,F403

DURATION = 5.0

BATH = lerp_color(WALL, SKY_DAY, 0.3)
TILE = lerp_color(BATH, WHITE, 0.5)
HUB = (90, 40, 270, 150)
ACT = (520, 300, 700, 420)
HEATER = (900, 150, 1150, 540)

BUS = [(180, HUB[3] + 4), (180, 360), (ACT[0] - 4, 360)]
BUS_BACK = list(reversed(BUS))
CABLE = [(ACT[2], 380), (840, 380), (840, 470), (HEATER[0] + 20, 470)]

T_USED = 0.2
T_OFF1 = (0.6, 1.2)
T_ST1 = (1.3, 1.85)
T_BAD1 = 1.9
T_OFF2 = (2.1, 2.7)
T_ST2 = (2.8, 3.35)
T_BAD2 = 3.4
T_STUCK = 3.5
T_TOAST = 3.8


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def towel_heater(img, box, t):
    """Bathroom towel radiator, glowing hot (it never switches off in this scene)."""
    x0, y0, x1, y1 = box
    over = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(over).rounded_rectangle((x0 - 40, y0 - 30, x1 + 40, y1 + 30), radius=60, fill=(*ORANGE, 110))
    over = over.filter(ImageFilter.GaussianBlur(30))
    img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
    d = ImageDraw.Draw(img)
    hot = lerp_color(RED, ORANGE, 0.5 + 0.2 * math.sin(t * 6))
    for x in (x0, x1 - 30):
        d.rounded_rectangle((x, y0, x + 30, y1), radius=14, fill=hot, outline=INK, width=OUTLINE)
    for k in range(8):
        y = y0 + 30 + k * (y1 - y0 - 60) / 7
        d.rounded_rectangle((x0 + 24, y - 9, x1 - 24, y + 9), radius=8, fill=hot, outline=INK, width=4)
    for k in range(3):  # heat waves
        ph = (t * 1.2 + k / 3) % 1
        x = x0 + 60 + k * 70
        y = y0 - 20 - ph * 70
        d.arc((x - 14, y - 20, x + 14, y + 20), 270, 90, fill=lerp_color(RED, BATH, ph), width=5)
        d.arc((x - 14, y + 18, x + 14, y + 58), 90, 270, fill=lerp_color(RED, BATH, ph), width=5)


def frame(t: float) -> Image.Image:
    img = canvas(BATH)
    d = ImageDraw.Draw(img)
    for y in range(300, 600, 60):          # tiles on the lower wall
        for x in range(0, W, 60):
            d.rectangle((x, y, x + 60, y + 60), fill=TILE, outline=lerp_color(TILE, INK, 0.15), width=2)
    d.line((0, 300, W, 300), fill=INK, width=5)

    towel_heater(img, HEATER, t)
    power_line(img, CABLE, 1.0)

    def lit(a, b):
        return progress(t, a - 0.15, a) * (1 - progress(t, b, b + 0.2))
    bus_line(img, BUS, active=max(lit(*T_OFF1), lit(*T_ST1), lit(*T_OFF2), lit(*T_ST2)))
    stuck = t >= T_STUCK
    actuator(img, ACT, "7/4/1 heater", on=True, stuck=stuck and int(t * 6) % 2 == 0)

    look = 1.0 if T_ST1[0] < t < T_BAD1 + 0.2 or T_ST2[0] < t < T_BAD2 + 0.2 else 0.3
    hub_box(img, HUB, look=look, blink=T_BAD2 + 0.05 < t < T_BAD2 + 0.17)

    if t >= T_USED:
        readout(img, (560, 40, 820, 120), "500 Wh", "HEATER ENERGY", color=YELLOW)

    if T_OFF1[0] <= t < T_OFF1[1]:
        telegram(img, BUS, progress(t, *T_OFF1), "7/4/1 = OFF", trail=False)
    if T_ST1[0] <= t < T_ST1[1]:
        telegram(img, BUS_BACK, progress(t, *T_ST1), "status: ON", trail=False)
    if T_OFF2[0] <= t < T_OFF2[1]:
        telegram(img, BUS, progress(t, *T_OFF2), "OFF (retry)", trail=False)
    if T_ST2[0] <= t < T_ST2[1]:
        telegram(img, BUS_BACK, progress(t, *T_ST2), "status: ON", trail=False)

    if t >= T_BAD1:
        label = "still ON (2)" if t >= T_BAD2 else "still ON"
        check_badge(img, (560, 470), False, scale=pp(t, T_BAD2 if t >= T_BAD2 else T_BAD1, 0.3), label=label)
    if stuck:
        burst(img, "STUCK!", (720, 250), radius=78, color=YELLOW, text_color=RED, scale=pp(t, T_STUCK, 0.3), rot=-0.2)

    phone_toast(img, "Bathroom heater\ndid NOT switch\noff!", (60, 190), scale=0.8 * pp(t, T_TOAST, 0.35))

    step = (progress(t, T_USED, T_USED + 0.3) + progress(t, T_BAD1, T_BAD1 + 0.3) + progress(t, T_TOAST, T_TOAST + 0.3))
    flow_strip(img, "500 Wh used", "status still ON", "retry + alert", step, mid_tag="VERIFY")
    panel_border(img)
    return img
