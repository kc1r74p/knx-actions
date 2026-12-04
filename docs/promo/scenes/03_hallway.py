"""Scene 03: evening, the hallway button. CLICK -> telegram 1/1/1 = ON -> lamp on -> 'blinds DOWN' -> blinds roll down."""

from style import *

DURATION = 5.5

FLOOR_Y = 600
PX, PY = 880, 640             # person feet
SW_X, SW_Y = 1012, 380        # wall switch
LAMP_X = 560
WIN = (130, 150, 470, 440)
DUSK = lerp_color(ORANGE, PURPLE, 0.35)
BUS_Y = 56
ACT = (592, 30, 682, 84)      # small KNX actuator box on the ceiling, next to the lamp

T_PRESS = 0.8
T_TG1 = (1.3, 2.5)            # 1/1/1 = ON  switch -> actuator
T_LAMP = (2.5, 2.8)
T_TG2 = (2.75, 3.55)          # blinds DOWN  actuator -> window
T_BLINDS = (3.5, 4.1)
T_HAPPY = 4.15

BUS1 = [(SW_X, SW_Y), (SW_X, BUS_Y), (ACT[2], BUS_Y)]
BUS2 = [(ACT[0], BUS_Y), (300, BUS_Y), (300, WIN[1])]


def _actuator(img, active):
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = ACT
    d.rectangle((x0 + 5, y0 + 5, x1 + 5, y1 + 5), fill=INK)
    d.rectangle(ACT, fill=lerp_color(GREY, GREEN, active), outline=INK, width=5)
    f = font(26, "sfx")
    d.text((x0 + 22, y0 + 10), "KNX", font=f, fill=INK)


def frame(t: float) -> Image.Image:
    lit = progress(t, *T_LAMP)
    blinds = progress(t, *T_BLINDS)
    wall = lerp_color(lerp_color(WALL, NIGHT, 0.4), WALL, lit)
    floor = lerp_color(lerp_color(FLOOR, NIGHT, 0.4), FLOOR, lit)
    img = canvas(wall)
    d = ImageDraw.Draw(img)
    d.rectangle((0, FLOOR_Y, W, H), fill=floor)
    d.line((0, FLOOR_Y, W, FLOOR_Y), fill=INK, width=OUTLINE)
    d.rectangle((0, FLOOR_Y - 22, W, FLOOR_Y), fill=lerp_color(wall, INK, 0.12), outline=INK, width=3)

    # lamp first: its light cone blends over everything drawn before it
    lamp(img, LAMP_X, 0, lit)
    window(img, WIN, DUSK, blinds=blinds, sun=(300, 420))
    d = ImageDraw.Draw(img)
    if lit > 0.5:
        for i in range(5):
            a = math.pi * (0.15 + 0.175 * i)
            r0, r1 = 42, 70 + wobble(t + i, 8, 14)
            d.line((LAMP_X + r0 * math.cos(a), 139 + r0 * math.sin(a), LAMP_X + r1 * math.cos(a), 139 + r1 * math.sin(a)), fill=INK, width=4)

    # KNX bus: switch -> actuator -> window blinds
    in1 = T_TG1[0] <= t < T_TG1[1] + 0.15
    in2 = T_TG2[0] <= t < T_TG2[1] + 0.15
    bus_line(img, BUS1, 1.0 if in1 else 0.0)
    bus_line(img, BUS2, 1.0 if in2 else 0.0)
    _actuator(img, 1.0 if T_TG1[1] - 0.05 <= t < T_TG2[0] + 0.3 else 0.0)

    pressed = T_PRESS <= t < T_PRESS + 0.5
    wall_switch(img, SW_X, SW_Y, on=t >= T_PRESS, glow=pressed)

    # person: reach, press, step back; happy at the end
    arm = progress(t, 0.2, T_PRESS) * (1 - progress(t, 1.4, 1.8))
    shake = wobble(t, 5, 60) if pressed else 0.0
    happy = t > T_HAPPY
    bounce = -abs(math.sin((t - T_HAPPY) * 8)) * 12 if happy and t < T_HAPPY + 0.8 else 0.0
    person(img, PX + shake, PY + bounce, shirt=BLUE, facing=1, arm=arm, mouth="smile" if happy else "flat")

    clock_badge(img, "19:02", (40, 36))

    # CLICK! (WHEN) - gone before the telegram starts climbing
    if t < T_TG1[0]:
        burst(img, "CLICK!", (1120, 230), radius=120, scale=pop(t, T_PRESS, 0.3), rot=t * 0.6)

    # telegrams (the stars)
    # each telegram lingers briefly at its target, then disappears
    if t < T_TG1[1] + 0.2:
        telegram(img, BUS1, progress(t, *T_TG1), "1/1/1 = ON")
    if t < T_TG2[1] + 0.2:
        telegram(img, BUS2, progress(t, *T_TG2), "blinds DOWN")

    bubble(img, "Ooh, fancy!", (760, 230), (850, 320), size=40, scale=pop(t, T_HAPPY, 0.35))

    step = (1.0 if t >= T_PRESS else 0.0) + (1.0 if t >= T_TG1[0] else 0.0) + (1.0 if t >= T_LAMP[0] else 0.0)
    flow_strip(img, "button 1/1/1", "1/1/1 = ON", "lights on + blinds down", step)

    panel_border(img)
    return img
