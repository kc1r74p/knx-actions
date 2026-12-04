"""Scene 04: WLED feature showcase. A 2x2 comic grid, one rule per cell, cells fire one after another:
1 doorbell (KNX)   -> WLED effect blink red
2 scene party (KNX) -> WLED preset 5 (rainbow)
3 dimmer 40% (KNX) -> WLED brightness 40% with 1 s transition
4 movie starts (MQTT from Home Assistant) -> WLED color cinema blue
Earlier cells keep running, finale: all four alive."""

from style import *

DURATION = 10.0

CW, CH = 606, 273
CELLS = [(26, 26), (648, 26), (26, 315), (648, 315)]
STARTS = [0.0, 2.1, 4.2, 6.3]
T_FINALE = 8.4

ICON = (88, 158)                       # trigger icon center (cell coords)
HUBC = (300, 150)                      # mini knx-actions box
STRIP_X0, STRIP_X1, STRIP_Y = 56, 550, 236
PATH_IN = [(150, 150), (HUBC[0] - 30, 150)]
PATH_OUT = [(HUBC[0] + 30, 150), (440, 150), (440, 196)]

WARM = (255, 196, 120)
CINEMA = (40, 90, 255)

# label, cell bg, trigger msg, wled msg, flow WHEN, flow THEN, mqtt?
RULES = [
    ("Doorbell", (38, 44, 72), "7/1/1 = 1", "fx: blink, #ff0000", "doorbell", "blink red", False),
    ("Scene: party", (58, 30, 72), "scene = 3", "preset 5", "scene party", "rainbow preset", False),
    ("Dimmer 40%", (56, 42, 40), "5/1/1 = 40%", "bri 40%, 1s", "dimmer 40%", "dim 40%", False),
    ("Movie starts", (20, 30, 52), "home/tv/state", "color: blue", "movie starts", "cinema blue", True),
]

# local timeline per cell (seconds after its start)
L_IN = (0.2, 0.85)
L_OUT = (0.85, 1.5)
L_FX = 1.5


def _mini_hub(img, active):
    d = ImageDraw.Draw(img)
    x, y = HUBC
    d.rectangle((x - 30 + 4, y - 24 + 4, x + 30 + 4, y + 24 + 4), fill=INK)
    d.rectangle((x - 30, y - 24, x + 30, y + 24), fill=GREEN if active else KNX_GREEN, outline=INK, width=4)
    for ex in (-12, 12):
        d.ellipse((x + ex - 8, y - 12, x + ex + 8, y + 6), fill=WHITE, outline=INK, width=3)
        d.ellipse((x + ex - 3 + 3, y - 7, x + ex + 3 + 3, y + 1), fill=INK)


def _icon(img, k, hot):
    d = ImageDraw.Draw(img)
    x, y = ICON
    if k == 0:    # doorbell button
        d.rounded_rectangle((x - 34, y - 48, x + 34, y + 48), radius=10, fill=WHITE, outline=INK, width=OUTLINE)
        d.ellipse((x - 20, y - 20, x + 20, y + 20), fill=YELLOW if hot else GREY, outline=INK, width=4)
        d.chord((x - 10, y - 12, x + 10, y + 12), 180, 360, fill=INK)          # tiny bell
        d.rectangle((x - 12, y, x + 12, y + 4), fill=INK)
    elif k == 1:  # scene panel with 4 buttons
        d.rounded_rectangle((x - 44, y - 48, x + 44, y + 48), radius=10, fill=WHITE, outline=INK, width=OUTLINE)
        for i in range(4):
            bx, by = x - 20 + (i % 2) * 40, y - 20 + (i // 2) * 40
            on = hot and i == 3
            d.rounded_rectangle((bx - 14, by - 14, bx + 14, by + 14), radius=5, fill=PURPLE if on else GREY, outline=INK, width=3)
    elif k == 2:  # rotary dimmer knob
        d.rounded_rectangle((x - 46, y - 46, x + 46, y + 46), radius=10, fill=WHITE, outline=INK, width=OUTLINE)
        d.ellipse((x - 30, y - 30, x + 30, y + 30), fill=ORANGE if hot else GREY, outline=INK, width=4)
        a = math.radians(-90 + ((0.4 if hot else 1.0) - 0.5) * 270)        # pointer: 100% -> 40%
        d.line((x, y, x + 24 * math.cos(a), y + 24 * math.sin(a)), fill=INK, width=6)
    else:         # TV
        d.rectangle((x - 56, y - 40, x + 56, y + 34), fill=INK)
        d.rectangle((x - 50, y - 34, x + 50, y + 28), fill=lerp_color((60, 60, 70), SKY_DAY, 1 if hot else 0))
        if hot:
            d.polygon([(x - 12, y - 18), (x + 16, y - 3), (x - 12, y + 12)], fill=WHITE, outline=INK)
        d.line((x, y + 34, x, y + 48), fill=INK, width=8)
        d.line((x - 26, y + 50, x + 26, y + 50), fill=INK, width=8)


def _strip(img, k, t, a):
    """a = seconds since the effect started (<0: before)."""
    if k == 0:
        if a < 0:
            led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, RED, 0.0, t, n=12)
        else:
            on = int(a * 8) % 2 == 0
            led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, RED, 1.0 if on else 0.05, t, n=12)
    elif k == 1:
        if a < 0:
            led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, WARM, 0.0, t, n=12)
        else:
            glow = [RED, ORANGE, YELLOW, GREEN, BLUE, PURPLE][int(t * 3) % 6]
            led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, glow, min(1.0, 0.3 + a * 3), t, effect="rainbow", n=12)
    elif k == 2:
        lvl = 1.0 - 0.45 * progress(a, 0.0, 1.0)   # 40 % reads as 'clearly dimmer but on'
        led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, WARM, lvl, t, n=12)
    else:
        x = progress(a, 0.0, 0.8)
        led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, lerp_color(WARM, CINEMA, x), lerp(0.75, 1.0, x), t, n=12)


def _cell(k, t):
    label, bg, tg, wl, _, _, mqtt = RULES[k]
    img = Image.new("RGB", (CW, CH), bg)
    d = ImageDraw.Draw(img)
    d.rectangle((0, CH - 22, CW, CH), fill=lerp_color(bg, INK, 0.45))   # floor/shelf band
    tau = t - STARTS[k]
    fired = tau >= 0

    _strip(img, k, t, tau - L_FX)

    # wiring: trigger -> mini hub (KNX bus or MQTT network), hub -> WLED (network)
    in_act = L_IN[0] <= tau < L_IN[1] + 0.1
    out_act = L_OUT[0] <= tau < L_OUT[1] + 0.1
    if mqtt:
        net_line(img, PATH_IN, lerp_color(BLUE, SKY_DAY, 1.0 if in_act else 0.0), width=6)
    else:
        bus_line(img, PATH_IN, 1.0 if in_act else 0.0, width=8)
    net_line(img, PATH_OUT, lerp_color(PURPLE, (190, 150, 255), 1.0 if out_act else 0.0), width=6)
    _mini_hub(img, L_IN[1] <= tau < L_OUT[1] + 0.1)

    _icon(img, k, fired)
    caption(img, label, (12, 10), size=30, pad=12)

    if 0 <= tau < 0.6:
        sfx = ["DING!", "PARTY!", "CLICK!", "PLAY!"][k]
        burst(img, sfx, (ICON[0] + 70, ICON[1] - 40), radius=64, scale=pop(tau, 0.0, 0.25), rot=0.3)
    if L_IN[0] <= tau < L_IN[1]:
        p = progress(tau, *L_IN)
        if mqtt:
            mqtt_msg(img, [(PATH_IN[0][0] + 30, 150), PATH_IN[1]], p, tg)
        else:
            telegram(img, PATH_IN, lerp(0.05, 1.0, p), tg, trail=False)
    if L_OUT[0] <= tau < L_OUT[1]:
        wled_msg(img, PATH_OUT, lerp(0.02, 1.0, progress(tau, *L_OUT)), wl)
    return img


def frame(t: float) -> Image.Image:
    img = canvas(INK)
    active = max(i for i, s in enumerate(STARTS) if t >= s)
    finale = t >= T_FINALE
    for k, (cx, cy) in enumerate(CELLS):
        cell = _cell(k, t)
        if not finale:
            amt = 0.6 if k > active else (0.0 if k == active else 0.25)
            if amt:
                cell = Image.blend(cell, Image.new("RGB", cell.size, INK), amt)
        img.paste(cell, (cx, cy))
        d = ImageDraw.Draw(img)
        hot = (k == active and not finale) or (finale and int(t * 4) % 2 == 0)
        d.rectangle((cx - 4, cy - 4, cx + CW + 3, cy + CH + 3), outline=YELLOW if hot else INK, width=6)

    # flow strip re-runs per rule
    label, _, tg, wl, when, then, mqtt = RULES[active]
    tau = t - STARTS[active]
    step = progress(tau, 0.0, 0.25) + progress(tau, 0.75, 1.0) + progress(tau, 1.5, 1.75)
    flow_strip(img, when, wl, then, step, mid_tag="WLED")

    if finale:
        burst(img, "WLED!", (640, 282), radius=52, scale=pop(t, T_FINALE, 0.3), rot=0.1)

    panel_border(img)
    return img
