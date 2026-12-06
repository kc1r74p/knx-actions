"""Scene 07: ask your AI. Left: a chat with an AI assistant, "why didn't the garden light come on last night?".
The assistant asks knx-actions over MCP (get_rule), the trace comes back, it answers with the reason and offers
a fix. Right: the dark garden, the server with a read-only lock: it explains, it doesn't switch."""

from style import *  # noqa: F401,F403
from style import _text_size

DURATION = 4.1
EXTRA = 2.0

BG = lerp_color(WALL, PURPLE, 0.18)
CHAT = (40, 40, 650, 570)
HUB = (912, 40, 1128, 150)
GARDEN = (760, 290, 1240, 570)
LINK = [(CHAT[2] + 4, 150), (HUB[0] - 6, 150)]
LINK_BACK = list(reversed(LINK))

T_ASK = 0.15
T_CALL = (0.65, 1.2)
T_TRACE = (1.3, 1.85)
T_ANSWER = 2.0
T_LOCK = 2.7

ASK = "Why didn't the garden\nlight come on last night?"
ANSWER = "Motion at 17:52 was skipped:\nthe rule starts at sunset+15m.\nStart it at sunset instead?"


def pp(t, start, dur=0.35):
    v = pop(t, start, dur)
    return v if v >= 0.15 else 0.0


def chat_window(img, t):
    """Generic AI chat window: title bar, user message right (blue), assistant left (white), typing dots."""
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = CHAT
    d.rounded_rectangle((x0 + 8, y0 + 8, x1 + 8, y1 + 8), radius=22, fill=INK)
    d.rounded_rectangle(CHAT, radius=22, fill=WHITE, outline=INK, width=OUTLINE)
    d.rounded_rectangle((x0, y0, x1, y0 + 64), radius=22, fill=NIGHT, outline=INK, width=OUTLINE)
    d.rectangle((x0 + OUTLINE, y0 + 40, x1 - OUTLINE, y0 + 60), fill=NIGHT)
    for k, c in enumerate((RED, YELLOW, GREEN)):
        d.ellipse((x0 + 22 + k * 30, y0 + 22, x0 + 42 + k * 30, y0 + 42), fill=c, outline=INK, width=3)
    d.text((x0 + 128, y0 + 14), "AI assistant", font=font(28, "sfx"), fill=WHITE)
    # sparkle icon on the right of the title bar
    sx, sy = x1 - 44, y0 + 32
    d.polygon([(sx, sy - 18), (sx + 6, sy - 6), (sx + 18, sy), (sx + 6, sy + 6), (sx, sy + 18), (sx - 6, sy + 6), (sx - 18, sy), (sx - 6, sy - 6)], fill=YELLOW, outline=INK)

    def msg(text, right, top, scale, bg, fg):
        if scale <= 0.01:
            return
        f = font(int(30 * scale))
        w, h = _text_size(text, f)
        pad = 18 * scale
        bx1 = x1 - 28 if right else x0 + 28 + w + 2 * pad
        bx0 = bx1 - w - 2 * pad
        d.rounded_rectangle((bx0 + 5, top + 5, bx1 + 5, top + h + 2 * pad + 5), radius=18, fill=INK)
        d.rounded_rectangle((bx0, top, bx1, top + h + 2 * pad), radius=18, fill=bg, outline=INK, width=4)
        d.multiline_text((bx0 + pad, top + pad - 5 * scale), text, font=f, fill=fg, spacing=6)

    msg(ASK, True, y0 + 92, pp(t, T_ASK), BLUE, WHITE)
    if T_CALL[0] <= t < T_ANSWER:  # thinking: three bouncing dots, plus the tool it is using
        for k in range(3):
            yy = y0 + 250 - 8 * max(0.0, math.sin(t * 10 - k * 0.9))
            d.ellipse((x0 + 40 + k * 30, yy - 9, x0 + 58 + k * 30, yy + 9), fill=GREY, outline=INK, width=2)
        d.text((x0 + 150, y0 + 234), "using knx-actions ...", font=font(24, "mono"), fill=lerp_color(GREY, INK, 0.4))
    a = pp(t, T_ANSWER)
    msg(ANSWER, False, y0 + 222, a, lerp_color(GREEN, WHITE, 0.75), INK)
    if t >= T_ANSWER + 0.35:  # the YAML draft the assistant offers
        rule_card(img, ["if: { between:", '    [sunset, "23:00"] }'], (x0 + 28, y0 + 368), title="DRAFT: VALID", scale=pp(t, T_ANSWER + 0.35, 0.3), accent=YELLOW)


def garden(img, t):
    """Night garden through a window: a post lamp that stayed dark, a question mark over it."""
    x0, y0, x1, y1 = GARDEN
    window(img, GARDEN, NIGHT, moon=(x1 - 90, y0 + 70), stars=True)
    d = ImageDraw.Draw(img)
    gy = y1 - 50
    d.rectangle((x0 + OUTLINE + 4, gy, x1 - OUTLINE - 4, y1 - OUTLINE - 4), fill=lerp_color(KNX_GREEN, NIGHT, 0.55))
    px = x0 + 130
    d.rectangle((px - 8, gy - 120, px + 8, gy), fill=INK)
    d.polygon([(px - 34, gy - 120), (px + 34, gy - 120), (px + 22, gy - 175), (px - 22, gy - 175)], fill=lerp_color(GREY, NIGHT, 0.3), outline=INK)
    d.polygon([(px - 40, gy - 175), (px + 40, gy - 175), (px, gy - 204)], fill=INK)
    q = 1 - progress(t, T_ANSWER, T_ANSWER + 0.3)  # the question is answered
    if q > 0.05:
        f = font(int(90 * q), "sfx")
        d.text((px + 50, gy - 215), "?", font=f, fill=YELLOW, stroke_width=6, stroke_fill=INK)


def lock_badge(img, center, scale):
    """Padlock with a 'read-only' tag: MCP can look, not switch."""
    if scale <= 0.01:
        return
    d = ImageDraw.Draw(img)
    cx, cy = center
    s = scale
    d.arc((cx - 22 * s, cy - 44 * s, cx + 22 * s, cy + 4 * s), 180, 360, fill=INK, width=max(3, int(10 * s)))
    d.line((cx - 22 * s, cy - 20 * s, cx - 22 * s, cy), fill=INK, width=max(3, int(10 * s)))
    d.line((cx + 22 * s, cy - 20 * s, cx + 22 * s, cy), fill=INK, width=max(3, int(10 * s)))
    d.rounded_rectangle((cx - 34 * s + 5, cy - 4 * s + 5, cx + 34 * s + 5, cy + 46 * s + 5), radius=8, fill=INK)
    d.rounded_rectangle((cx - 34 * s, cy - 4 * s, cx + 34 * s, cy + 46 * s), radius=8, fill=YELLOW, outline=INK, width=4)
    d.ellipse((cx - 7 * s, cy + 12 * s, cx + 7 * s, cy + 26 * s), fill=INK)
    f = font(int(26 * s), "sfx")
    label = "READ-ONLY"
    tw, th = _text_size(label, f)
    x0 = cx + 46 * s
    d.rounded_rectangle((x0, cy - 2 * s, x0 + tw + 24 * s, cy + th + 18 * s), radius=10, fill=WHITE, outline=INK, width=4)
    d.text((x0 + 12 * s, cy + 2 * s), label, font=f, fill=KNX_GREEN)


def frame(t: float) -> Image.Image:
    img = canvas(BG)
    halftone(img, PURPLE, spacing=26, radius=3, opacity=0.12)
    garden(img, t)

    talking = T_CALL[0] - 0.1 < t < T_TRACE[1] + 0.1
    net_line(img, LINK, PURPLE if talking else GREY)
    look = -1.0 if talking else -0.3
    hub_box(img, HUB, look=look, blink=T_TRACE[1] < t < T_TRACE[1] + 0.12)
    lock_badge(img, (HUB[0] + 34, HUB[3] + 64), pp(t, T_LOCK, 0.3))

    chat_window(img, t)
    if T_CALL[0] <= t < T_CALL[1]:
        tagged_msg(img, LINK, progress(t, *T_CALL), "get_rule", PURPLE, WHITE, "MCP", PURPLE)
    if T_TRACE[0] <= t < T_TRACE[1]:
        tagged_msg(img, LINK_BACK, progress(t, *T_TRACE), "trace", YELLOW, INK, "MCP", PURPLE)

    step = progress(t, T_ASK, T_ASK + 0.3) + progress(t, T_CALL[0], T_CALL[0] + 0.3) + progress(t, T_ANSWER, T_ANSWER + 0.3)
    flow_strip(img, "you ask your AI", "rule + trace", "answer + draft", step, mid_tag="MCP")
    panel_border(img)
    return img
