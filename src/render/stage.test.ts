/** 3D scenes through the real renderer. Slow parts are kept small: few frames, small frames. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const home = await mkdtemp(join(tmpdir(), "cutroom-stage-"));
process.env.CUTROOM_HOME = home;
after(() => rm(home, { recursive: true, force: true }));
const fx = await import("./fixtures.ts"), { FFMPEG, ffmpeg, run } = await import("../core/ffmpeg.ts"), { Timeline } = await import("../core/schema.ts"), { renderStill, renderTimeline } = await import("./index.ts"), { captureAll } = await import("./capture.ts");
const { loadFormat, loadScene, loadStyle, resolveProps, sceneFormat, sceneInput } = await import("../scenes/index.ts"), { characterGlb } = await import("../scenes/model-fixture.ts");
await ffmpeg(["-f", "lavfi", "-i", "color=c=0x203040:s=360x640:r=30:d=3", "-f", "lavfi", "-i", "anullsrc", "-shortest", "-c:v", "libx264", "-preset", "ultrafast", join(home, "m.mp4")]);
const id = await fx.project("Stage", { m: { path: join(home, "m.mp4"), duration: 3, width: 360, height: 640, fps: 30 } });
const make = (scene: string, props: object, more: object = {}) => Timeline.parse({ schema: 1, format: { width: 360, height: 640, fps: 30 }, style: "clean", main: [{ id: "a", mediaId: "m", in: 0, out: 2 }], overlays: [{ id: "x", type: "scene", scene, at: { t: 0 }, duration: 2, props }], captions: { enabled: false }, ...more });
const pixel = async (file: string, x: number, y: number, t = 0) => [...(await run(FFMPEG, ["-v", "error", ...(t ? ["-ss", String(t)] : []), "-i", file, "-frames:v", "1", "-vf", `crop=8:8:iw*${x}-4:ih*${y}-4,scale=1:1:flags=area,format=rgb24`, "-f", "rawvideo", "-"])).stdout];
const near = (got: number[], want: number[], by: number) => assert.ok(got.every((v, i) => Math.abs(v - want[i]!) <= by), `${got} is not ${want}`);
const user = async (name: string, html: string, info: object = {}) => { const dir = join(home, "library", "scenes", name); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "scene.json"), JSON.stringify({ description: "", stage: true, props: {}, ...info })); await writeFile(join(dir, "index.html"), html); };
const LOST = /drawn without the graphics chip/;

test("a frame looks the same whatever was drawn before it, and comes out as JPEG", async () => {
  const scene = await loadScene("character-scene"), style = await loadStyle("clean"), props = resolveProps(scene, { action: "celebrate" }), input = sceneInput(style, sceneFormat({ width: 360, height: 640, fps: 30 }), props, 4, { face: null, captions: null, speech: [] });
  const shot = async (from: number, to: number) => { const { captured } = await captureAll([{ scene, style, input, images: {}, imageKey: "", scale: 1, from, to }], join(home, `c${from}-${to}`)); return captured[0]!; };
  const [long, short] = [await shot(30, 36), await shot(35, 36)], last = await readFile(join(long.dir, long.runs.at(-1)!.file!));
  assert.match(long.runs[0]!.file!, /\.jpg$/); assert.deepEqual([long.w, long.h, long.runs.length], [360, 640, 6]);
  assert.ok(last.equals(await readFile(join(short.dir, short.runs[0]!.file!))), "frame 35 depends on the frames before it");
});

test("colours of a 3D scene reach the video unchanged, over the whole frame", async () => {
  await user("flat", `<script type="module">import { THREE } from "stage"; document.body.style.background = "#000"; const r = new THREE.WebGLRenderer({ preserveDrawingBuffer: true }); r.setSize(360, 640); r.domElement.style.cssText = "position:absolute;left:0;top:0"; document.body.append(r.domElement); window.scene = { update() { r.setClearColor(0x20a0e0); r.clear(); } };</script>`);
  const out = join(home, "flat.mp4"); await renderTimeline(id, make("flat", {}), out, { quality: "final" });
  for (const [x, y] of [[.05, .05], [.5, .5], [.95, .95]] as const) near(await pixel(out, x, y, 1), [0x20, 0xa0, 0xe0], 5);
});

test("a scene hears the words spoken while it is up, timed from its own start", async () => {
  await fx.transcript(id, "m", [["Early", .1, .3], ["hello", .9, 1.2], ["there", 1.3, 1.6]]);
  await user("ears", `<div id="d" style="position:absolute;inset:0"></div><script>window.scene = { mount({ speech }) { d.style.background = JSON.stringify(speech) === '[{"text":"hello","start":0.4,"end":0.7},{"text":"there","start":0.8,"end":1.1}]' ? "#00ff00" : "#ff0000"; } };</script>`, { stage: false });
  const t = make("ears", {}); t.overlays[0]!.at = { t: .5 };
  near(await pixel((await renderStill(id, t, 1)).file, .5, .5), [0, 255, 0], 12);
});

test("a skin and a model with its own animation are drawn and move", async () => {
  await mkdir(join(home, "library", "models"), { recursive: true }); await writeFile(join(home, "library", "models", "hero.glb"), characterGlb({ animated: true }));
  // Orange chest of the model, on a blue backdrop. The camera sees it in the middle of the picture.
  const seen = async (props: object, t: number) => (await run(FFMPEG, ["-v", "error", "-i", (await renderStill(id, make("character-scene", { set: "none", shot: "full", talk: false, ...props }), t)).file, "-vf", "scale=90:160,format=rgb24", "-f", "rawvideo", "-"])).stdout;
  const a = await seen({ model: "hero.glb", action: "wave" }, .9), b = await seen({ model: "hero.glb", action: "wave" }, 1.1);
  let orange = 0, moved = 0; for (let i = 0; i < a.length; i += 3) { if (a[i]! > 170 && a[i]! > a[i + 2]! + 70) orange++; if (Math.abs(a[i]! - b[i]!) > 40) moved++; }
  assert.ok(orange > 250, `${orange} orange pixels`); assert.ok(moved > 8, `${moved} pixels moved`);
  await assert.rejects(renderStill(id, make("character-scene", { model: "../hero.glb" }), 0), /needs the name of a \.glb file/);
});

test("without the graphics chip the scene is still drawn, and the result says so", async () => {
  process.env.CUTROOM_GPU = "off";
  try {
    const t = make("object-spin", { object: "gem" }), r = await renderStill(id, t, 1.2);
    assert.match(r.warnings.join(), LOST); const seen = await pixel(r.file, .5, .36); assert.ok(seen[1]! > 90, `colour ${seen} in ${r.file}`);
  } finally { delete process.env.CUTROOM_GPU; }
});

test("a 3D scene has no network and cannot reach files", async () => {
  await user("spy3d", `<div id="d" style="position:absolute;inset:0;background:#0f0"></div><script type="module">import "stage"; window.scene = { async mount() { for (const u of ["http://127.0.0.1:9/x", "https://example.com/", "/three/../page.ts", "/three/%2e%2e/page.ts", "/media/model-x.glb", "file:///etc/hosts"]) { let ok = false; try { ok = (await fetch(u)).ok; } catch {} if (ok) d.style.background = "#f00"; } } };</script>`);
  near(await pixel((await renderStill(id, make("spy3d", {}), .3)).file, .5, .5), [0, 255, 0], 12);
});

test("the 3D example in library/README.md works as written", async () => {
  const text = (await readFile(new URL("../../library/README.md", import.meta.url), "utf8")).split("## 3D scenes")[1]!, block = (kind: string) => text.split("```" + kind + "\n")[1]!.split("```")[0]!;
  await user("example", block("html"), JSON.parse(block("json")));
  const a = await renderStill(id, make("example", {}), .8), b = await renderStill(id, make("example", {}), 1.6);
  assert.deepEqual([...a.warnings, ...b.warnings], []);
  assert.ok((await pixel(a.file, .5, .5)).some((v) => v > 30));
});

test("letters turned into solids keep their notches and holes", async () => {
  // The front of each letter must cover no more than the letter itself. Traced corners once made a bevel fill in E and F.
  await user("letters", `<div id="d" style="position:absolute;inset:0;background:#f00"></div><script type="module">import "stage"; import { shapes, solid } from "/three/flat.js";
    window.scene = { mount() { const c = document.createElement("canvas"), g = c.getContext("2d"), W = 260, H = 308; c.width = W; c.height = H; let ok = true;
      for (const font of ["800 220px Montserrat, system-ui", "700 220px system-ui"]) for (const x of "ABEFGHRSeg8") { g.clearRect(0, 0, W, H); g.font = font; g.fillText(x, 20, 224); const a = Float32Array.from({ length: W * H }), q = g.getImageData(0, 0, W, H).data; let ink = 0; for (let i = 0; i < a.length; i++) ink += a[i] = q[i * 4 + 3] / 255;
        const G = solid(shapes(a, W, H, .0035, .22), .26, .017), p = G.attributes.position; G.computeBoundingBox(); const z = G.boundingBox.max.z; let front = 0;
        for (let i = 0; i < p.count; i += 3) if ([0, 1, 2].every((k) => Math.abs(p.getZ(i + k) - z) < 1e-4)) front += Math.abs((p.getX(i + 1) - p.getX(i)) * (p.getY(i + 2) - p.getY(i)) - (p.getX(i + 2) - p.getX(i)) * (p.getY(i + 1) - p.getY(i))) / 2 / .0035 ** 2;
        if (front > ink || front < ink * .6) ok = false; }
      if (ok) d.style.background = "#0f0"; } };</script>`);
  near(await pixel((await renderStill(id, make("letters", {}), .3)).file, .5, .5), [0, 255, 0], 12);
});

test("captions above stay clear of a jump and of raised hands, for the whole shot", async () => {
  const scene = await loadScene("character-scene"), style = await loadStyle("clean"), captions = { x: .06, y: .2, w: .88, h: .13 };
  const request = (action: string, frame: number, cap: typeof captions | null) => ({ scene, style, input: sceneInput(style, sceneFormat({ width: 360, height: 640, fps: 30 }), resolveProps(scene, { action, shot: "medium", talk: false }), 1.2, { face: null, captions: cap, speech: [] }), images: {}, imageKey: "", scale: 1, from: frame, to: frame + 1 });
  const frames = [4, 10, 16, 20, 26, 34], { captured } = await captureAll([...frames.map((f) => request("jump", f, captions)), ...frames.map((f) => request("celebrate", f, captions)), request("idle", 10, captions)], join(home, "clear"));
  const tops = captured.map((c) => c.heads![0]!.y);
  // The hair stands a little above the head's box.
  tops.forEach((y, i) => assert.ok(y > .34, `frame ${i}: head at ${y.toFixed(3)}, captions end at .33`));
  assert.ok(Math.max(...tops.slice(0, 6)) - Math.min(...tops.slice(0, 6)) > .08, "the jump can still be seen"); assert.ok(captured.at(-1)!.heads![0]!.h > captured[0]!.heads![0]!.h * 1.1, "somebody who stands still is as large as before");
});

test("in a tall picture a card fills the width from its first moments, and its words stay clear of the buttons", async () => {
  const scene = await loadScene("react-card"), style = await loadStyle("clean"), info = await loadFormat("short"), input = sceneInput(style, sceneFormat({ width: 360, height: 640, fps: 30 }, info), resolveProps(scene, { title: "Players online: 0", text: "Be the first to play!", author: "", reactAt: 9, set: "studio", color: "#ffffff" }), 5, { face: null, captions: null, speech: [] });
  const { captured } = await captureAll([4, 30].map((from) => ({ scene, style, input, images: {}, imageKey: "", scale: 1, from, to: from + 1 })), join(home, "card"));
  for (const c of captured) {
    const g = (await run(FFMPEG, ["-v", "error", "-i", join(c.dir, c.runs[0]!.file!), "-vf", "format=gray", "-f", "rawvideo", "-"])).stdout, rows = Array.from({ length: 640 }, (_, y) => Array.from({ length: 360 }, (_, x) => g[y * 360 + x]! < 70 ? x : -1).filter((x) => x >= 0)), wide = Math.max(...rows.map((r) => r.length ? (r.at(-1)! - r[0]!) / 360 : 0));
    assert.ok(wide > .8 && wide < .99, `the card takes ${wide.toFixed(2)} of the width`);
    let right = 0; for (const [y, r] of rows.entries()) if (r.length > 200) for (let x = r[0]!; x < r.at(-1)! - 6; x++) if (g[y * 360 + x]! > 170) right = Math.max(right, x / 360);
    assert.ok(right > .3 && right < 1 - info.safe.right + .01, `words reach ${right.toFixed(2)}`);
  }
});
