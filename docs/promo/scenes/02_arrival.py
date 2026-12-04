"""02 - Arrival at sunset: person walks home, garden lights switch on by themselves (sunset-30m rule)."""

from style import *

DURATION = 3.5

GROUND_Y = 610
GRASS = lerp_color(GREEN, NIGHT, 0.45)
GRASS_DARK = lerp_color(GREEN, NIGHT, 0.65)
PATH = lerp_color(FLOOR, ORANGE, 0.4)
BANDS = [PURPLE, lerp_color(PURPLE, RED, 0.5), RED, lerp_color(RED, ORANGE, 0.5), ORANGE, lerp_color(ORANGE, YELLOW, 0.6)]
LAMPS = [(250, 1.20), (470, 1.32), (690, 1.44)]   # x, switch-on time
LAMP_TOP = 470


def sky(img, t):
    d = ImageDraw.Draw(img)
    bh = GROUND_Y / len(BANDS)
    for i, c in enumerate(BANDS):
        d.rectangle((0, int(i * bh), W, int((i + 1) * bh) + 1), fill=c)
    # sun sinking behind the hills
    sx, sy = 560, 520 + t * 12
    d.ellipse((sx - 95, sy - 95, sx + 95, sy + 95), fill=YELLOW, outline=INK, width=OUTLINE)
    # a couple of cartoon clouds
    for cx, cy, k in ((470 + t * 14, 280, 0.9), (150 - t * 8, 320, 0.7)):
        col = lerp_color(PURPLE, ORANGE, 0.7)
        for dx, dy, r in ((-60, 10, 40), (0, -5, 55), (60, 10, 40)):
            d.ellipse((cx + dx * k - r * k, cy + dy * k - r * k, cx + dx * k + r * k, cy + dy * k + r * k), fill=col)
        d.rectangle((cx - 100 * k, cy + 10 * k, cx + 100 * k, cy + 50 * k), fill=col)
    # rolling hills + ground
    d.ellipse((-300, GROUND_Y - 90, 700, GROUND_Y + 300), fill=GRASS_DARK, outline=INK, width=OUTLINE)
    d.rectangle((0, GROUND_Y, W, H), fill=GRASS)
    d.line((0, GROUND_Y, W, GROUND_Y), fill=INK, width=OUTLINE)


def house(img, lit):
    d = ImageDraw.Draw(img)
    x0, x1, y0 = 820, 1200, 330
    d.rectangle((x0 + 8, y0 + 8, x1 + 8, GROUND_Y), fill=INK)
    d.rectangle((x0, y0, x1, GROUND_Y), fill=WALL, outline=INK, width=OUTLINE)
    # chimney + roof
    d.rectangle((1110, 190, 1160, 290), fill=RED, outline=INK, width=OUTLINE)
    d.polygon([(x0 - 40, y0 + 4), ((x0 + x1) / 2, 170), (x1 + 40, y0 + 4)], fill=RED, outline=INK, width=OUTLINE)
    # windows (warm when the house is "awake")
    inside = lerp_color(NIGHT, YELLOW, lit)
    window(img, (850, 370, 960, 460), inside)
    window(img, (1080, 370, 1190, 460), inside)
    # door
    d.rectangle((975, 430, 1065, GROUND_Y), fill=BLUE, outline=INK, width=OUTLINE)
    d.ellipse((1045, 515, 1059, 529), fill=YELLOW, outline=INK, width=3)
    # door lamp
    d.ellipse((1005, 395, 1035, 420), fill=lerp_color(GREY, YELLOW, lit), outline=INK, width=4)
    # path to door
    d.polygon([(975, GROUND_Y), (1065, GROUND_Y), (1110, H), (930, H)], fill=PATH, outline=INK, width=4)


def garden_lamp(img, x, on, t):
    d = ImageDraw.Draw(img)
    if on > 0.01:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        od = ImageDraw.Draw(over)
        r = 90 + 6 * math.sin(t * 6 + x)
        od.ellipse((x - r, LAMP_TOP - r, x + r, LAMP_TOP + r), fill=(*YELLOW, int(110 * on)))
        od.ellipse((x - 110, GROUND_Y + 30, x + 110, GROUND_Y + 80), fill=(*YELLOW, int(150 * on)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
        d = ImageDraw.Draw(img)
    d.rectangle((x - 8, LAMP_TOP + 20, x + 8, GROUND_Y + 50), fill=INK)
    d.rectangle((x - 22, GROUND_Y + 40, x + 22, GROUND_Y + 56), fill=INK)
    d.ellipse((x - 30, LAMP_TOP - 30, x + 30, LAMP_TOP + 30), fill=lerp_color(GREY, YELLOW, on), outline=INK, width=OUTLINE)
    d.chord((x - 36, LAMP_TOP - 44, x + 36, LAMP_TOP - 6), 180, 360, fill=INK)


def sburst(img, *a, scale=1.0, **k):
    """burst() that skips tiny scales (style.burst crashes with font size 0 for scale < ~0.03)."""
    if scale >= 0.08:
        burst(img, *a, scale=scale, **k)


def sbubble(img, *a, scale=1.0, **k):
    if scale >= 0.08:
        bubble(img, *a, scale=scale, **k)


def frame(t: float) -> Image.Image:
    img = canvas(PAPER)
    sky(img, t)
    lit = progress(t, 1.2, 1.6)
    house(img, lit)

    for x, ton in LAMPS:
        garden_lamp(img, x, progress(t, ton, ton + 0.12), t)

    # person walks in from the left, stops at the door step
    wp = clamp(t / 2.8)
    px = lerp(-90, 900, wp)
    walking = t < 2.8
    walk = t * 11 if walking else 0.0
    bob = abs(math.sin(walk)) * -6 if walking else 0
    surprised = 1.25 < t < 1.9
    person(img, px, 680 + bob, scale=0.85, shirt=BLUE, facing=1, walk=walk,
           arm=0.9 if t > 2.85 else 0.0, mouth="o" if surprised else "smile")

    # POP! bursts on each lamp
    for i, (x, ton) in enumerate(LAMPS):
        if ton <= t < ton + 0.6:
            sburst(img, "POP!", (x + 20, LAMP_TOP - 95), radius=78, color=WHITE, text_color=RED,
                  scale=pop(t, ton, 0.3), spikes=11, rot=i * 0.4)

    # time badge + narration caption
    clock_badge(img, "18:47", (40 + wobble(t, 1.5, 7), 36))
    cp = pop(t, 1.25, 0.3)
    if cp > 0:
        caption(img, "18:47 — sunset-30m: garden lights ON", (40, lerp(-140, 132, min(1.0, cp))), size=32)

    # rule card slides in from the right
    rp = progress(t, 1.55, 1.85)
    if rp > 0:
        rule_card(img, ["when: schedule sunset-30m", "then: write 1/1/2 = true"], (lerp(W + 20, 800, rp), 36))

    # "Home!" bubble
    bs = pop(t, 2.75, 0.3)
    sbubble(img, "Home!", (px - 150, 300), (px - 50, 380), size=46, scale=bs)

    panel_border(img)
    return img
