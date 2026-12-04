"""Scene 05: 23:30, the good-night button. Lamps go off one by one, then a big VERIFIED stamp."""

from style import *

DURATION = 3.5

FLOOR_Y = 600
PX, PY = 330, 640              # person feet, facing left
SW_X, SW_Y = 202, 380          # good night switch
LAMPS = (560, 760, 960)
LAMP_OFF = (0.95, 1.2, 1.45)
WIN = (1000, 110, 1230, 360)
T_PRESS = 0.7
DARK_WALL = lerp_color(WALL, NIGHT, 0.6)
DARK_FLOOR = lerp_color(FLOOR, NIGHT, 0.6)


def _stamp(img, t, center, start):
    s = pop(t, start, 0.3)
    if s <= 0.01:
        return
    # big rubber-stamp scale: comes down from 1.8x
    sc = lerp(1.8, 1.0, progress(t, start, start + 0.18)) if t < start + 0.18 else s
    lw, lh = 620, 230
    layer = Image.new("RGBA", (lw, lh), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle((12, 12, lw - 12, lh - 12), radius=26, fill=(*WHITE, 235), outline=(*GREEN, 255), width=16)
    d.rounded_rectangle((32, 32, lw - 32, lh - 32), radius=16, outline=(*GREEN, 255), width=5)
    # check mark drawn as lines
    pts = [(70, 118), (118, 168), (205, 66)]
    d.line(pts, fill=(*INK, 255), width=40, joint="curve")
    d.line(pts, fill=(*GREEN, 255), width=26, joint="curve")
    f = font(104, "sfx")
    l, tp, r, b = d.textbbox((0, 0), "VERIFIED", font=f)
    tx, ty = 236 - l, (lh - (b - tp)) / 2 - tp
    for dx, dy in ((-3, -3), (3, -3), (-3, 3), (3, 3), (0, 5)):
        d.text((tx + dx, ty + dy), "VERIFIED", font=f, fill=(*INK, 255))
    d.text((tx, ty), "VERIFIED", font=f, fill=(*GREEN, 255))
    layer = layer.resize((max(1, int(lw * sc)), max(1, int(lh * sc))), Image.BILINEAR)
    layer = layer.rotate(8, resample=Image.BICUBIC, expand=True)
    img.paste(layer, (int(center[0] - layer.width / 2), int(center[1] - layer.height / 2)), layer)


def frame(t: float) -> Image.Image:
    offs = [progress(t, s, s + 0.12) for s in LAMP_OFF]
    dark = sum(offs) / len(offs)
    wall = lerp_color(WALL, DARK_WALL, dark)
    img = canvas(wall)
    d = ImageDraw.Draw(img)
    d.rectangle((0, FLOOR_Y, W, H), fill=lerp_color(FLOOR, DARK_FLOOR, dark))
    d.line((0, FLOOR_Y, W, FLOOR_Y), fill=INK, width=OUTLINE)

    for i, (x, o) in enumerate(zip(LAMPS, offs)):
        lamp(img, x, 0, 1 - o, scale=0.9)
    window(img, WIN, NIGHT, stars=True, moon=(1170, 290))
    for i, x in enumerate(LAMPS):
        if LAMP_OFF[i] <= t < LAMP_OFF[i] + 0.35:
            # little "OFF" puff as each lamp goes out
            burst(img, "OFF", (x + (80, 80, -40)[i], 230 + 30 * (i == 2)), radius=92, color=NIGHT, text_color=YELLOW,
                  scale=pop(t, LAMP_OFF[i], 0.2), spikes=10, rot=i)


    pressed = T_PRESS <= t < T_PRESS + 0.45
    wall_switch(img, SW_X, SW_Y, on=t < T_PRESS, glow=pressed)
    d = ImageDraw.Draw(img)
    f = font(22, "sfx")
    d.text((SW_X - 52, SW_Y + 62), "GOOD NIGHT", font=f, fill=INK)

    # sleepy person in pyjamas, yawning
    arm = progress(t, 0.2, T_PRESS) * (1 - progress(t, 1.3, 1.7))
    sway = wobble(t, 6, 3)
    person(img, PX + sway, PY, shirt=PURPLE, pants=lerp_color(PURPLE, NIGHT, 0.5), facing=-1, arm=arm,
           eyes_closed=True, mouth="o")
    d = ImageDraw.Draw(img)
    # pyjama stripes on the shirt
    for yy in range(415, 520, 26):
        d.line((PX + sway - 36, yy, PX + sway + 36, yy), fill=lerp_color(PURPLE, WHITE, 0.45), width=6)
    # big yawn mouth
    yawn = 0.5 + 0.5 * math.sin(t * 3.5)
    mx, my = PX + sway - 10, PY - 300 + 27
    d.ellipse((mx - 10, my - 6 - 8 * yawn, mx + 10, my + 10 + 8 * yawn), fill=INK)

    if pressed:
        burst(img, "CLICK!", (SW_X + 20, 210), radius=100, scale=pop(t, T_PRESS, 0.25), rot=0.2)

    clock_badge(img, "23:30", (40, 36), bg=YELLOW)
    bubble(img, "*yaaawn*", (480, 230), (390, 320), size=32, scale=pop(t, 0.1, 0.3) * (1 - progress(t, 0.8, 0.95)))

    rule_card(img, ["then: write 1/1/2 = off", "verify: 1/1/12, retries 2"], (800, 525),
              scale=pop(t, 1.1, 0.35))

    _stamp(img, t, (690, 265), 1.85)
    if t >= 2.3:
        caption(img, "status feedback confirmed -\nno light left behind", (420, 440),
                bg=WHITE, size=26, pad=12)

    panel_border(img)
    return img
