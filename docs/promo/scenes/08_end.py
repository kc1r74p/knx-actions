"""08 - End card, calm: logo, tagline, open-source line appear one at a time, hold, red iris into the loop."""

from style import *

DURATION = 4.0
EXTRA = 1.0       # short hold: the loop starts right after the iris

RAY = lerp_color(PURPLE, BLUE, 0.35)


def sfx_text(img, parts, center, size, scale=1.0, rot=0.0, sw=9, shadow=12):
    """Impact text with ink stroke + drop shadow. parts = [(text, color), ...] drawn side by side."""
    if scale <= 0.01:
        return
    f = font(max(8, int(size * scale)), "sfx")
    sw = max(2, int(sw * scale))
    sh = int(shadow * scale)
    full = "".join(p for p, _ in parts)
    l, tp, r, b = f.getbbox(full, stroke_width=sw)
    layer = Image.new("RGBA", (r - l + sh + 30, b - tp + sh + 30), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ox, oy = 15 - l, 15 - tp
    ld.text((ox + sh, oy + sh), full, font=f, fill=INK, stroke_width=sw, stroke_fill=INK)
    x = ox
    for p, col in parts:
        ld.text((x, oy), p, font=f, fill=col, stroke_width=sw, stroke_fill=INK)
        x += f.getlength(p)
    if rot:
        layer = layer.rotate(rot, expand=True, resample=Image.BICUBIC)
    img.paste(layer, (int(center[0] - layer.width / 2), int(center[1] - layer.height / 2)), layer)


def centered_box(img, lines, cy, size, bg, fg=INK, kind="comic", scale=1.0, pad=22):
    if scale <= 0.01:
        return
    f = font(max(8, int(size * scale)), kind)
    d = ImageDraw.Draw(img)
    text = "\n".join(lines)
    l, tp, r, b = d.multiline_textbbox((0, 0), text, font=f, spacing=8, align="center")
    w, h = r - l, b - tp
    p = pad * scale
    x0, y0 = W / 2 - w / 2 - p, cy - h / 2 - p
    x1, y1 = W / 2 + w / 2 + p, cy + h / 2 + p
    d.rectangle((x0 + 8, y0 + 8, x1 + 8, y1 + 8), fill=INK)
    d.rectangle((x0, y0, x1, y1), fill=bg, outline=INK, width=OUTLINE)
    d.multiline_text((W / 2 - w / 2 - l, cy - h / 2 - tp), text, font=f, fill=fg, spacing=8, align="center")


def frame(t: float) -> Image.Image:
    img = canvas(PURPLE)
    d = ImageDraw.Draw(img)
    cx, cy = 640, 170
    n = 18
    rot = -t * 0.12
    for i in range(n):
        a0 = rot + i * 2 * math.pi / n
        a1 = a0 + math.pi / n
        d.polygon([(cx, cy), (cx + 1700 * math.cos(a0), cy + 1700 * math.sin(a0)), (cx + 1700 * math.cos(a1), cy + 1700 * math.sin(a1))], fill=RAY)
    halftone(img, WHITE, spacing=26, radius=4, opacity=0.18)

    # one element at a time: logo (0.0-0.4), tagline (0.5-0.85), features (1.0-1.3); hold to 3.65
    sfx_text(img, [("knx", RED), ("-actions", WHITE)], (cx, cy), 150, scale=pop(t, 0.0, 0.4), rot=-4)
    centered_box(img, ["The smart home you wanted,", "with the KNX you already have."], 362, 54, YELLOW, scale=pop(t, 0.5, 0.35))
    sp = progress(t, 1.0, 1.3)
    if sp > 0:
        centered_box(img, ["KNX + Modbus + MQTT + WLED + Hue + Webhooks", "presence · PV surplus · grid outages · verified writes", "Open source · MIT · no vendor lock-in"], lerp(H + 160, 575, sp), 34, NIGHT, fg=WHITE, kind="mono", pad=18)

    # iris wipe to red -> loops into the title card
    ip = progress(t, 3.65, 3.97)
    if ip > 0:
        r = lerp(0, 820, ip)
        d = ImageDraw.Draw(img)
        d.ellipse((W / 2 - r, H / 2 - r, W / 2 + r, H / 2 + r), fill=RED, outline=INK, width=OUTLINE * 2)

    panel_border(img)
    return img
