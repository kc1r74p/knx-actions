"""Scene 06: and more. A 2x2 comic grid, one rule per cell, fired one after another:
1 car plugged in (MQTT from evcc)      -> KNX: garage light on
2 washing machine below 5 W for 3 min  -> push: laundry done
3 KNX scene "cinema"                   -> Wake-on-LAN: the media PC boots
4 doorbell (KNX)                       -> WLED: LEDs blink red
Earlier cells keep running, finale: all four alive."""

from style import *  # noqa: F401,F403

DURATION = 8.0
EXTRA = 2.5

CW, CH = 606, 273
CELLS = [(26, 26), (648, 26), (26, 315), (648, 315)]
STARTS = [0.0, 1.7, 3.4, 5.1]
T_FINALE = 6.8

ICON = (92, 150)
HUBC = (300, 150)
TGT = (490, 140)
PATH_IN = [(170, 150), (HUBC[0] - 30, 150)]
PATH_OUT = [(HUBC[0] + 30, 150), (TGT[0] - 70, 150)]
STRIP_X0, STRIP_X1, STRIP_Y = 56, 550, 236
PATH_STRIP = [(HUBC[0] + 30, 150), (440, 150), (440, 200)]

# label, cell bg, in kind, in msg, out kind, out msg, flow WHEN, flow mid tag, flow mid, flow THEN, sfx
RULES = [
    ("Wallbox (evcc)", (28, 52, 44), "mqtt", "connected", "knx", "light ON", "car plugged in", "MQTT", "evcc: connected", "garage light on", "PLUG!"),
    ("Washing machine", (40, 44, 70), "knx", "2 W, 3 min", "push", "", "below 5 W, 3 min", "KNX", "7/5/3 = 2 W", "push: laundry done", "DONE!"),
    ("Movie night", (52, 30, 62), "knx", "scene 4", "wol", "magic packet", "scene: cinema", "WOL", "magic packet", "media PC boots", "CLICK!"),
    ("Doorbell", (30, 34, 54), "knx", "7/1/1 = 1", "wled", "blink red", "doorbell", "WLED", "fx: blink red", "LEDs blink red", "DING!"),
]

L_IN = (0.15, 0.65)
L_OUT = (0.7, 1.2)
L_FX = 1.2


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
    if k == 0:    # car with a charging cable to a small wallbox
        d.rounded_rectangle((x - 70, y - 4, x + 40, y + 40), radius=14, fill=RED, outline=INK, width=5)
        d.polygon([(x - 50, y - 4), (x - 30, y - 34), (x + 10, y - 34), (x + 26, y - 4)], fill=lerp_color(SKY_DAY, WHITE, 0.3), outline=INK)
        for wx in (x - 44, x + 18):
            d.ellipse((wx - 15, y + 26, wx + 15, y + 56), fill=INK)
            d.ellipse((wx - 6, y + 35, wx + 6, y + 47), fill=GREY)
        d.rectangle((x + 54, y - 60, x + 84, y + 4), fill=WHITE, outline=INK, width=4)   # wallbox
        d.ellipse((x + 62, y - 50, x + 76, y - 36), fill=GREEN if hot else GREY, outline=INK, width=2)
        d.line((x + 69, y + 4, x + 69, y + 20, x + 40, y + 20), fill=INK, width=6)
    elif k == 1:  # washing machine
        d.rounded_rectangle((x - 56, y - 64, x + 56, y + 64), radius=10, fill=WHITE, outline=INK, width=OUTLINE)
        d.line((x - 56, y - 36, x + 56, y - 36), fill=INK, width=4)
        d.ellipse((x + 22, y - 56, x + 36, y - 44), fill=GREEN if hot else GREY, outline=INK, width=2)
        d.ellipse((x - 34, y - 26, x + 34, y + 42), fill=lerp_color(SKY_DAY, WHITE, 0.4), outline=INK, width=5)
    elif k == 2:  # scene panel with 4 buttons
        d.rounded_rectangle((x - 44, y - 48, x + 44, y + 48), radius=10, fill=WHITE, outline=INK, width=OUTLINE)
        for i in range(4):
            bx, by = x - 20 + (i % 2) * 40, y - 20 + (i // 2) * 40
            d.rounded_rectangle((bx - 14, by - 14, bx + 14, by + 14), radius=5, fill=PURPLE if hot and i == 3 else GREY, outline=INK, width=3)
    else:         # doorbell button
        d.rounded_rectangle((x - 34, y - 48, x + 34, y + 48), radius=10, fill=WHITE, outline=INK, width=OUTLINE)
        d.ellipse((x - 20, y - 20, x + 20, y + 20), fill=YELLOW if hot else GREY, outline=INK, width=4)
        d.chord((x - 10, y - 12, x + 10, y + 12), 180, 360, fill=INK)
        d.rectangle((x - 12, y, x + 12, y + 4), fill=INK)


def _target(img, k, t, a):
    """a = seconds since the effect started (<0: before)."""
    d = ImageDraw.Draw(img)
    x, y = TGT
    on = a >= 0
    if k == 0:    # garage light bulb
        if on:
            over = Image.new("RGBA", img.size, (0, 0, 0, 0))
            ImageDraw.Draw(over).ellipse((x - 90, y - 90, x + 90, y + 90), fill=(*YELLOW, 140))
            over = over.filter(ImageFilter.GaussianBlur(22))
            img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
            d = ImageDraw.Draw(img)
        d.ellipse((x - 34, y - 44, x + 34, y + 24), fill=YELLOW if on else GREY, outline=INK, width=5)
        d.rectangle((x - 16, y + 20, x + 16, y + 44), fill=(150, 150, 150), outline=INK, width=4)
    elif k == 1:  # phone with the push, big enough to read in the GIF
        d.rounded_rectangle((x - 56 + 6, y - 100 + 6, x + 56 + 6, y + 100 + 6), radius=18, fill=INK)
        d.rounded_rectangle((x - 56, y - 100, x + 56, y + 100), radius=18, fill=INK)
        d.rounded_rectangle((x - 46, y - 80, x + 46, y + 80), radius=8, fill=SKY_DAY if on else (60, 60, 70))
        if on:
            s = min(1.0, 0.3 + a * 4)
            d.rounded_rectangle((x - 54 * s, y - 50 * s, x + 54 * s, y + 50 * s), radius=10, fill=WHITE, outline=INK, width=4)
            if s >= 1:
                d.multiline_text((x - 45, y - 34), "Laundry\ndone!", font=font(21, "sfx"), fill=INK, spacing=6)
    elif k == 2:  # media PC monitor boots
        d.rectangle((x - 80, y - 60, x + 80, y + 46), fill=INK)
        d.rectangle((x - 72, y - 52, x + 72, y + 38), fill=lerp_color((50, 50, 60), SKY_DAY, min(1.0, max(0.0, a) * 2)))
        if on:
            d.text((x - 50, y - 26), "BOOT", font=font(36, "sfx"), fill=INK)
        d.line((x, y + 46, x, y + 64), fill=INK, width=8)
        d.line((x - 30, y + 66, x + 30, y + 66), fill=INK, width=8)
    else:         # LED strip blinking red
        blink = on and int(a * 8) % 2 == 0
        led_strip(img, STRIP_X0, STRIP_X1, STRIP_Y, RED, 1.0 if blink else 0.05, t, n=12)


def _msg(img, kind, points, p, label):
    if kind == "mqtt":
        mqtt_msg(img, points, p, label)
    elif kind == "knx":
        telegram(img, points, lerp(0.05, 1.0, p), label, trail=False)
    elif kind == "wled":
        wled_msg(img, points, p, label)
    elif kind == "wol":
        tagged_msg(img, points, p, label, NIGHT, WHITE, "WOL", NIGHT)


def _cell(k, t):
    label, bg, kin, min_, kout, mout, *_rest, sfx = RULES[k]
    img = Image.new("RGB", (CW, CH), bg)
    d = ImageDraw.Draw(img)
    d.rectangle((0, CH - 22, CW, CH), fill=lerp_color(bg, INK, 0.45))
    tau = t - STARTS[k]

    _target(img, k, t, tau - L_FX)
    in_act = L_IN[0] <= tau < L_IN[1] + 0.1
    out_act = L_OUT[0] <= tau < L_OUT[1] + 0.1
    if kin == "mqtt":
        net_line(img, PATH_IN, lerp_color(BLUE, SKY_DAY, 1.0 if in_act else 0.0))
    else:
        bus_line(img, PATH_IN, 1.0 if in_act else 0.0, width=8)
    out_path = PATH_STRIP if kout == "wled" else PATH_OUT
    if kout == "knx":
        bus_line(img, out_path, 1.0 if out_act else 0.0, width=8)
    else:
        net_line(img, out_path, lerp_color(lerp_color(bg, WHITE, 0.3), WHITE, 1.0 if out_act else 0.0))
    _mini_hub(img, L_IN[1] <= tau < L_OUT[1] + 0.1)
    _icon(img, k, tau >= 0)
    caption(img, label, (12, 10), size=30, pad=12)

    if 0 <= tau < 0.6:
        burst(img, sfx, (ICON[0] + 80, ICON[1] - 50), radius=60, scale=pop(tau, 0.0, 0.25), rot=0.3)
    if L_IN[0] <= tau < L_IN[1]:
        _msg(img, kin, PATH_IN, progress(tau, *L_IN), min_)
    if L_OUT[0] <= tau < L_OUT[1] and kout != "push":
        _msg(img, kout, out_path, progress(tau, *L_OUT), mout)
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

    _, _, _, _, _, _, when, tag, mid, then, _ = RULES[active]
    tau = t - STARTS[active]
    step = progress(tau, 0.0, 0.25) + progress(tau, L_IN[1], L_IN[1] + 0.25) + progress(tau, L_FX, L_FX + 0.25)
    flow_strip(img, when, mid, then, step, mid_tag=tag)

    if finale:
        burst(img, "AND MORE!", (640, 288), radius=118, scale=pop(t, T_FINALE, 0.3), rot=0.1)
    panel_border(img)
    return img
