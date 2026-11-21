import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { probe } from "../analyze/index.ts";
import { ffmpeg, FFMPEG, run } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";
import {
  applyGrade, coverSound, cubeWarnings, findBeats, findScreen, gradeFile, gradeFilter, judgeSteady, maskSpans, maskText, measureColour, measureMotion, NEUTRAL, pictureFilter, planSteady,
  readCube, screenFilter, snapCuts, steadyPicture, suggestFix, suggestMatch,
} from "./index.ts";
import { sampleCube, skinAngle } from "./colour.ts";
import { prune } from "./prepare.ts";
import type { Move } from "./steady.ts";

let dir = "";
before(async () => { dir = await mkdtemp(join(tmpdir(), "cutroom-repair-")); process.env.CUTROOM_HOME = join(dir, "home"); });
after(() => rm(dir, { recursive: true, force: true }));
const media = async (path: string, more: Partial<Media> = {}): Promise<Media> => ({ id: "m1", path, name: "clip", role: "other", ...(await probe(path)), ...more }) as Media;
const pixels = async (file: string, w: number, h: number, filter = "null", at = 0, cwd?: string) => (await run(FFMPEG, ["-v", "error", "-nostdin", "-ss", String(at), "-i", file, "-frames:v", "1",
  "-vf", `scale=${w}:${h}:flags=area:out_color_matrix=bt709:out_range=tv,format=yuv420p,${filter},scale=in_color_matrix=bt709:in_range=tv,format=rgb24`, "-f", "rawvideo", "-"], { cwd })).stdout;

// ---------- colour ----------

test("a neutral correction changes no pixel by more than rounding, and black and white stay put", async () => {
  const file = join(dir, "bars.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "gradients=s=320x180:d=0.2:r=30:n=6:seed=4:type=radial", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709", "-crf", "5", file]);
  const cubes = join(dir, "cubes"), name = await gradeFile(cubes, NEUTRAL), a = await pixels(file, 320, 180), b = await pixels(file, 320, 180, gradeFilter(name), 0, cubes);
  const off = a.map((v, i) => Math.abs(v - b[i]!)), mean = off.reduce((n, v) => n + v, 0) / off.length;
  assert.ok(mean < 1.5, `mean difference ${mean}`);
  for (const g of [{ ...NEUTRAL, exposure: 1.5, warmth: 0.8 }, { ...NEUTRAL, exposure: -1.5, contrast: 0.7 }]) {
    assert.deepEqual(applyGrade([0, 0, 0], g).map((v) => Math.round(v * 1000)), [0, 0, 0]);
    assert.deepEqual(applyGrade([1, 1, 1], g).map((v) => Math.round(v * 1000)), [1000, 1000, 1000]);
  }
});
test("brightness keeps its order, and vivid colours leave skin of any tone alone", () => {
  for (const g of [{ ...NEUTRAL, exposure: 2, contrast: 1 }, { ...NEUTRAL, exposure: -2, contrast: 1 }, { ...NEUTRAL, exposure: 1, contrast: -1 }]) {
    let last = -1;
    for (let i = 0; i <= 100; i++) { const v = applyGrade([i / 100, i / 100, i / 100], g)[1]; assert.ok(v >= last - 1e-9); last = v; }
  }
  const strength = (c: number[]) => Math.max(...c) - Math.min(...c), more = { ...NEUTRAL, saturation: 0.6 };
  for (const skin of [[0.86, 0.67, 0.57], [0.62, 0.43, 0.33], [0.33, 0.21, 0.16]] as [number, number, number][]) {
    const after = applyGrade(skin, more), blue = applyGrade([0.3, 0.4, 0.7], more);
    assert.ok(Math.abs(skinAngle(after) - skinAngle(skin)) < 2);
    assert.ok(strength(after) / strength(skin) < 1.3 && strength(blue) / 0.4 > 1.35);
  }
});
const seen = (skin: [number, number, number] | undefined, light = [0.02, 0.2, 0.45, 0.7, 0.95]) => ({ samples: Array.from({ length: 12 }, (_, i) => ({ t: i, light, blown: 0, mean: [0.2, 0.2, 0.2] as [number, number, number], ...(skin && { skin }) })) });
test("a match undoes a known change of light, stays modest, and says when it is guessing", () => {
  const skin: [number, number, number] = [0.42, 0.24, 0.17], linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4, display = (v: number) => 1.055 * v ** (1 / 2.4) - 0.055;
  const dark = applyGrade(skin.map(display) as typeof skin, { ...NEUTRAL, exposure: -0.8, warmth: -0.2 }).map(linear) as typeof skin;
  const s = suggestMatch(seen(dark), seen(skin));
  assert.equal(s.sure, "high");
  assert.ok(Math.abs(s.grade.exposure - 0.72) < 0.08 && Math.abs(s.grade.warmth - 0.18) < 0.05, JSON.stringify(s.grade));
  assert.equal(suggestMatch(seen(skin), seen(skin)).worthIt, false);
  const far = suggestMatch(seen([0.02, 0.01, 0.008]), seen(skin));
  assert.ok(far.grade.exposure <= 1.1 && far.why.some((w) => /differ by more/.test(w)));
  assert.equal(suggestMatch(seen(undefined), seen(skin)).sure, "low");
});
test("dark skin in good light is not brightened, an underexposed picture is", () => {
  assert.equal(suggestFix(seen([0.09, 0.045, 0.03])).worthIt, false);
  const s = suggestFix(seen(undefined, [0.01, 0.1, 0.25, 0.35, 0.5]));
  assert.ok(s.worthIt && s.grade.exposure > 0.3 && s.grade.exposure <= 0.7);
});
test("a .cube file is only read as numbers; anything else is refused with a reason", async () => {
  const file = join(dir, "it's a; look,[x].cube"), table = (n: number, f = (v: number) => v) => { const o: string[] = []; for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) o.push([r, g, b].map((v) => f(v / (n - 1))).join(" ")); return o.join("\n"); };
  await writeFile(file, `TITLE "my look"\n# note\r\nLUT_3D_SIZE 5\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1\n${table(5, (v) => 1 - v)}\n`);
  const cube = await readCube(file);
  assert.deepEqual(sampleCube(cube, [0, 0.5, 0.9]).map((v) => Math.round(v * 100) / 100), [1, 0.5, 0.1]);
  // The path never reaches ffmpeg, whatever is in it.
  assert.match(gradeFilter(await gradeFile(join(dir, "cubes"), { ...NEUTRAL, lut: { file, strength: 1 } })), /lut3d=[0-9a-f]{16}\.cube:/);
  const refused: [string, RegExp][] = [
    [`LUT_3D_SIZE 5\n${table(4)}`, /instead of 125/], [`LUT_3D_SIZE 2\n${table(5)}`, /longer than/], ["LUT_3D_SIZE 100000\n0 0 0", /2 to 65/], [`LUT_3D_SIZE 2\n${table(2).replace("1", "nan")}`, /not three numbers/],
    [`LUT_3D_SIZE 2\n${table(2).replace("1", "1e999")}`, /not three numbers/], ["LUT_1D_SIZE 4\n0 0 0", /1D curve/], ["movie=/etc/passwd", /unknown line|not three/], ["", /no LUT_3D_SIZE/], ["LUT_3D_SIZE 2\0", /not text/], [`LUT_3D_SIZE 2\nDOMAIN_MAX 4 4 4\n${table(2)}`, /colour range/],
  ];
  for (const [text, why] of refused) { await writeFile(file, text); await assert.rejects(readCube(file), why); }
  await assert.rejects(readCube("/dev/zero"), /not a file/);
  await assert.rejects(readCube(join(dir, "none.cube")), /Cannot open/);
  await writeFile(file, `LUT_3D_SIZE 17\n${table(17, (v) => Math.min(1, Math.max(0, (v - 0.12) / 0.5)))}`);
  assert.match(cubeWarnings(await readCube(file)).join(), /log footage/);
  assert.throws(() => gradeFilter("../x.cube"), /unexpected/);
});
test("colour is measured the way the renderer shows it", async () => {
  const file = join(dir, "grey.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=0x808080:s=640x360:d=2:r=30", "-pix_fmt", "yuv420p", file]);
  const m = await media(file), c = await measureColour(m, m.path, { start: 0, end: 2 }, { samples: 4 });
  assert.equal(c.samples.length, 4);
  assert.ok(Math.abs(c.samples[0]!.light[2]! - 0.502) < 0.01 && Math.abs(c.samples[0]!.mean[0] - 0.216) < 0.01, JSON.stringify(c.samples[0]));
});

// ---------- steadying ----------

const shaky = (n: number, pan = 0): Move[] => { let last = 0; return Array.from({ length: n }, (_, i) => { const x = 0.006 * Math.sin(i * 1.7) + pan * i, d = x - last; last = x; return [i ? d : 0, 0, 0, 0, 1, 0]; }); };
/** Where the centre of the source ends up, as a part of the width. */
const drawn = (m: number[], w: number, h: number) => { const [a, b, c, d, e, f] = m as [number, number, number, number, number, number], cx = (w - 1) / 2, cy = (h - 1) / 2; return (a * cx + b * cy + c - cx) / w; };
test("shake is removed, a pan is kept, and no edge shows", () => {
  const w = 1920, h = 1080, still = planSteady(shaky(150), 30, w, h);
  assert.ok(still.after < 0.12 * still.before && still.zoom > 1.005 && still.zoom < 1.03, JSON.stringify([still.before, still.after, still.zoom]));
  // The camera sweeps half a picture per second: the result must sweep as fast.
  const pan = planSteady(shaky(150, 0.5 / 30), 30, w, h);
  assert.ok(pan.zoom <= 1.121, `zoom ${pan.zoom}`);
  assert.ok(pan.matrices.every((m) => Math.abs(drawn(m, w, h)) < 0.03));
  for (const p of [still, pan]) for (const [a, b, c, d, e, f] of p.matrices as [number, number, number, number, number, number][]) for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]] as const) {
    const sx = a * x + b * y + c, sy = d * x + e * y + f;
    assert.ok(sx >= -0.6 && sx <= w - 0.4 && sy >= -0.6 && sy <= h - 0.4, `corner at ${sx} ${sy}`);
  }
});
test("a wild camera is followed within the crop limit, and gameplay is advised against", () => {
  const wild: Move[] = Array.from({ length: 200 }, (_, i) => [0.12 * Math.sin(i / 9), 0.05 * Math.cos(i / 7), 0.02 * Math.sin(i / 5), 0, 0.8, 0]), p = planSteady(wild, 30, 1920, 1080);
  assert.ok(p.zoom <= 1.122 && p.held > 0.2, `${p.zoom} ${p.held}`);
  assert.equal(judgeSteady({ role: "gameplay" }, p).worthIt, false);
  assert.match(judgeSteady({ role: "gameplay" }, p).why.join(), /player/);
  assert.equal(judgeSteady({ role: "talking" }, planSteady(shaky(60).map((m) => [m[0] / 50, 0, 0, 0, 1, 0]), 30, 1920, 1080)).worthIt, false);
});
test("a shaken picture comes out steadier, frame for frame, and is reused", async () => {
  const sharp = join(dir, "wall.png"), file = join(dir, "shaky.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "mandelbrot=s=1000x600:start_scale=0.4,noise=alls=20", "-frames:v", "1", sharp]);
  await ffmpeg(["-loop", "1", "-framerate", "30", "-t", "3", "-i", sharp, "-vf", "crop=640:360:'180+8*sin(n*1.3)':'120+7*cos(n*1.9)',format=yuv420p", "-crf", "12", file]);
  const m = await media(file), s = await steadyPicture("p", m, { start: 1, end: 2 });
  assert.ok(s.after < 0.35 * s.before, `${s.before} ${s.after}`);
  assert.equal(s.from, 0); assert.equal(s.to, 3);
  const out = await media(s.file), again = await measureMotion(out, out.path, { start: 0, end: 3 }, { handle: 0 }), left = planSteady(again.moves, 30, 640, 360).before;
  assert.ok(left < 0.35 * s.before, `measured ${left} of ${s.before}`);
  assert.equal(again.moves.length, 90);
  assert.equal((await steadyPicture("p", m, { start: 0.5, end: 2.5 })).file, s.file);
});

// ---------- masked words ----------

test("only the chosen stretch of sound changes, sample for sample", () => {
  const rate = 48000, data = Float32Array.from({ length: rate * 2 }, (_, i) => 0.3 * Math.sin(i / 9)), was = data.slice();
  coverSound(data, 2, rate, [{ start: 0.25, end: 0.5 }], "bleep");
  for (let i = 0; i < data.length; i++) { const t = (i >> 1) / rate; if (t < 0.25 || t >= 0.5) assert.equal(data[i], was[i]); }
  const middle = data.subarray(0.3 * rate * 2, 0.45 * rate * 2), level = Math.sqrt(middle.reduce((n, v) => n + v * v, 0) / middle.length);
  assert.ok(level > 0.1 && level < 0.25);
  coverSound(data, 2, rate, [{ start: 0.25, end: 0.5 }], "mute");
  assert.ok(data.subarray(0.3 * rate * 2, 0.45 * rate * 2).every((v) => v === 0));
});
test("a cover fills a pause but stops at the quiet instant between joined words", async () => {
  // Three tones for three words: a 20ms dip at 1.02 between the first two, a pause before the third.
  const file = join(dir, "words.wav");
  await ffmpeg(["-f", "lavfi", "-i", "aevalsrc='0.4*sin(2*PI*300*t)*(between(t,0.5,1.01)+between(t,1.03,1.5)+between(t,1.9,2.4))':s=48000:d=3", file]);
  const m = await media(file), word = (id: string, start: number, end: number) => ({ id, text: id, start, end }), words = [word("w0", 0.5, 1), word("w1", 1, 1.5), word("w2", 1.9, 2.4)];
  const [s] = await maskSpans(m, words, ["w1"]);
  assert.ok(Math.abs(s!.start - 1.02) < 0.012, `start ${s!.start}`);
  assert.ok(s!.end > 1.55 && s!.end < 1.6, `end ${s!.end}`);
  await assert.rejects(maskSpans(m, words, ["w9"]), /not in the transcript/);
});
test("captions show the first letter and keep punctuation", () => {
  assert.deepEqual(["Damn,", "“shit!”", "ass", "a", "…", "motherlode's."].map(maskText), ["D***,", "“s***!”", "a**", "a**", "***", "m******."]);
});

// ---------- music ----------

const track = async (name: string, expression: string, seconds: number) => { const file = join(dir, `${name}.wav`); await ffmpeg(["-f", "lavfi", "-i", `aevalsrc='${expression}':s=44100:d=${seconds}`, file]); return media(file); };
test("beats of a known tempo are found within 10ms, and the drop is on its beat", async () => {
  // 124 beats a minute from 0.3s: a kick from beat 32 on, and a tick between the beats throughout.
  const b = 60 / 124, at = `mod(t-0.3+${b},${b})`, half = `mod(t-0.3+${b}/2,${b})`;
  const m = await track("dance", `gte(t,${0.3 + 32 * b})*0.8*sin(2*PI*(55+60*exp(-${at}*30))*${at})*exp(-${at}*12)+0.12*(random(0)-0.5)*exp(-${half}*90)+0.05*sin(2*PI*220*t)`, 34);
  const r = await findBeats("p", m), truth = r.beats.map((t) => Math.abs((t - 0.3) / b - Math.round((t - 0.3) / b)) * b);
  assert.equal(r.steady, "yes"); assert.ok(Math.abs(r.bpm! - 124) < 0.2, `bpm ${r.bpm}`);
  assert.ok(Math.max(...truth) < 0.01, `worst ${Math.max(...truth)}`);
  const drop = r.changes.find((c) => c.kind === "drop");
  assert.ok(drop && Math.abs(drop.t - (0.3 + 32 * b)) < 0.02, JSON.stringify(r.changes));
});
test("noise and silence have no beat, and say so", async () => {
  for (const m of [await track("noise", "0.3*(random(0)-0.5)", 20), await track("quiet", "0", 20)]) { const r = await findBeats("p", m); assert.equal(r.steady, "no"); assert.deepEqual(r.beats, []); assert.match(r.note, /No steady beat/); }
});
test("cuts move to beats, prefer bars and drops, and leave speech and short footage alone", () => {
  const beats = Array.from({ length: 60 }, (_, i) => i * 0.5), b = { beats, bars: beats.filter((_, i) => i % 4 === 0), changes: [{ t: 10, kind: "drop" as const, size: 8 }] };
  const cuts = snapCuts([{ length: 1.9 }, { length: 1.7, max: 1.6 }, { length: 2.33, fixed: true }, { length: 3 }, { length: 0.9 }], b, { fps: 30 });
  let at = 0; const ends = cuts.map((c) => at += c.length);
  assert.ok(Math.abs(ends[0]! - 2) < 0.02 && cuts[0]!.on === "bar");
  assert.ok(Math.abs(ends[1]! - 3.5) < 0.02 && cuts[1]!.length <= 1.6);
  assert.equal(cuts[2]!.on, "none"); assert.ok(Math.abs(cuts[2]!.length - 2.33) < 0.02);
  assert.equal(cuts[3]!.on === "beat" || cuts[3]!.on === "bar", true);
  // The shot with speech keeps its length to the last bit, and the one after it still ends on a frame.
  assert.ok([0, 1, 3, 4].every((i) => Math.abs(ends[i]! * 30 - Math.round(ends[i]! * 30)) < 1e-3));
  const drop = snapCuts([{ length: 9.4 }], b, { fps: 30 });
  assert.equal(drop[0]!.on, "drop"); assert.ok(Math.abs(drop[0]!.length - 10) < 0.02);
});
test("hits move onto marks of the music that is playing, also far into a song, and an accent between beats counts", () => {
  const beats = Array.from({ length: 400 }, (_, i) => i * 0.5), b = { beats, bars: [], changes: [{ t: 104, kind: "drop" as const, size: 8 }], accents: [{ t: 101.25, strength: 1 }] }, o = { fps: 60, music: 100, starts: 100, until: 200 };
  const [one, two] = snapCuts([{ length: 2, from: 0, to: 60, hits: [{ at: 11.2, out: 1.2 }] }, { length: 3.4, from: 0, to: 60, hits: [{ at: 30, out: 1.6, strong: true, ramp: true }] }], b, o);
  assert.equal(one!.hits[0]!.on, "accent"); assert.ok(Math.abs(one!.hits[0]!.t - 1.25) <= 0.5 / 60 + 1e-6);
  assert.equal(two!.hits[0]!.on, "drop"); assert.equal(two!.hits[0]!.t, 4); assert.deepEqual(two!.pieces!.map((p) => p.speed), [2, 0.5]); assert.equal(two!.pieces![1]!.in, 30);
  // Too close together for any beats, or no footage before it: it says so and does not force it.
  const close = snapCuts([{ length: 2, from: 0, to: 60, hits: [{ at: 10, out: 1 }, { at: 10.04, out: 1.04 }] }], b, o)[0]!;
  assert.equal(close.hits.filter(Boolean).length, 1);
  assert.ok(snapCuts([{ length: 2, from: 9.99, to: 60, hits: [{ at: 10, out: 0.01 }] }], b, o)[0]!.pieces!.every((p) => p.in >= 9.98));
});

// ---------- screens ----------

test("a green screen is found and removed, the subject is kept, and an ordinary picture is refused", async () => {
  const file = join(dir, "green.mp4"), plain = join(dir, "plain.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=0x2fb04a:s=640x360:d=1:r=30,noise=alls=6:allf=t,vignette=PI/9,drawbox=x=220:y=80:w=200:h=280:color=0xc89070:t=fill", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709", "-crf", "16", file]);
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=640x360:d=1:r=30", "-pix_fmt", "yuv420p", plain]);
  const m = await media(file), r = await findScreen(m, m.path, { start: 0, end: 1 });
  assert.notEqual(r.sure, "low", r.why.join()); assert.ok(r.screen);
  const alpha = (await run(FFMPEG, ["-v", "error", "-i", file, "-frames:v", "1", "-vf", `${pictureFilter(m, m.path, 640, 360)},${screenFilter(r.screen!)},alphaextract,format=gray`, "-f", "rawvideo", "-"])).stdout;
  const mean = (x: number, y: number, w: number, h: number) => { let n = 0; for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) n += alpha[j * 640 + i]!; return n / w / h; };
  assert.ok(mean(10, 10, 180, 340) < 4, `screen left ${mean(10, 10, 180, 340)}`);
  assert.ok(mean(235, 95, 170, 250) > 251, `subject ${mean(235, 95, 170, 250)}`);
  const other = await media(plain);
  assert.equal((await findScreen(other, other.path, { start: 0, end: 1 })).screen, undefined);
  assert.throws(() => screenFilter({ colour: "red:x", similarity: 0.1, blend: 0.1 }), /colour like/);
});

// ---------- cache ----------

test("a full cache loses old pieces, and nothing that a running render needs or that Cutroom did not make", async () => {
  const root = join(dir, "cache"), put = async (name: string, hours: number) => { const f = join(root, "steady-1", name); await mkdir(join(root, "steady-1"), { recursive: true }); await writeFile(f, ""); await truncate(f, 3e9); const t = new Date(Date.now() - hours * 3600_000); await utimes(f, t, t); }, piece = (n: number) => `0000000${n}-0000-4000-8000-000000000000.mp4`;
  await put("holiday.mp4", 99); for (const [n, hours] of [[1, 90], [2, 80], [3, 1], [4, 0.5], [5, 0]] as const) await put(piece(n), hours);
  await prune(root); assert.deepEqual((await readdir(join(root, "steady-1"))).sort(), [piece(3), piece(4), piece(5), "holiday.mp4"]);
  await put(piece(6), 90); await symlink(root, join(dir, "cache-link")); await prune(join(dir, "cache-link")); assert.equal((await readdir(join(root, "steady-1"))).length, 5);
  await rm(root, { recursive: true });
});
