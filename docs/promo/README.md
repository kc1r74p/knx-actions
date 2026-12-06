# Promo animation

`knx-actions.gif` (README) and `knx-actions.mp4` (sharing) are rendered from code: comic-style scenes drawn
with Pillow, one file per scene in [scenes/](scenes/), all built from the shared helpers in [style.py](style.py).

## Render

Runs in a throwaway container (Python + Pillow + ffmpeg), so nothing is installed locally:

```sh
cd docs/promo
docker build -t knx-promo-render -f Dockerfile.render .

# full render -> knx-actions.gif + knx-actions.mp4 (at most 60 s)
docker run --rm -v "$PWD:/work" -v /path/to/fonts:/fonts:ro knx-promo-render

# stills of one scene, for checking -> preview/ (gitignored)
docker run --rm -v "$PWD:/work" -v /path/to/fonts:/fonts:ro knx-promo-render --preview 03 --times 0,1.5,3.9

# contact sheet of all scenes -> preview/contact.png
docker run --rm -v "$PWD:/work" -v /path/to/fonts:/fonts:ro knx-promo-render --contact
```

On Windows (Git Bash): `-v "$(pwd -W):/work" -v "C:/Windows/Fonts:/fonts:ro"`.

Fonts are not in the repo: the render uses Arial, `arialbd.ttf` (captions, code) and `ariblk.ttf` (Arial Black:
titles, sound effects), from the mounted font folder, and falls back to Pillow's default font without them.

## Add or change a scene

A scene is `scenes/NN_name.py` (played in `NN` order) with:

```python
from style import *
DURATION = 3.0                      # seconds
def frame(t: float) -> Image.Image: # t in [0, DURATION), returns a 1280x720 RGB image
    img = canvas(WALL)
    ...
    panel_border(img)
    return img
```

`render.py` adds `EXTRA` (3 s, or the scene's own `EXTRA`) to every scene: half of it slows the scene down evenly, half holds its last frame,
so viewers have time to read. Write `DURATION` and the beats at normal speed; previews (`--preview`) use scene time.

Use the palette and helpers from `style.py` (caption, bubble, burst, rule_card, person, lamp, window, ...) so
everything stays in one look. Frames are drawn at 1280x720 and downscaled to 640x360 at 12 fps.
