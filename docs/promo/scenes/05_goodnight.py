"""Scene 05: 23:30, the GOOD NIGHT button (the only manual press in the GIF).
One press -> telegram 1/1/9 = 1 -> knx-actions hub -> fans out to KNX "1/1/2 = OFF" (lamps)
AND WLED "nightlight 30min" (LED strip over the bed). Room goes dark, strip glows dim blue."""

from style import *

DURATION = 5.0

FLOOR_Y = 600
PX, PY = 330, 640              # person feet, facing left
SW_X, SW_Y = 202, 380          # good night switch
LAMPS = (780, 1000)
WIN = (1060, 120, 1240, 330)
HUB = (470, 110, 660, 230)
STRIP = (770, 1150, 452)       # x0, x1, y  (WLED strip on the wall above the bed)
DARK_WALL = lerp_color(WALL, NIGHT, 0.62)
DARK_FLOOR = lerp_color(FLOOR, NIGHT, 0.62)
WARM = (255, 170, 80)
NIGHTLIGHT = (120, 95, 255)

T_PRESS = 0.7
T_TG = (1.1, 2.1)              # 1/1/9 = 1      switch -> hub
T_KNX = (2.1, 3.05)            # 1/1/2 = OFF    hub -> lamps
T_WLED = (2.25, 3.2)           # nightlight     hub -> strip
T_OFF = (3.05, 3.45)           # lamps go dark
T_NL = (3.2, 3.7)              # strip -> nightlight

BUS_IN = [(SW_X, SW_Y - 50), (SW_X, 170), (HUB[0], 170)]
BUS_OUT = [((HUB[0] + HUB[2]) // 2, HUB[1]), ((HUB[0] + HUB[2]) // 2, 60), (LAMPS[1], 60)]
NET = [(HUB[2], 200), (960, 200), (960, STRIP[2] - 20)]


def _bed(img, dark):
    d = ImageDraw.Draw(img)
    c = lambda col: lerp_color(col, NIGHT, dark * 0.6)
    d.rectangle((1180, 410, 1236, 600), fill=c((150, 95, 60)), outline=INK, width=OUTLINE)       # headboard
    d.rectangle((740, 520, 1236, 600), fill=c((150, 95, 60)), outline=INK, width=OUTLINE)        # frame
    d.rounded_rectangle((750, 490, 1180, 545), radius=18, fill=c(WHITE), outline=INK, width=OUTLINE)  # mattress
    d.rounded_rectangle((1060, 462, 1172, 505), radius=20, fill=c(WHITE), outline=INK, width=OUTLINE)  # pillow
    d.rounded_rectangle((744, 482, 1040, 560), radius=16, fill=c(BLUE), outline=INK, width=OUTLINE)   # blanket


def frame(t: float) -> Image.Image:
    dark = progress(t, *T_OFF)
    img = canvas(lerp_color(WALL, DARK_WALL, dark))
    d = ImageDraw.Draw(img)
    d.rectangle((0, FLOOR_Y, W, H), fill=lerp_color(FLOOR, DARK_FLOOR, dark))
    d.line((0, FLOOR_Y, W, FLOOR_Y), fill=INK, width=OUTLINE)

    window(img, WIN, NIGHT, stars=True, moon=(1190, 280))
    _bed(img, dark)

    # lamps first: their cones blend over the room
    for x in LAMPS:
        lamp(img, x, 0, 1 - dark, scale=0.9)

    # WLED strip: warm -> dim blue nightlight that slowly fades
    nl = progress(t, *T_NL)
    col = lerp_color(WARM, NIGHTLIGHT, nl)
    level = lerp(0.85, 1.0, nl) - 0.4 * clamp((t - T_NL[1]) / (DURATION - T_NL[1]))  # nightlight: slow fade
    led_strip(img, STRIP[0], STRIP[1], STRIP[2], col, level, t)

    # wiring: KNX bus in, KNX bus out to lamps, dashed network to the WLED strip
    bus_line(img, BUS_IN, 1.0 if T_TG[0] <= t < T_TG[1] + 0.1 else 0.0)
    bus_line(img, BUS_OUT, 1.0 if T_KNX[0] <= t < T_KNX[1] + 0.1 else 0.0)
    net_line(img, NET, lerp_color(PURPLE, (190, 150, 255), 1.0 if T_WLED[0] <= t < T_WLED[1] + 0.1 else 0.0))

    look = -1.0 if t < T_TG[1] else (1.0 if t < T_OFF[1] else 0.0)
    hub_box(img, HUB, look=look, blink=4.3 <= t < 4.45)

    pressed = T_PRESS <= t < T_PRESS + 0.45
    wall_switch(img, SW_X, SW_Y, on=not pressed and t < T_OFF[0], glow=pressed)
    d = ImageDraw.Draw(img)
    d.text((SW_X - 52, SW_Y + 62), "GOOD NIGHT", font=font(22, "sfx"), fill=INK if dark < 0.5 else PAPER)

    # sleepy person in pyjamas, yawning
    arm = progress(t, 0.2, T_PRESS) * (1 - progress(t, 1.3, 1.7))
    sway = wobble(t, 6, 3)
    person(img, PX + sway, PY, shirt=PURPLE, pants=lerp_color(PURPLE, NIGHT, 0.5), facing=-1, arm=arm,
           eyes_closed=True, mouth="o" if t < 3.8 else "smile")
    d = ImageDraw.Draw(img)
    for yy in range(415, 520, 26):
        d.line((PX + sway - 36, yy, PX + sway + 36, yy), fill=lerp_color(PURPLE, WHITE, 0.45), width=6)
    if t < 3.8:
        yawn = 0.5 + 0.5 * math.sin(t * 3.5)
        mx, my = PX + sway - 10, PY - 300 + 27
        d.ellipse((mx - 10, my - 6 - 8 * yawn, mx + 10, my + 10 + 8 * yawn), fill=INK)
    else:
        for i in range(3):  # small zzz drifting up from the sleepy head
            ph = (t * 0.6 + i / 3) % 1.0
            d.text((390 + i * 30 + ph * 18, 310 - i * 30 - ph * 40), "Z", font=font(56 - i * 10, "sfx"),
                   fill=lerp_color(PAPER, DARK_WALL, clamp((ph - 0.6) / 0.4)))

    clock_badge(img, "23:30", (40, 36), bg=YELLOW)

    if T_PRESS <= t < T_TG[0]:
        burst(img, "CLICK!", (SW_X + 60, 250), radius=95, scale=pop(t, T_PRESS, 0.25), rot=0.2)

    # messages: in, then fan-out
    if t < T_TG[1]:
        telegram(img, BUS_IN, progress(t, *T_TG), "1/1/9 = 1")
    if T_KNX[0] <= t < T_KNX[1]:
        telegram(img, BUS_OUT, lerp(0.12, 1.0, progress(t, *T_KNX)), "1/1/2 = OFF")
    if T_WLED[0] <= t < T_WLED[1]:
        wled_msg(img, NET, lerp(0.22, 1.0, progress(t, *T_WLED)), "nightlight 30min")

    step = (1.0 if t >= T_PRESS else 0.0) + progress(t, T_KNX[0], T_KNX[0] + 0.25) + progress(t, 3.1, 3.4)
    flow_strip(img, "good night button", "1/1/9 = 1", "lights off + nightlight", step)

    panel_border(img)
    return img
