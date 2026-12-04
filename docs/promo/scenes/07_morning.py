"""Scene 07: morning. WHEN sunrise+15m -> KNX telegram 3/1/1 = UP raises the blinds, THEN an MQTT
message switches the coffee machine on. Sequential beats, one thing at a time; person wakes up amazed."""

from style import *  # noqa: F401,F403
from style import _face, _poly_point, _text_size

DURATION = 5.5

GUTTER = 790                       # split panel: bedroom left, kitchen right
WIN = (70, 200, 350, 420)
MOTOR = (56, 168, 364, 202)        # blinds motor housing above the window
COFFEE = lerp_color(FLOOR, INK, 0.55)
KITCHEN_WALL = lerp_color(WALL, SKY_DAY, 0.35)
HUB = (700, 40, 880, 150)          # knx-actions box straddling the gutter

# beats
T_SUN = 0.8                        # WHEN: sunrise+15m
T_KNX = (1.3, 2.4)                 # telegram travels to the blinds
T_BLINDS = (2.4, 3.0)              # blinds roll up
T_MQTT = (3.0, 3.9)                # mqtt message travels to the coffee machine
T_BREW = 3.9
T_WAKE = 4.4

KNX_PATH = [(HUB[0] + 50, 118), (560, 118), (560, 185), (MOTOR[2] + 4, 185)]
MQTT_PATH = [(HUB[2] - 60, 95), (1040, 95), (1040, 186)]


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def coffee_machine(img, cx, base, t):
    """Cartoon coffee machine standing on the counter at base y, centered at cx."""
    d = ImageDraw.Draw(img)
    brewing = t >= T_BREW
    jig = wobble(t, 4, 40) if T_BREW <= t < T_BREW + 0.5 else 0
    cx += jig
    x0, x1 = cx - 110, cx + 110
    top = base - 250
    d.rectangle((x0 + 8, top + 8, x1 + 8, base + 8), fill=INK)
    d.rectangle((x0, top, x1, base), fill=RED, outline=INK, width=OUTLINE)            # body
    d.rectangle((x0, top, x1, top + 70), fill=lerp_color(RED, INK, 0.25), outline=INK, width=OUTLINE)  # head
    d.rectangle((x0 + 24, top + 18, x0 + 120, top + 52), fill=GREEN if brewing else GREY, outline=INK, width=4)
    d.text((x0 + 34, top + 18), "ON" if brewing else "OFF", font=font(28, "sfx"), fill=INK)
    d.ellipse((x1 - 56, top + 18, x1 - 22, top + 52), fill=YELLOW if brewing else WHITE, outline=INK, width=4)
    d.rectangle((x0 + 30, top + 100, x1 - 30, base - 20), fill=lerp_color(RED, INK, 0.55), outline=INK, width=4)
    d.rectangle((cx - 24, top + 70, cx + 24, top + 112), fill=GREY, outline=INK, width=4)   # spout
    d.rectangle((x0 + 20, base - 30, x1 - 20, base - 12), fill=GREY, outline=INK, width=4)  # drip tray
    fill = progress(t, T_BREW + 0.2, T_BREW + 1.4)
    cx0, cx1, cy0, cy1 = cx - 46, cx + 46, base - 110, base - 30
    d.arc((cx1 - 20, cy0 + 12, cx1 + 26, cy0 + 56), -90, 90, fill=INK, width=8)
    d.rectangle((cx0, cy0, cx1, cy1), fill=WHITE, outline=INK, width=OUTLINE)
    if fill > 0.01:
        lvl = cy1 - 6 - (cy1 - cy0 - 18) * fill
        d.rectangle((cx0 + 5, lvl, cx1 - 5, cy1 - 5), fill=COFFEE)
    if brewing and t < T_BREW + 1.4:
        d.line((cx, top + 112, cx, cy1 - 8), fill=COFFEE, width=10)
    return cx


def steam(img, x, y, t, amount):
    if amount <= 0.01:
        return
    d = ImageDraw.Draw(img)
    for k, dx in enumerate((-30, 0, 30)):
        ph = (t * 1.3 + k * 0.33) % 1.0
        pts = [(x + dx + 12 * math.sin(i * 0.9 + t * 7 + k), y - i * 16 - ph * 40) for i in range(6)]
        col = lerp_color(WHITE, KITCHEN_WALL, ph * 0.7 + (1 - amount))
        d.line(pts, fill=INK, width=14, joint="curve")
        d.line(pts, fill=col, width=8, joint="curve")


def dashed(img, points, color, width=6, dash=22, gap=16):
    """Dashed polyline (wireless link look, unlike the solid green KNX cable)."""
    d = ImageDraw.Draw(img)
    total = sum(math.dist(a, b) for a, b in zip(points, points[1:]))
    pos = 0.0
    while pos < total:
        p0, p1 = pos / total, min(pos + dash, total) / total
        d.line((_poly_point(points, p0), _poly_point(points, p1)), fill=color, width=width)
        pos += dash + gap


def mqtt_msg(img, points, p, label):
    """MQTT message: blue pill with white text + 'MQTT' tag, travelling along a dashed path."""
    if p <= 0 or p >= 1.0001:
        return
    d = ImageDraw.Draw(img)
    x, y = _poly_point(points, p)
    f, ft = font(28, "mono"), font(22, "sfx")
    w, h = _text_size(label, f)
    bw, bh = w + 40, h + 30
    for k in range(3):  # wifi arcs radiating from the pill's front (right) end
        r = 26 + k * 18
        ax = x + bw / 2 - 10
        d.arc((ax - r, y - r, ax + r, y + r), -40, 40, fill=BLUE, width=6)
    d.rounded_rectangle((x - bw / 2 + 6, y - bh / 2 + 6, x + bw / 2 + 6, y + bh / 2 + 6), radius=bh / 2, fill=INK)
    d.rounded_rectangle((x - bw / 2, y - bh / 2, x + bw / 2, y + bh / 2), radius=bh / 2, fill=BLUE, outline=INK, width=OUTLINE)
    d.text((x - w / 2, y - h / 2 - 6), label, font=f, fill=WHITE)
    tw, th = _text_size("MQTT", ft)  # small tag on top
    tx, ty = x - tw / 2 - 10, y - bh / 2 - th - 16
    d.rounded_rectangle((tx, ty, tx + tw + 20, ty + th + 16), radius=8, fill=WHITE, outline=INK, width=3)
    d.text((tx + 10, ty + 1), "MQTT", font=ft, fill=BLUE)


def hub(img, t):
    """knx-actions box (same buddy as scene 06); it sends the telegram and the message."""
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = HUB
    cx = (x0 + x1) / 2
    d.rectangle((x0 + 7, y0 + 7, x1 + 7, y1 + 7), fill=INK)
    d.rectangle(HUB, fill=GREEN, outline=INK, width=OUTLINE)
    look = -8 if T_KNX[0] - 0.1 < t < T_BLINDS[1] else (8 if T_MQTT[0] - 0.1 < t < T_BREW + 0.3 else 0)
    for ex in (-26, 26):
        d.ellipse((cx + ex - 17, y0 + 12, cx + ex + 17, y0 + 50), fill=WHITE, outline=INK, width=4)
        d.ellipse((cx + ex - 7 + look, y0 + 23, cx + ex + 7 + look, y0 + 39), fill=INK)
    f = font(26, "sfx")
    w, _ = _text_size("knx-actions", f)
    d.text((cx - w / 2, y1 - 46), "knx-actions", font=f, fill=INK)


def bed(img, lying):
    d = ImageDraw.Draw(img)
    dark = lerp_color(FLOOR, INK, 0.3)
    bx0, bx1 = 70, 470
    d.rectangle((bx0 - 30, 400, bx0 + 10, 580), fill=dark, outline=INK, width=OUTLINE)
    d.rectangle((bx1 - 20, 500, bx1 + 10, 580), fill=dark, outline=INK, width=OUTLINE)
    d.rectangle((bx0, 490, bx1, 545), fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((bx0 + 16, 440, bx0 + 140, 496), radius=24, fill=WHITE, outline=INK, width=OUTLINE)
    if lying:
        person(img, 260, 475, 0.95, lying=True, eyes_closed=True)
        d.rounded_rectangle((bx0 + 135, 448, bx1 + 6, 540), radius=30, fill=BLUE, outline=INK, width=OUTLINE)
    else:  # blanket thrown back
        d.rounded_rectangle((bx0 + 250, 470, bx1 + 6, 540), radius=26, fill=BLUE, outline=INK, width=OUTLINE)


def stretcher(img, x, y, t):
    """Person standing and stretching both arms up (local variant of style.person)."""
    s = 0.82
    st = 0.5 + 0.5 * math.sin((t - T_WAKE) * 6)
    d = ImageDraw.Draw(img)
    hip_y = y - 110 * s
    for sign in (-1, 1):
        d.line((x + sign * 12 * s, hip_y, x + sign * 12 * s, y), fill=NIGHT, width=int(26 * s))
        d.ellipse((x + sign * 12 * s - 18 * s, y - 10 * s, x + sign * 12 * s + 22 * s, y + 10 * s), fill=INK)
    d.rounded_rectangle((x - 42 * s, y - 250 * s, x + 42 * s, hip_y + 10 * s), radius=26 * s, fill=GREEN, outline=INK, width=OUTLINE)
    for sign in (-1, 1):
        sx, sy = x + sign * 30 * s, y - 225 * s
        a = -math.pi / 2 + sign * (0.45 + 0.2 * st)
        ex, ey = sx + 115 * s * math.cos(a), sy + 115 * s * math.sin(a)
        d.line((sx, sy, ex, ey), fill=GREEN, width=int(24 * s))
        d.ellipse((ex - 15 * s, ey - 15 * s, ex + 15 * s, ey + 15 * s), fill=SKIN, outline=INK, width=4)
    hx, hy = x, y - 300 * s
    d.ellipse((hx - 50 * s, hy - 50 * s, hx + 50 * s, hy + 50 * s), fill=SKIN, outline=INK, width=OUTLINE)
    d.chord((hx - 52 * s, hy - 56 * s, hx + 52 * s, hy + 18 * s), 180, 360, fill=INK)
    _face(d, hx, hy + 6 * s, s, 1, False, "o" if st > 0.6 else "smile")


def frame(t: float) -> Image.Image:
    img = canvas(WALL)
    d = ImageDraw.Draw(img)

    # ---------- kitchen panel (right) ----------
    d.rectangle((GUTTER, 0, W, H), fill=KITCHEN_WALL)
    tile = lerp_color(KITCHEN_WALL, WHITE, 0.5)
    for x in range(GUTTER + 30, W, 60):
        d.line((x, 300, x, 470), fill=tile, width=3)
    for y in range(300, 470, 60):
        d.line((GUTTER, y, W, y), fill=tile, width=3)
    d.rectangle((GUTTER, 490, W, 600), fill=FLOOR, outline=INK, width=OUTLINE)            # cabinet
    d.rectangle((GUTTER - 10, 470, W + 10, 500), fill=GREY, outline=INK, width=OUTLINE)  # counter top
    link = progress(t, T_MQTT[0] - 0.2, T_MQTT[0]) * (1 - progress(t, T_BREW + 0.2, T_BREW + 0.6))
    if link > 0.01:
        dashed(img, MQTT_PATH, lerp_color(KITCHEN_WALL, BLUE, link))
    mx = coffee_machine(img, 1040, 470, t)
    steam(img, mx + 40, 205, t, progress(t, T_BREW + 0.3, T_BREW + 0.8))

    # ---------- bedroom panel (left) ----------
    d = ImageDraw.Draw(img)
    d.rectangle((0, 560, GUTTER, 600), fill=FLOOR, outline=INK, width=OUTLINE)
    light = progress(t, *T_BLINDS)            # 0 = blinds closed, 1 = open
    if light > 0.01:  # sunlight floods in
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        x0, y0, x1, y1 = WIN
        ImageDraw.Draw(over).polygon([(x0, y1), (x1, y1), (x1 + 330, 590), (x0 + 120, 590)], fill=(*YELLOW, int(110 * light)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
    # sun peeks in the strip under the (almost) closed blinds at the WHEN beat, then rises
    sun_y = lerp(lerp(480, 400, progress(t, 0.5, T_SUN + 0.3)), 300, light)
    sky = lerp_color(ORANGE, SKY_DAY, progress(t, 0.5, T_BLINDS[1]))
    window(img, WIN, sky, blinds=lerp(0.86, 0.0, light), sun=(250, sun_y))
    bus_on = progress(t, T_KNX[0] - 0.2, T_KNX[0]) * (1 - 0.6 * progress(t, T_BLINDS[1], T_BLINDS[1] + 0.4))
    bus_line(img, KNX_PATH, active=bus_on)
    motor = clamp((t - T_KNX[1] + 0.1) / 0.1) * (1 - progress(t, T_BLINDS[1], T_BLINDS[1] + 0.2))
    ImageDraw.Draw(img).rectangle(MOTOR, fill=lerp_color(GREY, YELLOW, motor), outline=INK, width=OUTLINE)

    if t < T_WAKE:
        bed(img, True)
    else:
        bed(img, False)
        hop = abs(math.sin((t - T_WAKE) * 6)) * 10 * (1 - progress(t, T_WAKE, T_WAKE + 0.8))
        stretcher(img, 630, 588 - hop, t)

    # gutter between the two panels
    d = ImageDraw.Draw(img)
    d.rectangle((GUTTER - 6, 0, GUTTER + 6, 600), fill=PAPER, outline=INK, width=OUTLINE)

    # ---------- spotlight: dim the side that is not acting ----------
    knx_focus = progress(t, T_KNX[0] - 0.1, T_KNX[0] + 0.2) * (1 - progress(t, T_BLINDS[1] - 0.1, T_BLINDS[1] + 0.1))
    mqtt_focus = progress(t, T_MQTT[0] - 0.1, T_MQTT[0] + 0.2) * (1 - progress(t, T_BREW + 0.3, T_BREW + 0.5))
    if knx_focus > 0.01:
        dim(img, (20, 20, HUB[2] + 16, 596), 0.45 * knx_focus)
    if mqtt_focus > 0.01:
        dim(img, (HUB[0] - 16, 20, W - 20, 596), 0.45 * mqtt_focus)

    # messages start at the knx-actions box (drawn on top of it, so the label is readable from the start)
    # and vanish on arrival
    hub(img, t)
    if t < T_KNX[1]:
        telegram(img, KNX_PATH, progress(t, *T_KNX), "3/1/1 = UP")
    if t < T_MQTT[1]:
        mqtt_msg(img, MQTT_PATH, progress(t, *T_MQTT), "kitchen/coffee = on")

    # ---------- overlays ----------
    clock_badge(img, "06:45", (30, 30), bg=WHITE)
    if t >= T_SUN:
        clock_badge(img, "sunrise+15m", (210, 30), bg=YELLOW)
    if T_BREW <= t < T_WAKE + 0.3:
        burst(img, "BREW!", (1160, 190), radius=90, color=YELLOW, text_color=RED, scale=pp(t, T_BREW, 0.35), rot=t * 0.6)
    bubble(img, "I didn't even\ntouch anything!", (425, 285), (590, 345), size=34, scale=pp(t, T_WAKE + 0.15, 0.35))

    step = (progress(t, T_SUN, T_SUN + 0.3) + progress(t, T_KNX[0], T_KNX[0] + 0.3)
            + progress(t, T_BLINDS[0], T_BLINDS[0] + 0.3))
    flow_strip(img, "sunrise+15m", "3/1/1 = UP + mqtt", "blinds up, coffee on", step)
    panel_border(img)
    return img
