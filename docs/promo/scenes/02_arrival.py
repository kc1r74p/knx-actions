"""02 - Arrival at sunset: the schedule trigger (sunset-30m) sends 1/1/2 = ON over the KNX bus,
the garden lights switch on, the person walks home.

Beats:
  0.0-0.8  establish: sunset sky, house, person walks in and stops to watch
  0.8-1.4  WHEN: clock badge 18:47 + "sunset-30m" chip pop, sun pulses
  1.4-2.6  KNX:  telegram "1/1/2 = ON" travels from the KNX actuator on the house to the garden lamps
  2.6-3.0  THEN: lamps switch on one after another (POP!)
  3.0-4.5  hold; person walks to the door, "Home!" near the end
"""

from style import *

DURATION = 4.5

GROUND_Y = 500
BUS_Y = 556
GRASS = lerp_color(GREEN, NIGHT, 0.45)
GRASS_DARK = lerp_color(GREEN, NIGHT, 0.65)
PATH = lerp_color(FLOOR, ORANGE, 0.4)
BANDS = [PURPLE, lerp_color(PURPLE, RED, 0.5), RED, lerp_color(RED, ORANGE, 0.5), ORANGE, lerp_color(ORANGE, YELLOW, 0.6)]
LAMPS = [(290, 2.60), (500, 2.75), (710, 2.90)]   # x, switch-on time (in the telegram's direction... back to the house)
LAMP_TOP = 360
SUN = (560, 420)
BOX = (905, 440)                                   # KNX actuator on the house wall
BUS = [(BOX[0], BOX[1] + 30), (BOX[0], BUS_Y), (LAMPS[0][0], BUS_Y)]

T_WHEN, T_KNX0, T_KNX1, T_THEN = 0.8, 1.4, 2.6, 2.6


def sky(img, t):
    d = ImageDraw.Draw(img)
    dusk = 0.1 + 0.5 * progress(t, 2.2, 3.0)   # gets darker right as the lights switch on
    bh = GROUND_Y / len(BANDS)
    for i, c in enumerate(BANDS):
        d.rectangle((0, int(i * bh), W, int((i + 1) * bh) + 1), fill=lerp_color(c, NIGHT, dusk))
    # sun sinking behind the hills; pulses when the schedule fires
    sx, sy = SUN[0], SUN[1] + t * 8
    pulse = clamp((t - T_WHEN) / 0.6) if t >= T_WHEN else 1.0
    if pulse < 1:
        r = 100 + 90 * pulse
        d.ellipse((sx - r, sy - r, sx + r, sy + r), outline=lerp_color(YELLOW, ORANGE, pulse), width=int(14 * (1 - pulse)) + 2)
    d.ellipse((sx - 90, sy - 90, sx + 90, sy + 90), fill=YELLOW, outline=INK, width=OUTLINE)
    # a couple of slow cartoon clouds
    col = lerp_color(lerp_color(PURPLE, ORANGE, 0.7), NIGHT, dusk)
    for cx, cy, k in ((400 + t * 8, 200, 0.9), (150 - t * 5, 250, 0.7)):
        for dx, dy, r in ((-60, 10, 40), (0, -5, 55), (60, 10, 40)):
            d.ellipse((cx + dx * k - r * k, cy + dy * k - r * k, cx + dx * k + r * k, cy + dy * k + r * k), fill=col)
        d.rectangle((cx - 100 * k, cy + 10 * k, cx + 100 * k, cy + 50 * k), fill=col)
    # rolling hill + ground
    d.ellipse((-300, GROUND_Y - 80, 760, GROUND_Y + 300), fill=lerp_color(GRASS_DARK, NIGHT, dusk), outline=INK, width=OUTLINE)
    d.rectangle((0, GROUND_Y, W, H), fill=lerp_color(GRASS, NIGHT, dusk * 0.7))
    d.line((0, GROUND_Y, W, GROUND_Y), fill=INK, width=OUTLINE)


def house(img):
    d = ImageDraw.Draw(img)
    x0, x1, y0 = 840, 1210, 250
    d.rectangle((x0 + 8, y0 + 8, x1 + 8, GROUND_Y), fill=INK)
    d.rectangle((x0, y0, x1, GROUND_Y), fill=WALL, outline=INK, width=OUTLINE)
    d.rectangle((1120, 110, 1165, 210), fill=RED, outline=INK, width=OUTLINE)
    d.polygon([(x0 - 40, y0 + 4), ((x0 + x1) / 2, 100), (x1 + 40, y0 + 4)], fill=RED, outline=INK, width=OUTLINE)
    window(img, (870, 285, 960, 360), NIGHT)
    window(img, (1100, 285, 1190, 360), NIGHT)
    d.rectangle((990, 340, 1075, GROUND_Y), fill=BLUE, outline=INK, width=OUTLINE)
    d.ellipse((1055, 420, 1067, 432), fill=YELLOW, outline=INK, width=3)
    d.polygon([(990, GROUND_Y), (1075, GROUND_Y), (1120, 598), (945, 598)], fill=PATH, outline=INK, width=4)


def knx_box(img, active):
    """Small KNX switch actuator on the house wall."""
    d = ImageDraw.Draw(img)
    x, y = BOX
    d.rectangle((x - 44 + 6, y - 34 + 6, x + 44 + 6, y + 34 + 6), fill=INK)
    d.rectangle((x - 44, y - 34, x + 44, y + 34), fill=lerp_color(WHITE, GREEN, active), outline=INK, width=OUTLINE)
    f = font(30, "sfx")
    w = f.getlength("KNX")
    d.text((x - w / 2, y - 22), "KNX", font=f, fill=INK)


def garden_lamp(img, x, on, t):
    d = ImageDraw.Draw(img)
    if on > 0.01:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        od = ImageDraw.Draw(over)
        r = 95 + 5 * math.sin(t * 5 + x)
        od.ellipse((x - r, LAMP_TOP - r, x + r, LAMP_TOP + r), fill=(*YELLOW, int(120 * on)))
        od.ellipse((x - 120, BUS_Y - 40, x + 120, BUS_Y + 10), fill=(*YELLOW, int(140 * on)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
        d = ImageDraw.Draw(img)
    d.rectangle((x - 8, LAMP_TOP + 20, x + 8, BUS_Y), fill=INK)
    d.ellipse((x - 34, LAMP_TOP - 34, x + 34, LAMP_TOP + 34), fill=lerp_color(GREY, YELLOW, on), outline=INK, width=OUTLINE)
    d.chord((x - 40, LAMP_TOP - 50, x + 40, LAMP_TOP - 8), 180, 360, fill=INK)


def sunset_chip(img, xy, scale):
    """Yellow pill: small sun icon + 'sunset-30m'."""
    if scale <= 0.01:
        return
    d = ImageDraw.Draw(img)
    f = font(int(38 * scale), "comic")
    txt = "sunset-30m"
    w = f.getlength(txt)
    x, y = xy
    hgt = 74 * scale
    r = 20 * scale
    x1 = x + 30 * scale + 2 * r + 14 * scale + w + 26 * scale
    d.rounded_rectangle((x + 6, y + 6, x1 + 6, y + hgt + 6), radius=hgt / 2, fill=INK)
    d.rounded_rectangle((x, y, x1, y + hgt), radius=hgt / 2, fill=YELLOW, outline=INK, width=OUTLINE)
    sx, sy = x + 24 * scale + r, y + hgt / 2
    for i in range(8):
        a = i * math.pi / 4
        d.line((sx + r * 1.2 * math.cos(a), sy + r * 1.2 * math.sin(a), sx + r * 1.65 * math.cos(a), sy + r * 1.65 * math.sin(a)), fill=INK, width=max(1, int(4 * scale)))
    d.ellipse((sx - r, sy - r, sx + r, sy + r), fill=ORANGE, outline=INK, width=max(1, int(4 * scale)))
    d.text((sx + r + 22 * scale, y + 8 * scale), txt, font=f, fill=INK)


def frame(t: float) -> Image.Image:
    img = canvas(PAPER)
    sky(img, t)
    house(img)

    knx_on = progress(t, T_KNX0 - 0.15, T_KNX0 + 0.1) if t < T_KNX1 + 0.2 else 1 - progress(t, T_KNX1 + 0.2, T_KNX1 + 0.6)
    for x, ton in LAMPS:
        garden_lamp(img, x, progress(t, ton, ton + 0.12), t)
    bus_line(img, BUS, active=knx_on)   # lamp posts stand on the bus cable
    knx_box(img, knx_on)

    # person: walks in (0-0.8), stops and watches, walks to the door after the lights are on (3.0-4.1)
    if t < 0.8:
        px, walking = lerp(-90, 110, clamp(t / 0.8)), True
    elif t < 3.0:
        px, walking = 110, False
    else:
        px, walking = lerp(110, 1030, progress(t, 3.0, 4.1)), t < 4.05
    walk = t * 11 if walking else 0.0
    bob = abs(math.sin(walk)) * -6 if walking else 0
    watching = 2.6 < t < 3.0
    person(img, px, 585 + bob, scale=0.8, shirt=BLUE, facing=1, walk=walk,
           arm=0.9 if t > 4.1 else 0.0, mouth="o" if watching else "smile")

    # the telegram (the star) - drawn above everything in the scene
    telegram(img, BUS, progress(t, T_KNX0, T_KNX1) if t < T_KNX1 + 0.05 else 1.01, "1/1/2 = ON")

    # POP! on each lamp as it switches on
    for i, (x, ton) in enumerate(LAMPS):
        if ton <= t < ton + 0.5:
            burst(img, "POP!", (x + 10, LAMP_TOP - 110), radius=72, color=WHITE, text_color=RED,
                  scale=pop(t, ton, 0.25), spikes=11, rot=i * 0.4)

    # WHEN: clock + sunset chip slide down from the top
    wp = progress(t, T_WHEN, T_WHEN + 0.25)
    if wp > 0:
        clock_badge(img, "18:47", (40, lerp(-120, 36, wp)))
        sunset_chip(img, (240, 40), pop(t, T_WHEN + 0.15, 0.35))

    # "Home!" near the end, after the action
    bubble(img, "Home!", (px - 170, 230), (px - 50, 300), size=44, scale=pop(t, 3.9, 0.3))

    step = progress(t, T_WHEN, T_WHEN + 0.3) + progress(t, T_KNX0, T_KNX0 + 0.3) + progress(t, T_THEN, T_THEN + 0.3)
    flow_strip(img, "sunset-30m", "1/1/2 = ON", "garden lights on", step)

    panel_border(img)
    return img
