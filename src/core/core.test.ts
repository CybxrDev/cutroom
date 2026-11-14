import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-"));
const { Timeline } = await import("./schema.ts");
const time = await import("./time.ts");
const store = await import("./store.ts");
const jobs = await import("./jobs.ts");

const tl = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [
  { id: "a", mediaId: "m", in: 10, out: 12 }, { id: "b", mediaId: "m", in: 2, out: 6, speed: 2 }] });
const tr = new Map([["m", { mediaId: "m", language: "en", model: "x", phrases: [], words: [
  { id: "w1", text: "late", start: 3, end: 3.4 }, { id: "w2", text: "cut", start: 7, end: 7.5 }, { id: "w3", text: "hook", start: 10.5, end: 11 }] }]]);

test("words map through reordered and sped-up clips", () => {
  assert.equal(time.outputDuration(tl), 4);
  assert.deepEqual(time.outputWords(tl, tr).map((w) => [w.text, +w.start.toFixed(3), +w.end.toFixed(3)]), [["hook", 0.5, 1], ["late", 2.5, 2.7]]);
});
test("anchors follow words and vanish with cut words", () => {
  assert.equal(time.resolveAnchor(tl, { mediaId: "m", word: "w1", offset: 0.1 }, tr), 2.6);
  assert.equal(time.resolveAnchor(tl, { mediaId: "m", word: "w2", offset: 0 }, tr), undefined);
  assert.equal(time.resolveAnchor(tl, { clip: "b", offset: 1 }, tr), 3);
});
test("many tiny clips do not accumulate rounding drift", () => {
  const many = Timeline.parse({ ...tl, main: Array.from({ length: 300 }, (_, i) => ({ id: `c${i}`, mediaId: "m", in: 0, out: 0.51 })) });
  assert.ok(Math.abs(time.outputDuration(many) - 153) < 0.02);
});
test("concurrent versions get distinct numbers", async () => {
  const p = await store.createProject("My Devlog!");
  const { outputId } = await store.createOutput(p.id, "Short", tl, "first");
  const ns = await Promise.all([1, 2, 3].map(() => store.addVersion(p.id, outputId, tl, "again")));
  assert.deepEqual(ns.sort(), [2, 3, 4]);
  assert.equal((await store.getProject(p.id)).outputs[0]!.versions.length, 4);
  await assert.rejects(store.getProject("../evil"), /Invalid id/);
});
test("jobs run one at a time and cancel while queued", async () => {
  let active = 0, peak = 0;
  const work = async () => { peak = Math.max(peak, ++active); await new Promise((r) => setTimeout(r, 20)); active--; };
  const a = jobs.enqueue("t", "a", work), b = jobs.enqueue("t", "b", work), c = jobs.enqueue("t", "c", work);
  jobs.cancelJob(b.id);
  await jobs.waitJob(c.id, 2000);
  assert.deepEqual([a.status, b.status, c.status, peak], ["done", "cancelled", "done", 1]);
});
test("separate processes do not lose updates", async () => {
  const { run } = await import("./ffmpeg.ts");
  const p = await store.createProject("shared");
  const code = `const s=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});for(let i=0;i<10;i++)await s.updateProject("${p.id}",x=>{x.rules.push("r")})`;
  await Promise.all([1, 2, 3].map(() => run(process.execPath, ["--input-type=module", "-e", code])));
  assert.equal((await store.getProject(p.id)).rules.length, 30);
});
test("captions follow a separate facecam when it is the voice", () => {
  const clip = (volume: number, cam: number, type = "pip") => Timeline.parse({ ...tl, main: [{ id: "g", mediaId: "game", in: 100, out: 104, speed: 2, volume,
    layout: type === "pip" ? { type, rect: { x: 0, y: 0, w: 0.3, h: 0.3 } } : { type }, secondary: { mediaId: "m", in: 2, volume: cam } }] });
  const both = new Map([...tr, ["game", { mediaId: "game", language: "en", model: "x", phrases: [], words: [{ id: "g1", text: "npc", start: 101, end: 101.4 }] }]]);
  const said = (t: ReturnType<typeof clip>) => time.outputWords(t, both).map((w) => [w.text, w.mediaId, +w.start.toFixed(2)]);
  assert.deepEqual(said(clip(0.3, 1)), [["late", "m", 0.5]]);
  assert.deepEqual(said(clip(1, 0)), [["npc", "game", 0.5]]);
  assert.deepEqual(said(clip(0, 0)), []);
  assert.deepEqual(said(clip(0.3, 1, "fit")), [["npc", "game", 0.5]]);
});
test("a word used twice resolves to the clip the anchor names", () => {
  const twice = Timeline.parse({ ...tl, main: [{ id: "tease", mediaId: "m", in: 2, out: 4 }, { id: "x", mediaId: "m", in: 10, out: 12 }, { id: "body", mediaId: "m", in: 2, out: 6 }] });
  const at = (clip?: string) => time.resolveAnchor(twice, { mediaId: "m", word: "w1", offset: 0, ...(clip && { clip }) }, tr);
  assert.deepEqual([at("body"), at("tease"), at(), at("gone")], [5, 1, 1, 1]);
  assert.deepEqual(time.wordUses(twice, "m", "w1", tr).map((u) => u.clipId), ["tease", "body"]);
});
test("a revision made from an outdated version is refused", async () => {
  const p = await store.createProject("race"), { outputId } = await store.createOutput(p.id, "Short", tl, "first");
  const both = await Promise.allSettled([1, 2].map(() => store.addVersion(p.id, outputId, tl, "edit", 1)));
  assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await store.getProject(p.id)).outputs[0]!.versions.length, 2);
});
test("an hour of words with 600 clips and 60 anchors resolves quickly and like a plain search", () => {
  const words = Array.from({ length: 9500 }, (_, i) => ({ id: `w${i}`, text: "x", start: i * 0.37, end: i * 0.37 + 0.3 }));
  const big = new Map([["m", { mediaId: "m", language: "en", model: "x", phrases: [], words }]]);
  const long = Timeline.parse({ ...tl, main: Array.from({ length: 600 }, (_, i) => ({ id: `c${i}`, mediaId: "m", in: i * 5, out: i * 5 + 4 })) });
  const t0 = performance.now(), out = time.outputWords(long, big);
  for (let i = 0; i < 60; i++) { const id = out[i * 100]!.id; assert.equal(time.resolveAnchor(long, { mediaId: "m", word: id, offset: 0 }, big), out.find((w) => w.id === id)!.start); }
  assert.ok(performance.now() - t0 < 400, `${performance.now() - t0}ms`);
  assert.equal(out.length, words.filter((w) => { const m = (w.start + w.end) / 2; return m < 3000 && m % 5 < 4; }).length);
});
test("a process killed while holding a lock does not block others or lose updates", async () => {
  const { spawn } = await import("node:child_process");
  const p = await store.createProject("crash"), url = (f: string) => JSON.stringify(new URL(f, import.meta.url).href);
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `const s=await import(${url("./store.ts")});s.serialize("project:${p.id}",()=>{console.log("held");return new Promise(()=>{setInterval(()=>{},1e3)})})`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => holder.stdout.once("data", r));
  const { run } = await import("./ffmpeg.ts");
  const code = `const s=await import(${url("./store.ts")});for(let i=0;i<10;i++)await s.updateProject("${p.id}",x=>{x.rules.push("r")})`;
  const writers = [1, 2, 3, 4].map(() => run(process.execPath, ["--input-type=module", "-e", code]));
  setTimeout(() => holder.kill("SIGKILL"), 300);
  await Promise.all(writers);
  assert.equal((await store.getProject(p.id)).rules.length, 40);
});
test("a project holding a link to another place is refused before anything is touched", async () => {
  const { symlink, mkdir, writeFile, readFile } = await import("node:fs/promises"), { projectDir, home } = await import("./paths.ts");
  const victim = join(home(), "Documents"), p = await store.createProject("from a stranger");
  await mkdir(victim); await writeFile(join(victim, "thesis.txt"), "mine");
  await symlink(home(), join(projectDir(p.id), "analysis"));
  await assert.rejects(store.getProject(p.id), /contains a link/);
  await assert.rejects(store.updateProject(p.id, () => {}), /contains a link/);
  assert.equal(await readFile(join(victim, "thesis.txt"), "utf8"), "mine");
});
test("only real media containers are read", async () => {
  const { writeFile } = await import("node:fs/promises"), { FFPROBE, SAFE_INPUT, ffmpeg, run } = await import("./ffmpeg.ts");
  const dir = mkdtempSync(join(tmpdir(), "cutroom-in-")), f = (n: string) => join(dir, n), probe = (n: string) => run(FFPROBE, ["-v", "error", ...SAFE_INPUT, "-show_streams", f(n)]);
  const real = ["a.mp4", "a.mkv", "a.webm", "a.mov", "a.avi", "a.ts", "a.jpg", "a.png", "a.gif", "a.webp", "a.wav", "a.mp3", "a.m4a", "a.flac", "a.ogg"];
  await Promise.all(real.map((n) => ffmpeg([...(/wav|mp3|m4a|flac|ogg/.test(n) ? ["-f", "lavfi", "-i", "sine=d=0.3"] : ["-f", "lavfi", "-i", "testsrc=s=64x64:d=0.3", ...(/jpg|png|webp/.test(n) ? ["-frames:v", "1"] : [])]), f(n)])));
  await Promise.all(real.map((n) => probe(n)));
  await writeFile(f("notes.txt"), "secret line\n".repeat(400));
  await writeFile(f("list.mp4"), "ffconcat version 1.0\nfile a.mp4\n");
  await writeFile(f("hls.mp4"), "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n");
  for (const n of ["notes.txt", "list.mp4", "hls.mp4"]) await assert.rejects(probe(n), /exited with/, n);
});
