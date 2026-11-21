# Library

Everything here is a plain file. A file with the same id in `CUTROOM_HOME/library/` overrides the built-in one.

| Folder | One item is | Read by |
|---|---|---|
| `scenes/<id>/` | `scene.json` + `index.html` + any assets | title cards, graphics, caption presets |
| `styles/<id>.json` | colours, fonts, motion feel, caption look | every scene; fonts go in `styles/fonts/` with their licence |
| `formats/<id>.json` | size, fps, duration range, safe areas, caption defaults, pacing advice | scenes and the editing agent |

The exact fields are the zod schemas in `src/scenes/library.ts`. Mistakes are reported with the file and field.

## Looks

Three looks were made for whole videos. Each has a style and a guide in `rules/` with the script shape, the scenes and example calls. The guide names its style, and `create_edit` uses it when no style is given.

| Look | Style | Guide | What makes it |
|---|---|---|---|
| Narrated story in 9:16 | `story-short` | `story-short` | 3D characters large in the frame, `meaning-pop` captions in the upper middle, coloured by meaning, a new shot every two seconds |
| Something explained in one 3D world | `block-world` | `3d-explainer` | `world-tour`, whips, labelled blocks, a near-black surround |
| A person with a screen recording | `blueprint` | `clean-presenter` | blue moving backdrop, layout `corner` with the presenter's `move`, `statement` and `step-grid` cards |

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
- **Prop types**: `text`, `number`, `boolean`, `color`, `choice` (with `options`), `list`, `image`, `any`. An `image` prop takes the id of an imported image and arrives as a ready URL. `skin` (a Minecraft-style skin PNG, imported like any image) and `model` (a file name) are for 3D scenes, see below.
- **`speech`** in `mount`, when the page mentions it: the words spoken while the scene is up, `[{ text, start, end }]`, timed from the scene's start.
- **Assets** in the scene folder, by relative path.
- **`cutroom.sound(name, at, { volume, pan })`** in `mount` plays a built-in sound `at` seconds from the scene's start. Use the same number that starts the movement, so that they stay together when the duration changes. Names: every sound of `sfx`, and `send`, `key`, `space` and `return`, which are another key press each time. `volume` is 0 to 1 (default 0.6; 0.15 to 0.25 is enough for an accent), `pan` -1 to 1. At most 600 sounds. In `scene.json`, `"sounds": "part"` says that the shot is made with them (`typing-shot`); otherwise they are accents, which a style turns down or off with `sounds` (0 in `paper`, 0.6 in `blueprint`). `volume` on the overlay goes before the style; 0 is silent. The mix and the editor file get the sounds by themselves.

- **`cutroom.arrange(element, layout, { position, prefer, sizes, last, most })`** is `fit` and `place` in one, and what most scenes should use. `layout(room, scale)` sets the content for a height of `room` pixels and is called once for each size tried. Over footage the block goes to a clear place; as the whole picture it grows until it fills the frame.
- **`whole`** in `mount`, and the class `whole` on the page: nothing but the backdrop is under the scene, because the clip is only a voice. Write a second design for it under `.whole`: larger type, no card behind it, something that keeps the frame full. Exit animations do not play then, as the next picture replaces this one. The renderer adds a slow push.

### Backdrops
A style's `backdrop` is a looping full-frame scene, `backdrop` by default, whose prop `look` is one of `glow`, `blueprint`, `pixels`, `rays`, `paper`, `blobs`, `bench`, `night`. It is drawn once for each style and format and then reused. It appears
- under every 2D scene that is the whole picture;
- under scenes with `"backdrop": true` in `scene.json` (`statement`, `step-grid`), also over footage, fading in and out with them. With `"everywhere": true` in the style, all scenes with the tag `full-screen` do the same;
- behind footage with layout `fit` or `medium` and `background: "style"`, which is the default in styles with `everywhere`.

A backdrop of your own is a scene with `data-loop` on the root element that ends as it began.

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

## 3D scenes

Set `"stage": true` in `scene.json` and the page can import `stage`: a three.js world with light, shadows, motion blur, a camera that frames people by itself, and blocky actors who walk, talk and look at things. Copy a scene from the table and change it, or start from this one:

```json
{ "description": "Somebody hears bad news", "stage": true, "duration": 4, "props": { "line": { "type": "text", "default": "We lost the save file." } } }
```

```html
<script type="module">
  import { stage } from "stage";
  let s;
  window.scene = {
    async mount(input) {
      s = await stage(input, { set: "room", look: "warm" });
      const mia = await s.person("mia", { at: [-.7, 0, 0], face: .4 }), kai = await s.person("kai", { at: [.7, 0, 0], face: -.4 });
      const [line] = s.lines([{ text: input.props.line }]);       // timed to the voice, or spread out when there is none
      mia.look(kai).say(line.words);
      kai.look(mia).feel("shocked", { at: line.end }).act("facepalm", { at: line.end + .3 });
      s.shots([
        { at: 0, on: [mia, kai], size: "medium", yaw: -12 },
        { at: line.end, on: kai, size: "close", yaw: 14, move: "whip" },
      ]);
    },
    update(t) { s.draw(t); },
  };
</script>
```

| Scene | For |
|---|---|
| `character-scene` | one person on a set, doing one or several things; also over footage with `set: "none"` |
| `dialogue-3d` | two people talking, with cuts to whoever speaks |
| `react-card` | somebody reads a comment or screenshot and reacts |
| `object-spin` | an object, a logo turned into a solid, or your own model on a podium |
| `title-3d` | words that fall into a world |
| `world-tour` | starts inside a flat title, pulls back to show the world around it, then whips from set to set |

Distances are in metres: people are about 1.8 tall, stand on y = 0 and face +z, towards the camera. Calls in `mount` only write down what happens when. Every time is in seconds from the scene's start.

- **`stage(input, { set, look, light, setOptions, captions, blur, seed })`**. Sets: `studio`, `room`, `classroom`, `island`, `rooftop`, `machines`, `grid`, `none` (transparent). Looks: `day`, `warm`, `night`, `stage`, `studio`, `neon`. More places: `s.set(name, { at: [40, 0, 0], look })`, far enough apart; each has its own light.
- **`s.person(name or look, { at, face, size, extra })`**. Cast: `kai`, `mia`, `rex`, `zoe`, `boss`, `dev`, `guard`, `nova`, `sam`, `bit`. Give `{ name: "kai", shirt: "#d33" }` to change clothes, `{ skinFile }` or `{ modelFile }` for your own. `extra: true` is for a crowd.
- **On a person**, all chainable: `act(action, { at, for, target })`, `walk([x, 0, z], { at, for })`, `run`, `turn`, `look(target, { at })`, `feel(name, { at })`, `say(words)`, `hold(prop)`. Actions and feelings are listed in `src/scenes/three/people.js` and `face.js`; an action can also be your own function of time. Wrong names fail with the list of right ones.
- **Things**: `s.prop(name, { at, face, size })`, `s.card({ text, title, author, image, kind }, { at, enter, from, until })`, `s.text(words, { size, color, side })`, `s.extrude(imageUrl)`, `s.bubble(text, person)`, `s.model(url, { at, height })`, `s.flash({ at, color })`. `s.each((t) => ...)` moves anything; it must depend only on `t`.
- **`s.shots([{ at, on, size, yaw, pitch, move, drift }])`**. `on` is a person, card, object, point or a list. Sizes: `close`, `medium`, `full`, `wide`, and `fill` to start inside a card. Moves: `cut`, `ease`, `whip`, `pull`. Framing keeps faces clear of captions and platform buttons. In 9:16 people fill the frame and only the face has to be clear. A shot that lasts longer than about two seconds gets a second view by itself; `steady: true` prevents that. `s.over(person, at)` is the shot for somebody who has fallen: from above, on the face.

What makes a shot look made and not default: put the camera at an angle (`yaw` 10 to 25), let people look at each other or at the thing and not at the viewer all the time, give one clear action per line, change size between shots, and use the whip for a change of place only.

A 3D scene that covers the frame is captured as a high-quality JPEG of every frame, on the graphics chip. Expect 35 to 45 ms a frame for a draft and 55 to 75 ms for a 1080p final, more in a crowded world. Without a usable graphics chip it is drawn by the processor, several times slower, and the render says so.

### Your own characters
- **Skins**: import the PNG (64x64 or 64x32, or a larger square of the same layout) and pass its media id as `skin`.
- **Models**: put a `.glb` in `library/models` in the Cutroom home folder and pass its file name as `model`. Its own animations are used for the action with the same name (`Walk`, `Wave`, `Idle`). If the joints have usual names (Mixamo, Blender, Roblox R15), the other actions move it too. Files must hold everything inside: links to other files, compressed meshes (Draco, meshopt) and very large models are refused with the reason.
- **Roblox avatars**: Roblox gives 3D avatars only to signed-in apps, so Cutroom cannot fetch one by name. In Roblox Studio, turn on glTF export under File > Beta Features, select the character, then right-click > Save / Export > Export as glTF. If that gives several files, open them in Blender and export one `.glb`. Studio does not export animations, nor items you do not own the rights to. Not yet tried with a real avatar.
- Only use characters you may use. Cutroom ships none from any game.

## Caption presets
A caption preset is a scene with a `words` list prop, and usually `position` (`top`, `upper`, `middle`, `lower`; `--upper` is the line that upper captions are centred on). It is mounted once for each group of words. Every word is `{ text, start, end, emphasis, tone }`, in seconds from the start of the group, already on whole frames. `tone` is `good`, `bad` or `name`, or missing: set by hand in `captions.colors`, or found by itself in styles with `caption.meaning` (amounts and wins, losses and dangers, names; words are recognised in English only, amounts in any language). `caption.tones` holds the colours. Take the look from `style.caption`. A style can bring its own caption defaults in `captions` (`preset`, `position`, `maxWords`). Be fully visible on the first frame: a fade-in makes captions late. `scenes/bold-pop` is the reference.

## Check it
`renderStill(projectId, timeline, t)` returns one finished frame. Look at the entrance, the hold and the exit, in 9:16 and 16:9, with a short and a long text. `scripts/gallery.ts check` does this for every built-in scene, over footage and as the whole picture, with captions low and in the upper middle; `scripts/gallery.ts sheet <id> --whole --captions upper` draws it.
