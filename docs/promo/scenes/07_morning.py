"""Scene 07: morning. Blinds go up at sunrise+15m, coffee machine brews via MQTT, person wakes up amazed."""

from style import *  # noqa: F401,F403
from style import _face

DURATION = 4.5

GUTTER = 790                       # split panel: bedroom left, kitchen right
WIN = (80, 170, 400, 440)
COFFEE = lerp_color(FLOOR, INK, 0.55)
KITCHEN_WALL = lerp_color(WALL, SKY_DAY, 0.35)

T_BLINDS = (0.25, 1.35)
T_BREW = 1.75
T_WAKE = 2.55


def pp(t, start, dur=0.35):
    """pop() but skip the first tiny sizes (style helpers crash on font size 0)."""
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def coffee_machine(img, cx, base, t):
    """Cartoon coffee machine standing on the counter at base y, centered at cx."""
    d = ImageDraw.Draw(img)
    brewing = t >= T_BREW
    jig = wobble(t, 4, 40) if T_BREW <= t < T_BREW + 1.2 else 0
    cx += jig
    x0, x1 = cx - 110, cx + 110
    top = base - 250
    d.rectangle((x0 + 8, top + 8, x1 + 8, base + 8), fill=INK)
    d.rectangle((x0, top, x1, base), fill=RED, outline=INK, width=OUTLINE)            # body
    d.rectangle((x0, top, x1, top + 70), fill=lerp_color(RED, INK, 0.25), outline=INK, width=OUTLINE)  # head
    # display + power light
    d.rectangle((x0 + 24, top + 18, x0 + 120, top + 52), fill=GREEN if brewing else GREY, outline=INK, width=4)
    if brewing:
        d.text((x0 + 34, top + 18), "ON", font=font(28, "sfx"), fill=INK)
    d.ellipse((x1 - 56, top + 18, x1 - 22, top + 52), fill=YELLOW if brewing and int(t * 6) % 2 == 0 else WHITE, outline=INK, width=4)
    # recess where the cup sits
    d.rectangle((x0 + 30, top + 100, x1 - 30, base - 20), fill=lerp_color(RED, INK, 0.55), outline=INK, width=4)
    d.rectangle((cx - 24, top + 70, cx + 24, top + 112), fill=GREY, outline=INK, width=4)   # spout
    d.rectangle((x0 + 20, base - 30, x1 - 20, base - 12), fill=GREY, outline=INK, width=4)  # drip tray
    # cup
    fill = progress(t, T_BREW + 0.2, T_BREW + 1.6)
    cx0, cx1, cy0, cy1 = cx - 46, cx + 46, base - 110, base - 30
    d.arc((cx1 - 20, cy0 + 12, cx1 + 26, cy0 + 56), -90, 90, fill=INK, width=8)
    d.rectangle((cx0, cy0, cx1, cy1), fill=WHITE, outline=INK, width=OUTLINE)
    if fill > 0.01:
        lvl = cy1 - 6 - (cy1 - cy0 - 18) * fill
        d.rectangle((cx0 + 5, lvl, cx1 - 5, cy1 - 5), fill=COFFEE)
    # coffee stream
    if brewing and t < T_BREW + 1.6:
        d.line((cx, top + 112, cx, cy1 - 8), fill=COFFEE, width=10)
    return cx


def steam(img, x, y, t, amount):
    if amount <= 0.01:
        return
    d = ImageDraw.Draw(img)
    for k, dx in enumerate((-30, 0, 30)):
        ph = (t * 1.3 + k * 0.33) % 1.0
        pts = []
        for i in range(6):
            yy = y - i * 16 - ph * 40
            pts.append((x + dx + 12 * math.sin(i * 0.9 + t * 7 + k), yy))
        col = lerp_color(WHITE, KITCHEN_WALL, ph * 0.7 + (1 - amount))
        d.line(pts, fill=INK, width=14, joint="curve")
        d.line(pts, fill=col, width=8, joint="curve")


def wifi(img, x, y, t, start):
    """MQTT signal arcs coming from (x, y), pointing up-right."""
    if t < start:
        return
    d = ImageDraw.Draw(img)
    for k in range(3):
        ph = ((t - start) * 2.0 + k / 3) % 1.0
        r = 20 + ph * 70
        d.arc((x - r, y - r, x + r, y + r), -140, -40, fill=lerp_color(BLUE, KITCHEN_WALL, ph), width=8)
    d.ellipse((x - 9, y - 9, x + 9, y + 9), fill=BLUE, outline=INK, width=3)


def bed(img, t, lying):
    d = ImageDraw.Draw(img)
    dark = lerp_color(FLOOR, INK, 0.3)
    bx0, bx1 = 100, 520
    d.rectangle((bx0 - 30, 470, bx0 + 10, 640), fill=dark, outline=INK, width=OUTLINE)
    d.rectangle((bx1 - 20, 560, bx1 + 10, 640), fill=dark, outline=INK, width=OUTLINE)
    d.rectangle((bx0, 550, bx1, 610), fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((bx0 + 16, 500, bx0 + 140, 556), radius=24, fill=WHITE, outline=INK, width=OUTLINE)
    if lying:
        person(img, 290, 535, 0.95, lying=True, eyes_closed=True)
        d.rounded_rectangle((bx0 + 135, 505, bx1 + 6, 600), radius=30, fill=BLUE, outline=INK, width=OUTLINE)
    else:  # blanket thrown back
        d.rounded_rectangle((bx0 + 260, 530, bx1 + 6, 600), radius=26, fill=BLUE, outline=INK, width=OUTLINE)
    d = ImageDraw.Draw(img)
    for k in range(3 if lying else 2):
        cx = bx1 - 50 - k * 70
        d.ellipse((cx - 11, 560, cx + 11, 582), fill=YELLOW, outline=INK, width=3)


def stretcher(img, x, y, t):
    """Person standing and stretching both arms up (local variant of style.person)."""
    s = 0.95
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
    for x in range(GUTTER + 30, W, 60):  # tiles
        d.line((x, 300, x, 560), fill=lerp_color(KITCHEN_WALL, WHITE, 0.5), width=3)
    for y in range(300, 560, 60):
        d.line((GUTTER, y, W, y), fill=lerp_color(KITCHEN_WALL, WHITE, 0.5), width=3)
    d.rectangle((GUTTER, 560, W, H), fill=FLOOR, outline=INK, width=OUTLINE)                       # cabinet
    d.rectangle((GUTTER - 10, 540, W + 10, 575), fill=GREY, outline=INK, width=OUTLINE)             # counter top
    for x in (880, 1080):
        d.rectangle((x, 600, x + 150, 690), outline=INK, width=4)
        d.ellipse((x + 65, 615, x + 85, 630), fill=YELLOW, outline=INK, width=3)
    mx = coffee_machine(img, 1030, 540, t)
    steam(img, mx, 420, t, progress(t, T_BREW + 0.5, T_BREW + 1.2))
    wifi(img, mx - 70, 280, t, T_BREW - 0.25)
    burst(img, "BREW!", (1160, 330), radius=100, color=YELLOW, text_color=RED, scale=pp(t, T_BREW, 0.35), rot=t * 0.6)

    # ---------- bedroom panel (left) ----------
    d = ImageDraw.Draw(img)
    d.rectangle((0, 640, GUTTER, H), fill=FLOOR, outline=INK, width=OUTLINE)
    # sunlight pours in as blinds rise
    b = 1 - progress(t, *T_BLINDS)
    light = 1 - b
    if light > 0.01:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        x0, y0, x1, y1 = WIN
        ImageDraw.Draw(over).polygon([(x0, y1), (x1, y1), (x1 + 330, 690), (x0 + 150, 690)], fill=(*YELLOW, int(100 * light)))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
    window(img, WIN, SKY_DAY, blinds=b, sun=(300, lerp(320, 260, light)))
    d = ImageDraw.Draw(img)
    # blinds motor whirr
    if T_BLINDS[0] < t < T_BLINDS[1] + 0.3:
        burst(img, "WHIRR!", (470, 190), radius=80, color=ORANGE, text_color=WHITE, scale=pp(t, T_BLINDS[0], 0.3), spikes=12, rot=wobble(t, 0.1, 12))
    # cord on the blinds
    d.line((WIN[2] - 20, WIN[1] + 10, WIN[2] - 20, WIN[1] + 30 + (WIN[3] - WIN[1]) * b), fill=INK, width=4)

    if t < T_WAKE:
        bed(img, t, True)
        if t > T_WAKE - 0.6:  # stirring
            burst(img, "!", (190, 420), radius=45, color=WHITE, text_color=RED, scale=pp(t, T_WAKE - 0.6, 0.25), spikes=10)
    else:
        bed(img, t, False)
        hop = abs(math.sin((t - T_WAKE) * 6)) * 10 * (1 - progress(t, T_WAKE, T_WAKE + 1.0))
        stretcher(img, 640, 640 - hop, t)

    # gutter between the two panels
    d = ImageDraw.Draw(img)
    d.rectangle((GUTTER - 6, 0, GUTTER + 6, H), fill=PAPER, outline=INK, width=OUTLINE)

    # ---------- overlays ----------
    clock_badge(img, "06:45", (40, 36), bg=YELLOW)
    cs = pp(t, 0.35, 0.35)
    if cs > 0.01:
        caption(img, "sunrise+15m: blinds up!", (240, 40), bg=WHITE, size=int(34 * min(cs, 1.0)))
    rs = pp(t, T_BREW - 0.35, 0.4)
    rule_card(img, ["when: schedule sunrise+15m", "then: blinds up,", "      mqtt kitchen/coffee = on"],
              (810 + (1 - min(rs, 1)) * 300, 36), scale=min(rs, 1.0))
    bubble(img, "I didn't even\ntouch anything!", (500, 225), (600, 300), size=34, scale=pp(t, T_WAKE + 0.35, 0.35))

    panel_border(img)
    return img
