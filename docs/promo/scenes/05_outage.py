"""Scene 05: power outage. Lightning hits the pole, the meter reads 0 V (Modbus), the house goes dark, but
knx-actions, the network and KNX run on a UPS: emergency light on over KNX and a push alert. Power returns;
knx-actions waits until the grid has been stable for 15 minutes before the heat pump may start again
(staged return, heavy loads last)."""

from style import *  # noqa: F401,F403

DURATION = 7.0

OUT_X = 420                      # outdoor | utility room
ROOM_X = 820                     # utility room | living room
NIGHT_SKY = lerp_color(NIGHT, INK, 0.2)
UTIL = lerp_color(WALL, GREY, 0.35)
LIVING = WALL
POLE = (190, 110)
METER = (450, 70, 690, 200)
HUB = (532, 300, 712, 410)
UPS = (504, 420, 744, 512)
EMERG = (1056, 110, 1244, 168)
LAMP_X = 990
HP = (1000, 420, 1200, 556)

MAINS = [POLE, (OUT_X, 150), (METER[0], 150)]
MODBUS = [(570, METER[3] + 4), (570, 250), (610, 250), (610, HUB[1] - 4)]
BUS_EMERG = [(HUB[2] + 4, 330), (790, 330), (790, 139), (EMERG[0] - 4, 139)]
BUS_HP = [(HUB[2] + 4, 390), (950, 390), (950, 488), (HP[0] - 4, 488)]

T_ZAP = 0.6
T_READ = (0.9, 1.4)
T_DOWN = 1.45
T_KNX = (1.6, 2.2)
T_TOAST = 2.3
T_BACK = 3.5
T_STABLE = (3.7, 5.0)
T_EMERG_OFF = 4.1
T_KNX2 = (5.1, 5.7)
T_HP = 5.7


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def pole(img, x, y):
    d = ImageDraw.Draw(img)
    d.rectangle((x - 12, y, x + 12, 560), fill=lerp_color(FLOOR, INK, 0.4), outline=INK, width=4)
    d.rectangle((x - 70, y + 12, x + 70, y + 30), fill=lerp_color(FLOOR, INK, 0.4), outline=INK, width=4)
    for sx in (-56, 0, 56):
        d.ellipse((x + sx - 9, y - 4, x + sx + 9, y + 14), fill=WHITE, outline=INK, width=3)


def emergency_light(img, box, on):
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = box
    if on > 0.01:
        over = Image.new("RGBA", img.size, (0, 0, 0, 0))
        ImageDraw.Draw(over).polygon([(x0, y1), (x1, y1), (x1 + 140, 600), (x0 - 200, 600)], fill=(220, 240, 255, int(120 * on)))
        over = over.filter(ImageFilter.GaussianBlur(14))
        img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))
        d = ImageDraw.Draw(img)
    d.rectangle((x0 + 5, y0 + 5, x1 + 5, y1 + 5), fill=INK)
    d.rectangle(box, fill=lerp_color((200, 210, 200), (235, 255, 240), on), outline=INK, width=OUTLINE)
    d.text((x0 + 12, y0 + 12), "EMERGENCY", font=font(22, "sfx"), fill=lerp_color(GREY, KNX_GREEN, on))


def frame(t: float) -> Image.Image:
    grid = 0.0 if T_ZAP <= t < T_BACK else 1.0
    img = canvas(LIVING)
    d = ImageDraw.Draw(img)

    # outdoor, utility room, living room
    d.rectangle((0, 0, OUT_X, 600), fill=NIGHT_SKY)
    for i in range(10):
        sx, sy = 30 + (i * 137) % 360, 20 + (i * 71) % 200
        d.text((sx, sy), "*", font=font(24), fill=YELLOW)
    d.rectangle((0, 560, OUT_X, 600), fill=lerp_color(GREEN, NIGHT, 0.6), outline=INK, width=OUTLINE)
    d.rectangle((OUT_X, 0, ROOM_X, 600), fill=UTIL)
    d.rectangle((ROOM_X, 560, W, 600), fill=FLOOR, outline=INK, width=OUTLINE)
    d.rectangle((OUT_X, 560, ROOM_X, 600), fill=lerp_color(FLOOR, GREY, 0.5), outline=INK, width=OUTLINE)

    pole(img, *POLE)
    power_line(img, MAINS, grid)
    if T_ZAP <= t < T_ZAP + 0.5:
        lightning(img, (POLE[0] + 60, 0), (POLE[0] + 10, POLE[1]), scale=1.0)
        burst(img, "ZAP!", (POLE[0] + 110, POLE[1] + 70), radius=80, color=YELLOW, text_color=RED, scale=pp(t, T_ZAP, 0.25), rot=0.2)

    readout(img, METER, "230 V" if grid else "0 V", "METER  L1", color=GREEN if grid else RED)

    # living room: ceiling lamp follows the grid, heat pump outside the window
    lamp_on = grid
    lamp(img, LAMP_X, 14, lamp_on * 0.9, scale=0.6)
    hp_run = 1.0 if (t < T_ZAP or t >= T_HP) else 0.0
    heat_pump(img, HP, hp_run, t)

    # darkness while the grid is down (the UPS-powered parts stay visible)
    dark = 0.5 * (1 - grid) if t >= T_ZAP else 0.0
    if dark:
        overlay(img, INK, dark)
    on_batt = 1.0 if T_ZAP + 0.2 <= t < T_BACK else 0.0
    ups_box(img, UPS, on_batt, t)                 # on the UPS: drawn after the darkness, stays visible
    emerg = progress(t, T_KNX[1], T_KNX[1] + 0.2) * (1 - progress(t, T_EMERG_OFF, T_EMERG_OFF + 0.3))
    emergency_light(img, EMERG, emerg)

    def lit(a, b):
        return progress(t, a - 0.15, a) * (1 - progress(t, b, b + 0.25))
    net_line(img, MODBUS, lerp_color(GREY, ORANGE, lit(*T_READ)))
    bus_line(img, BUS_EMERG, active=lit(*T_KNX))
    bus_line(img, BUS_HP, active=lit(*T_KNX2))
    look = 0.0
    if T_READ[0] < t < T_READ[1] + 0.2:
        look = -0.6
    elif t > T_KNX[0]:
        look = 1.0
    hub_box(img, HUB, look=look, blink=T_DOWN < t < T_DOWN + 0.12)

    if T_READ[0] <= t < T_READ[1]:
        modbus_msg(img, MODBUS, progress(t, *T_READ), "L1 = 0 V", tag="Modbus")
    if T_KNX[0] <= t < T_KNX[1]:
        telegram(img, BUS_EMERG, progress(t, *T_KNX), "1/9/1 = ON", trail=False)
    if T_KNX2[0] <= t < T_KNX2[1]:
        telegram(img, BUS_HP, progress(t, *T_KNX2), "heat pump ON", trail=False)

    if T_DOWN <= t < T_BACK:
        caption(img, "GRID DOWN", (lerp(-400, 30, pop(t, T_DOWN, 0.3)), 470), bg=RED, size=40)
        caption(img, "on battery", (UPS[0] + 4, UPS[3] + 12), bg=YELLOW, size=24, pad=8)
    if T_TOAST <= t < T_BACK:
        phone_toast(img, "Power outage:\nL1 = 0 V", (110, 170), scale=0.66 * pp(t, T_TOAST, 0.3))
    if t >= T_BACK:
        hold = progress(t, *T_STABLE)
        timer_ring(img, (300, 290), hold, "stable!" if hold >= 1 else f"{15 - int(hold * 15)} min", sub="grid stable 15 min", color=GREEN)
        if t < T_BACK + 0.5:
            burst(img, "BACK!", (POLE[0] + 110, POLE[1] + 40), radius=70, color=GREEN, text_color=INK, scale=pp(t, T_BACK, 0.25), rot=-0.2)
    if t >= T_HP:
        burst(img, "WHIRR", (HP[0] + 60, HP[1] - 50), radius=62, scale=pp(t, T_HP, 0.3), rot=0.15) if t < T_HP + 0.7 else None
        caption(img, "heavy loads last", (840, 300), bg=YELLOW, size=28, pad=10)

    d = ImageDraw.Draw(img)
    for x in (OUT_X, ROOM_X):
        d.line((x, 0, x, 600), fill=INK, width=14)

    if t < T_BACK:
        step = progress(t, T_DOWN, T_DOWN + 0.3) + progress(t, T_DOWN + 0.2, T_DOWN + 0.5) + progress(t, T_TOAST, T_TOAST + 0.3)
        flow_strip(img, "grid down", "on the UPS", "light + push", step, mid_tag="STILL RUNNING")
    else:
        step = progress(t, T_BACK, T_BACK + 0.3) + progress(t, T_STABLE[1], T_STABLE[1] + 0.3) + progress(t, T_HP, T_HP + 0.3)
        flow_strip(img, "grid back", "for 15 min", "heat pump on", step, mid_tag="STABLE")
    panel_border(img)
    return img
