"""Scene 03: evening, the hallway button. CLICK -> lamp on, blinds down, rule card."""

from style import *

DURATION = 4.0

FLOOR_Y = 600
PX, PY = 880, 640            # person feet
SW_X, SW_Y = 1012, 380        # wall switch
LAMP_X = 560
WIN = (130, 150, 470, 440)
DUSK = lerp_color(ORANGE, PURPLE, 0.35)

T_PRESS = 0.85


def frame(t: float) -> Image.Image:
    lit = progress(t, T_PRESS + 0.1, T_PRESS + 0.4)
    blinds = progress(t, T_PRESS + 0.25, T_PRESS + 1.3)
    # dim room before the light comes on
    wall = lerp_color(lerp_color(WALL, NIGHT, 0.4), WALL, lit)
    floor = lerp_color(lerp_color(FLOOR, NIGHT, 0.4), FLOOR, lit)
    img = canvas(wall)
    d = ImageDraw.Draw(img)
    d.rectangle((0, FLOOR_Y, W, H), fill=floor)
    d.line((0, FLOOR_Y, W, FLOOR_Y), fill=INK, width=OUTLINE)
    # skirting board
    d.rectangle((0, FLOOR_Y - 22, W, FLOOR_Y), fill=lerp_color(wall, INK, 0.12), outline=INK, width=3)

    # lamp (drawn before the window so the light cone stays behind it)
    lamp(img, LAMP_X, 0, lit, scale=1.0)

    # dusk window with a low sun
    window(img, WIN, DUSK, blinds=blinds, sun=(300, 420))
    d = ImageDraw.Draw(img)
    if lit > 0.5:
        # little shine rays around the bulb
        for i in range(5):
            a = math.pi * (0.15 + 0.175 * i)
            r0, r1 = 42, 70 + wobble(t + i, 8, 14)
            cx, cy = LAMP_X, 139
            if True:
                d.line((cx + r0 * math.cos(a), cy + r0 * math.sin(a), cx + r1 * math.cos(a), cy + r1 * math.sin(a)), fill=INK, width=4)

    # switch (glows on press)
    pressed = T_PRESS <= t < T_PRESS + 0.5
    wall_switch(img, SW_X, SW_Y, on=t >= T_PRESS, glow=pressed)

    # person: reach, press, step back
    arm = progress(t, 0.25, T_PRESS) * (1 - progress(t, 1.7, 2.1))
    shake = wobble(t, 5, 60) if pressed else 0.0
    happy = t > 2.2
    bounce = -abs(math.sin((t - 2.2) * 9)) * 14 if happy and t < 3.3 else 0.0
    person(img, PX + shake, PY + bounce, shirt=BLUE, facing=1, arm=arm,
           mouth="o" if happy or pressed else "flat")

    # CLICK!
    bs = pop(t, T_PRESS, 0.3) if t < 1.75 else 0.0
    burst(img, "CLICK!", (1110, 220), radius=125, scale=bs, rot=t * 0.6)

    clock_badge(img, "19:02", (40, 36))

    # rule card slides in from the left, below the window
    rs = pop(t, 1.5, 0.35)
    slide = (1 - progress(t, 1.5, 1.85)) * -500
    rule_card(img, ["when: telegram 1/1/1 = on", "then: lights on, blinds down"], (60 + slide, 470), scale=rs)

    # happy reaction
    bubble(img, "Ooh, fancy!", (770, 200), (850, 300), size=40, scale=pop(t, 2.3, 0.35))

    panel_border(img)
    return img
