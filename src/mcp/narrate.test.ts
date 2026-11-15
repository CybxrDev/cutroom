import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Transcript } from "../core/schema.ts";
import type { ClipForm, Operation } from "./forms.ts";
const dir = mkdtempSync(join(tmpdir(), "cutroom-narrate-"));
process.env.CUTROOM_HOME = join(dir, "home");
const { Media, Project, Timeline } = await import("../core/schema.ts"), store = await import("../core/store.ts"), time = await import("../core/time.ts");
const { isOutdated, worker } = await import("../analyze/index.ts"), { Editor } = await import("./build.ts"), { review } = await import("./describe.ts"), { swaps } = await import("./narrate.ts"), { callTool } = await import("./server.ts"), { narrate } = await import("../voice/index.ts");

/** Three lines and a second voicing of the middle one. */
const LINES = ["Nobody played it.", "It gave everyone coins.", "Never fix it.", "It gave everyone gems."];
function narration(): Transcript {
  let t = 0.1, n = 0;
  const words: Transcript["words"] = [], phrases = LINES.map((text, i) => { const ws = text.split(" ").map((x) => { const w = { id: `w${n++}`, text: x, start: t, end: t + 0.3 }; t += 0.3; return w; }); t += 0.5; words.push(...ws); return { id: `p${i}`, start: ws[0]!.start, end: ws.at(-1)!.end, text, wordIds: ws.map((w) => w.id), ...(i % 2 && { takeGroup: "t1" }) }; });
  return { mediaId: "m1", language: "en", model: "test", words, phrases };
}
const media = [{ id: "m1", path: "/x/n.wav", name: "n.wav", kind: "audio", duration: 9, hasAudio: true, role: "talking" }, { id: "m2", path: "/x/p.png", name: "p.png", kind: "image", duration: 0, width: 400, height: 400, hasAudio: false }].map((m) => Media.parse(m));
const ctx = { project: Project.parse({ schema: 1, id: "p", title: "P", createdAt: "2026-01-01", media, outputs: [] }), transcripts: new Map([["m1", narration()]]), spelling: new Map([["m1:w6", "COINS."]]) };
const blank = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }] });
async function make(clips: ClipForm[]) { const e = new Editor(ctx, blank, undefined, {}); e.insertClips(0, clips); await e.queue(); return e.finish(); }
async function revise(base: ReturnType<typeof Timeline.parse>, ...ops: Operation[]) { const e = new Editor(ctx, base, undefined, {}, base); for (const op of ops) await e.apply(op); return { t: e.finish(), notes: e.notes }; }
const shown = (t: ReturnType<typeof Timeline.parse>) => t.overlays.map((o) => { const at = time.resolveAnchor(t, o.at, ctx.transcripts)!; return [o.type === "scene" ? o.scene : "", +at.toFixed(2), +(at + o.duration).toFixed(2)]; });

test("a scene given as the picture of a beat lasts as long as the beat, and follows a reworded line", async () => {
  const t = await make([{ from: "p0", second: { scene: "big-number", props: { value: 0 } } }, { from: "p1", second: { scene: "title-pop", props: { title: "Coins" } } }, { from: "p2", second: { media: "m2" } }]), spans = time.clipSpans(t);
  assert.deepEqual(shown(t).map(([s]) => s), ["big-number", "title-pop"]);
  shown(t).forEach(([, a, b], i) => { assert.ok(Math.abs(Number(a) - spans[i]!.start) < 0.02 && Math.abs(Number(b) - spans[i]!.end) < 0.04, `${a}-${b}`); });
  assert.equal(t.overlays[0]!.type === "scene" && t.overlays[0]!.props.position, "middle"); // nothing is behind it
  assert.equal(t.main[2]!.secondary?.mediaId, "m2");
  assert.equal(t.captions.corrections["m1:w6"], "COINS.");
  assert.ok(!(await review(ctx, t)).some((w) => /without a picture/.test(w)));

  const ops = swaps(t, ctx, "m1", [{ line: 2, before: "p1", now: "p3" }]) as Operation[];
  assert.deepEqual(ops, [{ op: "replace", ids: ["c2"], clips: [{ media: "m1", from: "p3" }] }]);
  const next = await revise(t, ...ops), s = time.clipSpans(next.t);
  assert.equal(time.outputWords(next.t, ctx.transcripts).map((w) => w.text).join(" "), "Nobody played it. It gave everyone gems. Never fix it.");
  assert.ok(Math.abs(Number(shown(next.t)[1]![2]) - s[1]!.end) < 0.04); assert.deepEqual(next.notes, []);

  const other = await revise(t, { op: "change", ids: ["c2"], set: { second: { scene: "quote", props: { text: "Free coins" } } } });
  assert.deepEqual(shown(other.t).map(([x]) => x), ["big-number", "quote"]); // one picture takes the place of the other
  const again = await revise(t, { op: "replace", ids: ["c2"], clips: [{ from: "p3", second: { scene: "quote", props: { text: "Gems" } } }] });
  assert.deepEqual(shown(again.t).map(([x]) => x), ["big-number", "quote"]);
});

test("beats without a picture are named", async () => {
  const t = await make([{ from: "p0" }, { from: "p1", second: { scene: "lower-third", props: { name: "Bob" } } }, { from: "p2", second: { media: "m2" } }]), found = (await review(ctx, t)).find((w) => /without a picture/.test(w))!;
  assert.match(found, /2 beats/); assert.match(found, /c1 "Nobody played it\."/); assert.match(found, /c2/); assert.doesNotMatch(found, /c3/);
  await assert.rejects(make([{ from: "p0", second: { scene: "no-such-scene" } }]), /no-such-scene/);
  await assert.rejects(make([{ from: "p0", second: { props: { title: "x" } } }]), /second\.scene/);
});

test("words are said the way people say them", { skip: !existsSync(join(import.meta.dirname, "../../worker/.venv")) }, async () => {
  const job = join(dir, "job.json"), line = "The GUI, 10k NPCs, v2.0, $1.5M, 60fps, Roblox, Cutroom's, zzyplex (ok) [no](/x/) at 5:30.";
  await writeFile(job, JSON.stringify({ voice: "af_heart", say: { cutroom: "cut room" }, lines: [line] }));
  const said = new Map((await worker<{ lines: [string, string | null][][] }>("words", [job])).lines[0]!);
  for (const [w, sound] of [["GUI,", /^ɡˈui$/], ["10k", /tˈɛn θˈWz/], ["NPCs,", /ɛnpˌisˈiz/], ["v2.0,", /^vˈɜɹʒən tˈu pˈYnt ˈO$/], ["$1.5M,", /mˈɪljᵊn dˈɑləɹz/], ["60fps,", /sˈɪksti.*ɛs$/], ["Roblox,", /^ɹˈOblˌɑks$/], ["Cutroom's,", /^kˈʌt ɹˈumz$/], ["5:30.", /fˈIv θˈɜɹTi/]] as const) assert.match(said.get(w) ?? "", sound, w);
  assert.ok(said.get("zzyplex")!.length > 3); // a word no dictionary has
});

const hub = process.env.HF_HUB_CACHE ?? join(process.env.HF_HOME ?? join(homedir(), ".cache/huggingface"), "hub"), model = join(hub, "models--hexgrad--Kokoro-82M/snapshots");
const ready = existsSync(model) && readdirSync(model).some((s) => existsSync(join(model, s, "kokoro-v1_0.pth")) && existsSync(join(model, s, "voices/af_heart.pt")));
test("rewording one line voices only that line, and everything made before stays as it was", { skip: !ready && "the voice model is not on this computer" }, async () => {
  const p = (await store.createProject("Story")).id, script = ["Nobody played it.", "It gave everyone 10k coins.", "Never fix it."];
  const a = await narrate(p, { script }), path = a.media.path, sound = await readFile(path), before = (await store.getTranscript(p, "m1"))!;
  assert.deepEqual(before.phrases.map((x) => x.text), script); assert.ok(a.lines.every((l) => l.fresh)); assert.match(a.media.attribution!.license, /synthetic/);
  const b = await narrate(p, { narration: "m1", lines: { 2: "It gave everyone 50k gems." } }), after = (await store.getTranscript(p, "m1"))!, now = await readFile(path);
  assert.deepEqual(b.lines.map((l) => l.fresh), [false, true, false]); assert.deepEqual(b.replaced, [{ line: 2, before: "p1", now: "p3" }]);
  assert.ok(now.subarray(44, sound.length).equals(sound.subarray(44)), "old sound stays in place"); assert.deepEqual(after.words.slice(0, before.words.length), before.words);
  assert.equal(after.phrases[1]!.takeGroup, after.phrases[3]!.takeGroup); assert.equal(isOutdated(p, "m1"), false);
  assert.ok(Math.abs(b.media.duration - (now.length - 44) / 48000) < 0.02); assert.ok(after.words.at(-1)!.end < b.media.duration);
  const c = await narrate(p, { narration: "m1", script }); // the first wording again: its sound is still there
  assert.ok(c.lines.every((l) => !l.fresh)); assert.deepEqual(c.lines.map((l) => l.phrase), ["p0", "p1", "p2"]);
  await assert.rejects(narrate(p, { narration: "m1", lines: { 9: "x" } }), /lines 1 to 3/); await assert.rejects(narrate(p, { script, voice: "bob" }), /af_heart/); await assert.rejects(narrate(p, { script: ["Привет, как дела у вас сегодня"] }), /English only/);
});

test("narrate explains wrong use", async () => {
  const p = (await store.createProject("Wrong")).id, say = async (a: object) => { const r = await callTool("narrate", { project: p, ...a }); assert.equal(r.isError, true); return (r.content[0] as { text: string }).text; };
  assert.match(await say({}), /Give script/); assert.match(await say({ lines: { 1: "x" }, script: "Hi" }), /with narration/); assert.match(await say({ narration: "m7" }), /m7/); assert.match(await say({ recordings: ["m1"], script: "Hi." }), /m1/);
});
