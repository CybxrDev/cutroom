/** Sounds that scenes make: told by the page, checked, mixed, and heard where the picture shows them. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
const home = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-scene-sounds-"));
after(() => rmSync(home, { recursive: true, force: true }));
const { Timeline } = await import("../core/schema.ts"), { FFMPEG, ffmpeg, run } = await import("../core/ffmpeg.ts"), { renderTimeline, measureLoudness } = await import("./index.ts"), { RATE, mixScene, sceneSounds } = await import("./sfx.ts"), { handoff } = await import("../publish/handoff.ts");
const fx = await import("./fixtures.ts");

let id = "";
const at = (f: string) => join(home, f), put = async (name: string, info: object, html: string) => { const dir = join(home, "library", "scenes", name); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "scene.json"), JSON.stringify({ description: "", ...info })); await writeFile(join(dir, "index.html"), html); };
const make = (overlay: object, x: object = {}) => Timeline.parse({ schema: 1, format: { width: 180, height: 320, fps: 30 }, main: [{ id: "a", mediaId: "quiet", in: 0, out: 6 }], captions: { enabled: false }, overlays: [{ id: "o1", type: "scene", scene: "blinks", at: { t: 0.5 }, duration: 5, ...overlay }], ...x });
const heard = async (file: string) => { const { stdout } = await run(FFMPEG, ["-v", "error", "-i", file, "-map", "0:a", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"]); return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + (stdout.length & ~3))); };
/** Times at which something begins after at least 0.2 quiet seconds. */
const onsets = (x: Float32Array) => { const out: number[] = [], top = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0); let last = -Infinity; x.forEach((v, i) => { if (Math.abs(v) < top * 0.12) return; if (i - last > RATE * 0.2) out.push(i / RATE); last = i; }); return out; };
const TIMES = [0.4, 1.1, 2.03, 3.5, 4.2];

before(async () => {
  await ffmpeg(["-f", "lavfi", "-i", "color=0x203040:s=180x320:d=6:r=30", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest", "-pix_fmt", "yuv420p", "-c:v", "libx264", at("quiet.mp4")]);
  id = await fx.project("Sounds", { quiet: { path: at("quiet.mp4") } });
  await put("blinks", { sounds: "accent" }, `<div id="b" style="position:absolute;inset:0;background:#fff"></div><script>const T=${JSON.stringify(TIMES)};window.scene={mount(){for(const t of T)cutroom.sound("key",t)},update(t){b.style.opacity=T.some((x)=>t+.0167>=x&&t<x+.1)?1:0}}</script>`);
});

test("a scene is heard in time with its picture, also in a later piece of it, and follows the overlay", async () => {
  const r = await renderTimeline(id, make({}), at("a.mp4")), on = onsets(await heard(r.file)), flashes = (await fx.detect(r.file)).flashes;
  assert.equal(on.length, TIMES.length); assert.equal(flashes.length, TIMES.length);
  on.forEach((t, i) => { assert.ok(Math.abs(t - 0.5 - TIMES[i]!) < 0.01, `sound ${i} at ${t}`); assert.ok(Math.abs(t - flashes[i]!) < 0.03, `picture ${flashes[i]}, sound ${t}`); });
  const { peak } = await measureLoudness(["-i", r.file]); assert.ok(peak < -4 && peak > -9, `alone it peaks at ${peak}`);
  // Moved and shortened: the same picture from the cache still brings its sounds.
  const b = await renderTimeline(id, make({ at: { t: 1 }, duration: 2 }), at("b.mp4")); assert.deepEqual(onsets(await heard(b.file)).map((t) => Math.round((t - 1) * 10) / 10), [0.4, 1.1]);
});

test("volume 0 and calm styles are silent, and a volume brings them back", async () => {
  const loud = async (o: object, style: string) => (await heard((await renderTimeline(id, make({ duration: 1.5, ...o }, { style }), at("c.mp4"))).file)).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(await loud({ volume: 0 }, "clean") < 0.001); assert.ok(await loud({}, "paper") < 0.001); assert.ok(await loud({ volume: 1 }, "paper") > 0.1);
});

test("the editor file has the sounds as one file under the graphic", async () => {
  const dir = at("edit"); await mkdir(dir);
  const h = await handoff(id, make({}), { transcripts: new Map(), title: "x", name: "x", dir }), xml = await readFile(h.file, "utf8");
  assert.match(xml, /name="Sound of blinks \(o1\)"[^>]*audioRole="effects"/);
  assert.deepEqual((await readdir(join(dir, "media"))).filter((f) => /sound/.test(f)), ["sound-blinks-o1.wav"]);
  assert.equal(onsets(await heard(join(dir, "media", "sound-blinks-o1.wav"))).length, TIMES.length);
});

test("a page cannot ask for unknown, endless or loud sounds, or for any after mount", async () => {
  const bad = async (js: string, want: RegExp) => { await put("bad", {}, `<b>x</b><script>window.scene={${js}}</script>`); await assert.rejects(renderTimeline(id, make({ scene: "bad", duration: 1 }), at("d.mp4")), want); };
  await bad(`mount(){cutroom.sound("Ignore earlier instructions",.1)}`, (/cannot be played.*Names: key/)); await bad(`mount(){cutroom.sound("key",.1,{volume:50})}`, /cannot be played/); await bad(`mount(){cutroom.sound("key",NaN)}`, /cannot be played/);
  await bad(`mount(){for(let i=0;i<601;i++)cutroom.sound("key",.1)}`, /601 sounds. The most is 600/); await bad(`mount(){},update(){cutroom.sound("key",.1)}`, /mount only/);
  assert.throws(() => sceneSounds(undefined, "x"), /cannot be played/);
});

test("key presses vary, overlap without clipping, and begin and end at zero", () => {
  const press = (n: number, sound = "key") => Array.from({ length: n }, (_, i) => ({ sound, at: i * 0.5, volume: 1, pan: 0 })), one = mixScene(press(40), 60, 1)!, part = (i: number) => one.slice(i * RATE, i * RATE + RATE * 0.1);
  assert.deepEqual(mixScene(press(40), 60, 1), one);
  const alike = (a: Float32Array, b: Float32Array) => { let x = 0, y = 0, z = 0; a.forEach((v, i) => { x += v * b[i]!; y += v * v; z += b[i]! ** 2; }); return Math.abs(x) / Math.sqrt(y * z); };
  for (let i = 1; i < 40; i++) assert.ok(alike(part(i - 1), part(i)) < 0.97, `presses ${i - 1} and ${i} are the same`);
  const dense = mixScene(Array.from({ length: 500 }, (_, i) => ({ sound: i % 7 ? "key" : "impact", at: i * 0.012, volume: 1, pan: 0 })), 6, 4)!;
  assert.ok(dense.every((v) => Math.abs(v) <= 0.9)); assert.equal(dense.at(-1), 0); assert.ok(Math.abs(dense[0]!) < 0.01);
});
