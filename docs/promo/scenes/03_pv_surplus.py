"""Scene 03: PV surplus. The sun climbs, the inverter's AC power (read via SunSpec / Modbus TCP) passes 3.5 kW and
holds for 5 minutes (timer ring), knx-actions switches the heating rod on over KNX, then checks the actuator's status
object: verified. Heavy loads only on a stable surplus, and only confirmed."""

from style import *  # noqa: F401,F403

DURATION = 5.5

SPLIT = 610
SKY = SKY_DAY
ROOM = lerp_color(WALL, GREY, 0.25)
SUN = (110, 105)
RING = (330, 105)
INV = (330, 410, 548, 560)
HUB = (700, 40, 880, 150)
ACT = (712, 330, 888, 450)
TANK = (1010, 170, 1220, 572)

NET_PATH = [(INV[2], 480), (650, 480), (650, 95), (HUB[0] - 4, 95)]
KNX_DOWN = [(790, HUB[3] + 4), (790, ACT[1] - 4)]
KNX_UP = list(reversed(KNX_DOWN))
CABLE = [(ACT[2], 420), (960, 420), (960, 470), (TANK[0], 470)]

T_SUN = (0.0, 1.0)
T_READ = (1.0, 1.7)
T_HOLD = (1.7, 2.7)
T_KNX = (2.8, 3.4)
T_HEAT = (3.4, 4.0)
T_STATUS = (3.6, 4.15)
T_OK = 4.2
T_FREE = 4.6


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def sun(img, x, y, t, level):
    d = ImageDraw.Draw(img)
    r = 52
    for k in range(12):
        a = k * math.pi / 6 + t * 0.6
        r0, r1 = r + 12, r + 30 + 10 * level + 6 * math.sin(t * 6 + k)
        d.line((x + r0 * math.cos(a), y + r0 * math.sin(a), x + r1 * math.cos(a), y + r1 * math.sin(a)), fill=lerp_color(ORANGE, YELLOW, level), width=8)
    d.ellipse((x - r, y - r, x + r, y + r), fill=lerp_color(ORANGE, YELLOW, level), outline=INK, width=OUTLINE)


def house(img, level, t):
    d = ImageDraw.Draw(img)
    d.rectangle((14, 560, SPLIT, 600), fill=lerp_color(GREEN, INK, 0.25), outline=INK, width=OUTLINE)  # lawn
    d.rectangle((60, 380, 570, 562), fill=WALL, outline=INK, width=OUTLINE)
    roof = [(20, 384), (300, 228), (590, 384)]
    d.polygon(roof, fill=RED, outline=INK, width=OUTLINE)
    # PV panels on the left slope (inside the roof): u along the eave, v from the slope line down to the base
    def at(u, v):
        x = lerp(20, 300, u)
        ys = lerp(384, 228, u)
        return (x, lerp(ys + 6, 378, v))
    for row in range(2):
        for col in range(3):
            u0, u1 = 0.30 + col * 0.22, 0.30 + col * 0.22 + 0.19
            v0, v1 = 0.08 + row * 0.46, 0.08 + row * 0.46 + 0.38
            glint = 0.5 + 0.5 * math.sin(t * 3 - col - row)
            d.polygon([at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)],
                      fill=lerp_color((30, 60, 120), (90, 150, 230), level * glint * 0.7), outline=INK, width=4)
    d.rectangle((110, 440, 200, 562), fill=lerp_color(FLOOR, INK, 0.2), outline=INK, width=OUTLINE)  # door


def frame(t: float) -> Image.Image:
    img = canvas(ROOM)
    d = ImageDraw.Draw(img)
    level = progress(t, *T_SUN)

    # --- outdoor ---
    d.rectangle((0, 0, SPLIT, 600), fill=lerp_color(lerp_color(SKY, ORANGE, 0.25), SKY, level))
    sun(img, SUN[0], lerp(150, SUN[1], level), t, level)
    house(img, level, t)
    kw = lerp(0.6, 4.2, progress(t, 0.1, 1.0))
    inverter(img, INV, f"{kw:.1f} kW", sun=level)

    # --- utility room ---
    d = ImageDraw.Draw(img)
    d.rectangle((SPLIT, 572, W, 600), fill=lerp_color(FLOOR, GREY, 0.4), outline=INK, width=OUTLINE)
    heat = progress(t, *T_HEAT)
    power_line(img, CABLE, heat)
    water_tank(img, TANK, heat)

    read = progress(t, T_READ[0] - 0.2, T_READ[0]) * (1 - 0.6 * progress(t, T_READ[1], T_READ[1] + 0.3))
    net_line(img, NET_PATH, lerp_color(lerp_color(ROOM, INK, 0.3), ORANGE, 0.3 + 0.7 * read))
    bus_on = max(progress(t, T_KNX[0] - 0.2, T_KNX[0]) * (1 - progress(t, T_KNX[1], T_KNX[1] + 0.2)),
                 progress(t, T_STATUS[0], T_STATUS[0] + 0.1) * (1 - progress(t, T_STATUS[1], T_STATUS[1] + 0.3)))
    bus_line(img, KNX_DOWN, active=bus_on)
    actuator(img, ACT, "7/3/1 rod", on=heat > 0.5)

    look = -1.0 if T_READ[0] < t < T_READ[1] + 0.2 else 0.0
    hub_box(img, HUB, look=look, blink=T_HOLD[1] - 0.1 < t < T_HOLD[1] + 0.02)

    # timer ring: the surplus has to hold 5 minutes (time-lapse)
    if t >= T_HOLD[0] - 0.1:
        hold = progress(t, *T_HOLD)
        left = 5 - int(hold * 5 + 1e-6)
        timer_ring(img, RING, hold, "held!" if hold >= 1 else f"{left}:00", sub="> 3.5 kW for 5 min", color=YELLOW)

    if T_READ[0] <= t < T_READ[1]:
        modbus_msg(img, NET_PATH, progress(t, *T_READ), "W = 4200")
    if T_KNX[0] <= t < T_KNX[1]:
        telegram(img, KNX_DOWN, progress(t, *T_KNX), "7/3/1 = ON", trail=False)
    if T_STATUS[0] <= t < T_STATUS[1]:
        telegram(img, KNX_UP, progress(t, *T_STATUS), "status ON", trail=False)
    if T_HEAT[0] <= t < T_HEAT[0] + 0.6:
        burst(img, "ZZZT!", (TANK[0] + 40, TANK[3] - 150), radius=70, color=YELLOW, text_color=RED, scale=pp(t, T_HEAT[0], 0.3), rot=0.25)
    check_badge(img, (760, 512), True, scale=pp(t, T_OK, 0.3), label="verified")

    d = ImageDraw.Draw(img)
    d.line((SPLIT, 0, SPLIT, 600), fill=INK, width=14)
    if t >= T_FREE:
        caption(img, "Free hot water.", (lerp(1300, 1000, pop(t, T_FREE, 0.35)), 100), bg=YELLOW, size=30, pad=12)

    step = (progress(t, T_HOLD[1], T_HOLD[1] + 0.3) + progress(t, T_HOLD[1] + 0.15, T_HOLD[1] + 0.45)
            + progress(t, T_OK, T_OK + 0.3))
    flow_strip(img, "PV > 3.5 kW, 5 min", "grid up", "rod on + verify", step, mid_tag="IF")
    panel_border(img)
    return img
