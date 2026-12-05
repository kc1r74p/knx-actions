"""Scene 02: nobody home. Left: the Wi-Fi list, both phones leave (presence from the LAN's ARP table).
Right: a burglar sneaks into the hallway, the KNX presence detector sends 8/1/1 = 1, knx-actions checks
"everyone away?" and pushes an alert to the phone. No router API, no cloud."""

from style import *  # noqa: F401,F403

DURATION = 5.8

GUTTER = 572
WIFI_BG = lerp_color(WALL, SKY_DAY, 0.35)
HALL = lerp_color(WALL, NIGHT, 0.55)
HALL_FLOOR = lerp_color(FLOOR, NIGHT, 0.5)
CEIL = 14
SENSOR_X = 860
HUB = (1080, 36, 1252, 146)
ROUTER = (120, 70)

T_LEAVE = (0.45, 0.95)        # anna, ben drop off the Wi-Fi
T_AWAY = 1.3
T_WALK = (1.5, 2.45)          # burglar sneaks in from the right
T_DETECT = 2.45
T_KNX = (2.65, 3.35)
T_IF = 3.5
T_TOAST = 4.0

KNX_PATH = [(SENSOR_X + 54, 70), (HUB[0] - 4, 70)]


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def router(img, x, y, t):
    d = ImageDraw.Draw(img)
    d.rectangle((x - 70 + 6, y + 6, x + 70 + 6, y + 44 + 6), fill=INK)
    d.rectangle((x - 70, y, x + 70, y + 44), fill=WHITE, outline=INK, width=OUTLINE)
    for k in range(4):
        d.ellipse((x - 50 + k * 22, y + 16, x - 38 + k * 22, y + 28), fill=GREEN if (int(t * 6) + k) % 3 else GREY, outline=INK, width=2)
    for sx in (-50, 50):
        d.line((x + sx, y, x + sx * 1.3, y - 46), fill=INK, width=8)
    d.text((x + 90, y + 4), "Wi-Fi", font=font(34, "sfx"), fill=INK)


def burglar(img, x, t, walking, surprised):
    s = 0.9
    person(img, x, 584, s, shirt=(52, 52, 60), pants=INK, facing=-1, walk=t * 9 if walking else 0.0,
           mouth="o" if surprised else "flat")
    d = ImageDraw.Draw(img)
    hx, hy = x, 584 - 300 * s
    for i in range(3):  # stripes on the shirt
        yy = 584 - 230 * s + i * 34 * s
        d.line((x - 38 * s, yy, x + 38 * s, yy), fill=(120, 120, 130), width=int(10 * s))
    # domino mask over the eyes
    fx = hx - 10 * s
    d.rounded_rectangle((hx - 50 * s, hy - 12 * s, hx + 50 * s, hy + 12 * s), radius=10, fill=INK)
    for ex in (-16, 16):
        d.ellipse((fx + ex * s - 9 * s, hy - 7 * s, fx + ex * s + 9 * s, hy + 7 * s), fill=WHITE)
        d.ellipse((fx + ex * s - 4 * s - 3 * s, hy - 3 * s, fx + ex * s + 4 * s - 3 * s, hy + 5 * s), fill=INK)


def frame(t: float) -> Image.Image:
    img = canvas(HALL)
    d = ImageDraw.Draw(img)

    # --- left: Wi-Fi panel ---
    d.rectangle((0, 0, GUTTER, 600), fill=WIFI_BG)
    halftone(img, WHITE, (0, 0, GUTTER, 600), spacing=26, radius=3, opacity=0.4)
    router(img, *ROUTER, t)
    homes = [1 - progress(t, T_LEAVE[0], T_LEAVE[0] + 0.25), 1 - progress(t, T_LEAVE[1], T_LEAVE[1] + 0.25)]
    phone_chip(img, 60, 190, "Anna", homes[0])
    phone_chip(img, 60, 310, "Ben", homes[1])
    if t >= T_AWAY:
        burst(img, "AWAY!", (300, 500), radius=86, color=YELLOW, text_color=RED, scale=pp(t, T_AWAY, 0.3), rot=-0.15)
    d = ImageDraw.Draw(img)

    # --- right: hallway ---
    d.rectangle((GUTTER, CEIL, W, CEIL + 16), fill=lerp_color(HALL, INK, 0.35))
    d.rectangle((GUTTER, 560, W, 600), fill=HALL_FLOOR, outline=INK, width=OUTLINE)
    # front door (open: the burglar came in through it)
    d.rectangle((1150, 250, 1262, 560), fill=lerp_color(NIGHT, INK, 0.3), outline=INK, width=OUTLINE)
    d.polygon([(1150, 250), (1110, 270), (1110, 560), (1150, 560)], fill=lerp_color(FLOOR, NIGHT, 0.3), outline=INK)

    bus_on = progress(t, T_KNX[0] - 0.2, T_KNX[0]) * (1 - 0.7 * progress(t, T_KNX[1], T_KNX[1] + 0.3))
    bus_line(img, KNX_PATH, active=bus_on)

    walking = T_WALK[0] <= t < T_WALK[1]
    bx = lerp(1330, 900, progress(t, *T_WALK))
    if t >= T_WALK[0]:
        burglar(img, bx, t, walking, t >= T_TOAST + 0.2)

    active = progress(t, T_DETECT, T_DETECT + 0.2) * (1 - progress(t, T_KNX[1], T_KNX[1] + 0.4))
    presence_sensor(img, SENSOR_X, CEIL + 16, active, t)
    if T_DETECT <= t < T_KNX[0] + 0.3:
        burst(img, "!", (SENSOR_X - 110, 110), radius=54, scale=pp(t, T_DETECT, 0.3), rot=0.2)

    look = -1.0 if T_KNX[0] < t < T_KNX[1] + 0.15 else (-0.5 if t >= T_IF else 0.0)
    hub_box(img, HUB, look=look, blink=T_KNX[1] + 0.05 < t < T_KNX[1] + 0.17)
    if t < T_KNX[1]:
        telegram(img, KNX_PATH, progress(t, *T_KNX), "8/1/1 = 1")
    check_badge(img, (650, 172), True, scale=pp(t, T_IF, 0.3), label="nobody home")

    # dim the left panel once the action moves right
    if t >= T_WALK[0]:
        left = Image.blend(img.crop((0, 0, GUTTER, 600)), Image.new("RGB", (GUTTER, 600), INK), 0.35 * progress(t, T_WALK[0], T_WALK[0] + 0.4))
        img.paste(left, (0, 0))
    d = ImageDraw.Draw(img)
    d.line((GUTTER, 0, GUTTER, 600), fill=INK, width=14)

    phone_toast(img, "Motion in the\nhallway, nobody\nis home!", (606, 236), scale=0.8 * pp(t, T_TOAST, 0.35))

    step = (progress(t, T_DETECT, T_DETECT + 0.3) + progress(t, T_IF, T_IF + 0.3) + progress(t, T_TOAST, T_TOAST + 0.3))
    flow_strip(img, "motion in hallway", "away: anna, ben", "push alert", step, mid_tag="IF")
    panel_border(img)
    return img
