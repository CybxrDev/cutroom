# Library

Everything here is a plain file. A file with the same id in `CUTROOM_HOME/library/` overrides the built-in one.

| Folder | One item is | Read by |
|---|---|---|
| `scenes/<id>/` | `scene.json` + `index.html` + any assets | title cards, graphics, caption presets |
| `styles/<id>.json` | colours, fonts, motion feel, caption look | every scene; fonts go in `styles/fonts/` with their licence |
| `formats/<id>.json` | size, fps, duration range, safe areas, caption defaults, pacing advice | scenes and the editing agent |

The exact fields are the zod schemas in `src/scenes/library.ts`. Mistakes are reported with the file and field.

## Write a scene

`library/scenes/lower-third/scene.json`

```json
{
  "description": "Name and role, sliding in at the bottom left.",
  "tags": ["lower-third"],
  "duration": 4,
  "props": {
    "name": { "type": "text", "default": "Your name" },
    "role": { "type": "text", "default": "" }
  }
}
```

`library/scenes/lower-third/index.html` (no `<html>` or `<head>` needed)

```html
<style>
  .box { position: absolute; left: var(--safe-left); bottom: var(--safe-bottom);
    padding: calc(24 * var(--u)) calc(36 * var(--u)); border-radius: var(--radius); background: var(--color-surface);
    animation: in .4s var(--pop) both, out .3s calc(var(--duration) - .3s) var(--ease) forwards; }
  .name { font: var(--weight-heading) calc(56 * var(--u))/1.1 var(--font-heading); }
  .role { font-size: calc(32 * var(--u)); color: var(--color-muted); }
  @keyframes in { from { opacity: 0; transform: translateX(-20%); } }
  @keyframes out { to { opacity: 0; } }
</style>
<div class="box"><div class="name"></div><div class="role"></div></div>
<script>
  window.scene = {
    mount({ props, style, format, duration, face, captions }) {
      document.querySelector(".name").textContent = props.name;
      document.querySelector(".role").textContent = props.role;
    },
    // Optional, for what CSS cannot express: draw the state at t seconds.
    // update(t) {},
  };
</script>
```

Use it in a timeline: `{ "id": "me", "type": "scene", "scene": "lower-third", "at": { "clip": "c2", "offset": 0.3 }, "duration": 4, "props": { "name": "Ali" } }`.

### What you get
- **CSS variables**: `--u` (one design pixel: 1080 of them span the short side, so `calc(56 * var(--u))` looks right in every format), `--w`, `--h`, `--safe-top|right|bottom|left`, `--duration`, `--color-*` and `--font-*`/`--weight-*` from the style, `--radius`, `--ease`, `--pop`, `--pace` (multiply animation lengths by it).
- **`cutroom.words(element, text)`** fills an element with a span for each word and returns them, for words that move one by one. For text set with `textContent`, give the element `white-space: pre-line`. Either way, line breaks in the text stay.
- **`cutroom.fit(element, { width, height })`** shrinks text until it fits. Call it at the end of `mount`; long titles will happen.
- **`face` and `captions`** in `mount`: what else is on screen while the scene is up, each a `{ x, y, w, h }` in fractions of the frame, or `null`. `face` covers the main face with hair and chin for the scene's whole duration. `captions` is an estimate. Faces are looked for only when the page mentions `face` or `cutroom.place`, and not in gameplay or screen recordings.
- **`cutroom.place(element, { prefer })`** moves an absolutely positioned element to the first clear place in the safe area. `prefer` is a list such as `["top", "bottom"]` or `["bottom-left", "bottom-right"]`; after those it tries right above and below the face and captions. It returns `{ position, clear }`. Call it after `fit`; when `clear` is false, make the element smaller and place it again, as `title-pop` does.
- **Prop types**: `text`, `number`, `boolean`, `color`, `choice` (with `options`), `list`, `image`, `any`. An `image` prop takes the id of an imported image and arrives as a ready URL.
- **Assets** in the scene folder, by relative path.

### Rules
- **Animate with CSS keyframes, WAAPI or `update(t)`.** The renderer moves animations to each frame's time. CSS transitions are off, `requestAnimationFrame` never fires, and `Date.now()`, `performance.now()` and `Math.random()` are replaced with repeatable versions.
- **Frames may be drawn out of order.** `update(t)` must depend only on `t`, never on the previous call.
- **There is no network.** Put fonts, images and scripts in the folder.
- **Insert text with `textContent`**, not `innerHTML`: props may hold anything the speaker said.
- **Set `"captions": "hide"`** in `scene.json` for full-screen scenes, so captions do not cover them.

### Keep it fast
Only the area that is painted is captured, and identical frames are captured once: a title that holds still for three seconds costs one frame.
- `::before` and `::after` make the whole frame count as painted. Use real elements.
- A `<canvas>` is captured on every frame.
- Endless motion (a slow drift, a pulsing glow) is captured on every frame. Let things come to rest.

## Caption presets
A caption preset is a scene with a `words` list prop, and usually `position` (`top`, `middle`, `lower`). It is mounted once for each group of words. Every word is `{ text, start, end, emphasis }`, in seconds from the start of the group, already on whole frames. Take the look from `style.caption`. Be fully visible on the first frame: a fade-in makes captions late. `scenes/bold-pop` is the reference.

## Check it
`renderStill(projectId, timeline, t)` returns one finished frame. Look at the entrance, the hold and the exit, in 9:16 and 16:9, with a short and a long text.
