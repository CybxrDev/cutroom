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
