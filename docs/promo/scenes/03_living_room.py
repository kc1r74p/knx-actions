"""Scene 03: living room in the evening. Nobody presses anything: a ceiling KNX presence sensor sees the
person walk in, its telegram 6/1/1 = 1 reaches knx-actions, which sends a WLED command over the network and
the LED strip under the TV shelf fades in warm. One beat at a time."""

from style import *  # noqa: F401,F403

DURATION = 5.5

# beats
T_WALK = (0.0, 1.05)        # person walks in from the left
T_DETECT = 1.05             # WHEN: presence detected
T_KNX = (1.5, 2.6)          # telegram sensor -> knx-actions
T_WLED = (2.75, 3.75)       # WLED command knx-actions -> LED strip
T_LED = (3.75, 4.4)         # THEN: strip fades in warm
T_BUBBLE = 4.5

CEIL = 14
SENSOR_X = 600
HUB = (1050, 40, 1230, 150)
WIN = (70, 110, 300, 330)
SHELF = (700, 228, 1120, 250)
STRIP = (740, 1080, 262)    # x0, x1, y
TV = (790, 300, 1030, 450)

KNX_PATH = [(SENSOR_X + 54, 74), (HUB[0] - 4, 74)]
WLED_PATH = [(HUB[0] + 70, HUB[3] + 4), (HUB[0] + 70, 196), (STRIP[0] + 170, 196), (STRIP[0] + 170, 244)]

DARK_WALL = lerp_color(WALL, NIGHT, 0.78)
WARM_WALL = lerp_color(lerp_color(WALL, NIGHT, 0.7), ORANGE, 0.3)
DARK_FLOOR = lerp_color(FLOOR, NIGHT, 0.65)


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def overlay(img, color, alpha):
    if alpha <= 0.01:
        return
    over = Image.new("RGBA", img.size, (*color, int(255 * alpha)))
    img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))


def sofa(img, x0, x1, base, glow):
    d = ImageDraw.Draw(img)
    c = lerp_color(lerp_color(RED, NIGHT, 0.55), RED, glow * 0.5)
    dk = lerp_color(c, INK, 0.3)
    d.rounded_rectangle((x0, base - 170, x1, base - 60), radius=26, fill=dk, outline=INK, width=OUTLINE)   # back
    d.rounded_rectangle((x0 - 20, base - 90, x1 + 20, base - 20), radius=18, fill=c, outline=INK, width=OUTLINE)  # seat
    for x in (x0 - 30, x1 - 10):
        d.rounded_rectangle((x, base - 130, x + 40, base - 20), radius=16, fill=c, outline=INK, width=OUTLINE)  # arms
    for x in (x0, x1 - 16):
        d.rectangle((x, base - 22, x + 16, base), fill=INK)


def tv_wall(img, glow):
    d = ImageDraw.Draw(img)
    wood = lerp_color(DARK_FLOOR, FLOOR, glow * 0.6)
    d.rectangle((SHELF[0] + 7, SHELF[1] + 7, SHELF[2] + 7, SHELF[3] + 7), fill=INK)
    d.rectangle(SHELF, fill=wood, outline=INK, width=OUTLINE)
    # low TV cabinet
    d.rectangle((760, 470, 1070, 560), fill=wood, outline=INK, width=OUTLINE)
    d.line((915, 470, 915, 560), fill=INK, width=4)
    # TV (off)
    x0, y0, x1, y1 = TV
    d.rectangle((900, y1, 920, 472), fill=INK)
    d.rectangle((x0 + 8, y0 + 8, x1 + 8, y1 + 8), fill=INK)
    d.rectangle(TV, fill=(40, 44, 54), outline=INK, width=OUTLINE)
    d.line((x0 + 30, y0 + 24, x0 + 80, y0 + 24), fill=lerp_color((70, 76, 90), ORANGE, glow * 0.6), width=5)


def frame(t: float) -> Image.Image:
    glow = progress(t, *T_LED)
    wall = lerp_color(DARK_WALL, WARM_WALL, glow)
    img = canvas(wall)
    d = ImageDraw.Draw(img)

    # room
    d.rectangle((0, CEIL, W, CEIL + 16), fill=lerp_color(wall, INK, 0.35))
    d.rectangle((0, 560, W, 600), fill=lerp_color(DARK_FLOOR, FLOOR, glow * 0.5), outline=INK, width=OUTLINE)
    window(img, WIN, lerp_color(NIGHT, INK, 0.25), stars=True, moon=(240, 170))
    sofa(img, 110, 380, 560, glow)
    tv_wall(img, glow)

    # cables / links (drawn before devices)
    bus_on = progress(t, T_KNX[0] - 0.2, T_KNX[0]) * (1 - 0.7 * progress(t, T_KNX[1], T_KNX[1] + 0.3))
    bus_line(img, KNX_PATH, active=bus_on)
    link = progress(t, T_WLED[0] - 0.2, T_WLED[0]) * (1 - 0.6 * progress(t, T_LED[0], T_LED[0] + 0.4))
    net_line(img, WLED_PATH, lerp_color(lerp_color(wall, INK, 0.3), PURPLE, 0.35 + 0.65 * link))

    # person walks in and stops under the sensor
    wp = progress(t, *T_WALK)
    px = lerp(-70, 470, clamp((t - T_WALK[0]) / (T_WALK[1] - T_WALK[0])) * 0.25 + wp * 0.75)
    walking = t < T_WALK[1]
    happy = t >= T_LED[0] + 0.2
    person(img, px, 580, 0.95, shirt=BLUE, walk=t * 10 if walking else 0.0,
           mouth="smile" if happy or t < T_DETECT else "o")

    # darkness over the room until the LEDs come on
    overlay(img, NIGHT, 0.32 - 0.14 * glow)
    if glow > 0.01:  # warm pool of light spreading from the strip
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        od = ImageDraw.Draw(over)
        cx, cy = (STRIP[0] + STRIP[1]) / 2, STRIP[2] + 60
        for k in range(12):  # many faint rings = soft falloff
            f = 1 - k / 12
            rx, ry = 220 + 520 * f, 120 + 300 * f
            od.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=(*lerp_color(ORANGE, YELLOW, 0.3), int(255 * 0.06 * glow)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))

    # LED strip under the shelf (WLED)
    led_strip(img, STRIP[0], STRIP[1], STRIP[2], lerp_color(ORANGE, YELLOW, 0.35), glow, t)

    # presence sensor on the ceiling
    active = progress(t, T_DETECT, T_DETECT + 0.2) * (1 - progress(t, T_KNX[1], T_KNX[1] + 0.4))
    presence_sensor(img, SENSOR_X, CEIL + 16, active, t)
    if T_DETECT <= t < T_KNX[0] + 0.3:
        burst(img, "!", (SENSOR_X - 120, 110), radius=56, color=YELLOW, text_color=RED,
              scale=pp(t, T_DETECT, 0.3), rot=0.2)

    # knx-actions box: looks at the sensor while the telegram arrives, then toward the strip
    look = 0.0
    if T_KNX[0] < t < T_KNX[1] + 0.15:
        look = -1.0
    elif T_WLED[0] - 0.1 < t < T_LED[1]:
        look = -0.6
    blink = T_KNX[1] + 0.05 < t < T_KNX[1] + 0.17
    hub_box(img, HUB, look=look, blink=blink)

    # messages (vanish on arrival)
    if t < T_KNX[1]:
        telegram(img, KNX_PATH, progress(t, *T_KNX), "6/1/1 = 1")
    if t < T_WLED[1]:
        wled_msg(img, WLED_PATH, progress(t, *T_WLED), "on, warm, 60%")

    bubble(img, "Cozy!", (300, 190), (450, 270), size=40, scale=pp(t, T_BUBBLE, 0.35))

    step = (progress(t, T_DETECT, T_DETECT + 0.3) + progress(t, T_KNX[0], T_KNX[0] + 0.3)
            + progress(t, T_LED[0], T_LED[0] + 0.3))
    flow_strip(img, "presence detected", "6/1/1 = 1", "WLED warm glow", step)
    panel_border(img)
    return img
