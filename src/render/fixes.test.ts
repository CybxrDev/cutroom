import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
const home = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-fixes-"));
after(() => rmSync(home, { recursive: true, force: true }));
const { Timeline } = await import("../core/schema.ts");
const { FFMPEG, ffmpeg, run } = await import("../core/ffmpeg.ts");
const render = await import("./index.ts");
const fx = await import("./fixtures.ts");
const { safeFilter } = await import("./filter.ts");

let id = "";
const at = (f: string) => join(home, f), faces = async () => undefined;
const make = (x: object) => Timeline.parse({ schema: 1, format: { width: 320, height: 180, fps: 30 }, captions: { enabled: false }, main: [], ...x });
const pixel = async (file: string, x: number, y: number, seek = 0) => [...(await run(FFMPEG, ["-v", "error", ...(seek ? ["-ss", String(seek)] : []), "-i", file, "-frames:v", "1", "-vf", `crop=8:8:iw*${x}-4:ih*${y}-4,scale=1:1:flags=area,format=rgb24`, "-f", "rawvideo", "-"])).stdout];
const near = (got: number[], want: number[], by = 16) => assert.ok(got.length === 3 && got.every((v, i) => Math.abs(v - want[i]!) <= by), `got ${got}, want ${want}`);
const level = async (file: string, from: number, to: number) => { const b = (await run(FFMPEG, ["-v", "error", "-ss", String(from), "-t", String(to - from), "-i", file, "-ac", "1", "-f", "f32le", "-"])).stdout, a = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); return Math.sqrt(a.reduce((n, v) => n + v * v, 0) / a.length); };

before(async () => {
  const colour = ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "8", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"], bt = "scale=out_color_matrix=bt709:out_range=tv";
  // Grey that gets lighter with time, with a tone; and a red block in front of a green screen.
  await ffmpeg(["-f", "lavfi", "-i", "color=black:s=320x180:d=4:r=30,format=gray,geq=lum='40+N'", "-f", "lavfi", "-i", "sine=f=300:d=4", "-vf", bt, ...colour, "-shortest", at("ramp.mp4")]);
  await ffmpeg(["-f", "lavfi", "-i", "color=0x20c040:s=320x180:d=2:r=30,drawbox=x=120:y=50:w=80:h=130:color=0xc02020:t=fill", "-vf", bt, ...colour, at("screen.mp4")]);
  await ffmpeg(["-f", "lavfi", "-i", "color=0x2040c0:s=320x180:d=2:r=30", "-vf", bt, ...colour, at("blue.mp4")]);
  id = await fx.project("Fixes", { r: { path: at("ramp.mp4") }, s: { path: at("screen.mp4"), hasAudio: false }, b: { path: at("blue.mp4"), hasAudio: false } });
  await fx.transcript(id, "r", [["one", 0.5, 0.9], ["damn", 1, 1.4], ["three", 1.5, 1.9]]);
});

test("a correction changes only its own clip, and a screen gives way to a colour, a video, or the picture under an inset", async () => {
  const screen = { colour: "#20c040", similarity: 0.1, blend: 0.05 }, cut = (more: object) => ({ cut: { what: "screen", screen, ...more } });
  const t = make({ main: [
    { id: "a", mediaId: "r", in: 1, out: 1.5 }, { id: "b", mediaId: "r", in: 1, out: 1.5, repair: { grade: { exposure: 1 } } },
    { id: "c", mediaId: "s", in: 0, out: 0.5, repair: cut({ color: "#ffffff" }) }, { id: "d", mediaId: "s", in: 0, out: 0.5, repair: cut({ mediaId: "b" }) },
    { id: "e", mediaId: "b", in: 0, out: 0.5, layout: { type: "pip", rect: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 } }, secondary: { mediaId: "s", in: 0, repair: cut({}) } }] });
  const { file, warnings } = await render.renderTimeline(id, t, at("cuts.mp4"), { quality: "final", faces });
  assert.deepEqual(warnings, []);
  const [plain, lifted] = [await pixel(file, 0.5, 0.5, 0.2), await pixel(file, 0.5, 0.5, 0.7)];
  assert.ok(lifted[0]! - plain[0]! > 18, `${plain} became ${lifted}`);
  near(await pixel(file, 0.1, 0.5, 1.2), [255, 255, 255]); near(await pixel(file, 0.5, 0.7, 1.2), [192, 32, 32], 30);
  near(await pixel(file, 0.1, 0.5, 1.7), [32, 64, 192]); near(await pixel(file, 0.5, 0.7, 1.7), [192, 32, 32], 30);
  near(await pixel(file, 0.55, 0.9, 2.2), [32, 64, 192]); near(await pixel(file, 0.75, 0.9, 2.2), [192, 32, 32], 30);
  // A single frame is drawn the same way.
  const still = await render.renderStill(id, t, 1.2, { outFile: at("s.jpg"), quality: "final", faces });
  near(await pixel(still.file, 0.1, 0.5), [255, 255, 255]);
});
test("a frozen picture stands still and silent, and a covered word cannot be heard while its neighbours can", async () => {
  const held = make({ main: [{ id: "a", mediaId: "r", in: 0, out: 1 }, { id: "f", mediaId: "r", in: 1, out: 2, freeze: true }, { id: "b", mediaId: "r", in: 1, out: 2 }] }), { file, duration } = await render.renderTimeline(id, held, at("held.mp4"), { faces });
  assert.equal(duration, 3);
  const first = await pixel(file, 0.5, 0.5, 1.05), last = await pixel(file, 0.5, 0.5, 1.9);
  near(first, last, 1); near(first, await pixel(file, 0.5, 0.5, 0.95), 5); assert.ok((await pixel(file, 0.5, 0.5, 2.9))[0]! > last[0]! + 15);
  assert.ok(await level(file, 1.1, 1.9) < 0.001); assert.ok(await level(file, 2.1, 2.9) > 0.05);
  const starred = { captions: { enabled: false, corrections: { "r:w1": "d***" } } }, mute = make({ ...starred, main: [{ id: "a", mediaId: "r", in: 0.4, out: 2, speed: 0.8 }], audio: { masks: [{ mediaId: "r", word: "w1", sound: "mute" }] } }), m = await render.renderTimeline(id, mute, at("mute.mp4"), { faces }), out = (s: number) => (s - 0.4) / 0.8;
  assert.ok(await level(m.file, out(1.02), out(1.38)) < 0.001, "the word is heard"); assert.ok(await level(m.file, out(0.55), out(0.85)) > 0.05); assert.ok(await level(m.file, out(1.55), out(1.85)) > 0.05);
  // Laid over another picture, or used as music, the same footage keeps the word covered.
  const over = make({ ...starred, main: [{ id: "a", mediaId: "r", in: 0, out: 2, volume: 0 }], overlays: [{ id: "o", type: "media", mediaId: "r", in: 0.4, at: { t: 0 }, duration: 1.6, volume: 1 }], audio: { masks: [{ mediaId: "r", word: "w1", sound: "mute" }] } });
  const song = make({ ...starred, main: [{ id: "a", mediaId: "r", in: 0, out: 2, volume: 0 }], audio: { music: [{ id: "m", mediaId: "r", at: { t: 0 }, in: 0.4, volume: 1, fade: 0, duck: false }], masks: [{ mediaId: "r", word: "w1", sound: "mute" }] } });
  for (const [name, x] of [["over", over], ["song", song]] as const) { const { file: f } = await render.renderTimeline(id, x, at(`${name}.mp4`), { faces }); assert.ok(await level(f, 0.62, 0.98) < 0.002, `${name}: the word is heard`); assert.ok(await level(f, 0.15, 0.45) > 0.05 && await level(f, 1.15, 1.45) > 0.05, name); }
  await assert.rejects(render.renderTimeline(id, make({ main: [{ id: "a", mediaId: "r", in: 0, out: 1 }], audio: { masks: [{ mediaId: "r", word: "w99" }] } }), at("no.mp4"), { faces }), /w99/);
});
test("only colour tables that Cutroom wrote get past the filter gate", () => {
  safeFilter("[0:v]lut3d=0123456789abcdef.cube:interp=tetrahedral[out]");
  for (const bad of ["lut3d=/etc/passwd", "lut3d=../0123456789abcdef.cube:interp=tetrahedral", "lut3d=file=0123456789abcdef.cube", "lut3d", "lut3d@x=/tmp/a.cube", "lut3d=0123456789abcdef.cube:interp=tetrahedral:file=/x"]) assert.throws(() => safeFilter(`[0:v]${bad}[out]`), Error, bad);
});
