import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Transcript } from "../core/schema.ts";
import type { ClipForm, Operation } from "./forms.ts";
const dir = mkdtempSync(join(tmpdir(), "cutroom-narrate-"));
process.env.CUTROOM_HOME = join(dir, "home");
const { Media, Project, Timeline } = await import("../core/schema.ts"), store = await import("../core/store.ts"), time = await import("../core/time.ts");
const { analyzeMedia, isOutdated, worker, writeSpoken } = await import("../analyze/index.ts"), { Editor } = await import("./build.ts"), { review } = await import("./describe.ts"), { behind, swaps } = await import("./narrate.ts"), { callTool } = await import("./server.ts"), { narrate } = await import("../voice/index.ts");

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

test("a long pause never plays the beginning of the next line, and lines keep their own pauses untightened", async () => {
  // As narrations were stored before: half a second after each line, whatever pause is asked for.
  const c = { ...ctx, pauses: new Map([["m1:w2", 1.4], ["m1:w6", 0.3], ["m1:w9", 0.3]]) }, words = c.transcripts.get("m1")!.words;
  const cut = async (clips: ClipForm[]) => { const e = new Editor(c, blank, undefined, {}); e.insertClips(0, clips); await e.queue(); return e.finish(); };
  const t = await cut([{ from: "p0" }, { from: "p1" }]);
  assert.equal(time.outputWords(t, c.transcripts).map((w) => w.text).join(" "), "Nobody played it. It gave everyone coins.");
  assert.ok(t.main[0]!.out <= words[3]!.start - 0.05 && t.main[0]!.out > words[2]!.end + 0.3, `${t.main[0]!.out}`);
  const loose = (await cut([{ from: "p0", to: "p2", tighten: false }])).main; assert.equal(loose.length, 3);
  assert.ok(Math.abs(loose[1]!.out - loose[1]!.in - 0.07 - (words[6]!.end - words[3]!.start) - 0.23) < 0.12, JSON.stringify(loose[1]));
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
  await analyzeMedia(p, "m1", { model: "small" }); assert.deepEqual(await store.getTranscript(p, "m1"), after, "listening again keeps the words of the script");
  const c = await narrate(p, { narration: "m1", script }); // the first wording again: its sound is still there
  assert.ok(c.lines.every((l) => !l.fresh)); assert.deepEqual(c.lines.map((l) => l.phrase), ["p0", "p1", "p2"]);
  await assert.rejects(narrate(p, { narration: "m1", lines: { 9: "x" } }), /lines 1 to 3/); await assert.rejects(narrate(p, { script, voice: "bob" }), /af_heart/); await assert.rejects(narrate(p, { script: ["Привет, как дела у вас сегодня"] }), /English only/);
});

test("narrate explains wrong use", async () => {
  const p = (await store.createProject("Wrong")).id, say = async (a: object) => { const r = await callTool("narrate", { project: p, ...a }); assert.equal(r.isError, true); return (r.content[0] as { text: string }).text; };
  assert.match(await say({}), /Give script/); assert.match(await say({ lines: { 1: "x" }, script: "Hi" }), /with narration/); assert.match(await say({ narration: "m7" }), /m7/); assert.match(await say({ recordings: ["m1"], script: "Hi." }), /m1/);
});

/** A narration as narrate leaves it, without a voice: silence, with the transcript above. The script now has lines 1, 4 and 3 of it, and line 2 became 4. */
async function silent(title: string) {
  const p = (await store.createProject(title)).id, home = join(process.env.CUTROOM_HOME!, "projects", p), file = join(home, "assets", "narration-1.wav"), samples = 24000 * 9, wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
  await mkdir(join(home, "assets"), { recursive: true }); await writeFile(file, wav); await mkdir(join(home, "analysis", "m1"), { recursive: true });
  await writeFile(join(home, "analysis", "m1", "transcript.json"), JSON.stringify(narration()));
  const key = (text: string) => JSON.stringify([text, "af_heart", 1, []]), line = (i: number) => ({ text: LINES[i]!, phrase: `p${i}` });
  await writeFile(join(home, "analysis", "m1", "narration.json"), JSON.stringify({ voice: "af_heart", speed: 1, say: {}, lines: [line(0), line(3), line(2)], voiced: LINES.map((l, i) => ({ key: key(l), phrase: `p${i}` })) }));
  await store.updateProject(p, (x) => { x.media.push(Media.parse({ ...media[0], path: file })); });
  return { p, home, file, wav };
}

test("a narration is changed only where this project keeps its own", async () => {
  const { p, home, file, wav } = await silent("Own"), outside = join(dir, "narration-9.wav"), other = join(home, "assets", "song.wav"), change = { narration: "m1", lines: { 1: "Said by a stranger." } };
  await writeFile(outside, wav); await writeFile(`${outside}.part`, "mine"); await writeFile(other, wav);
  const at = (path: string) => store.updateProject(p, (x) => { x.media[0]!.path = path; });
  for (const path of [outside, other, join(home, "assets", "narration-7.wav"), join(home, "assets", "..", "..", "..", "..", "narration-9.wav")]) {
    await at(path); await assert.rejects(narrate(p, change), /Make a new narration/, path);
    await assert.rejects(writeSpoken(p, "m1", async () => { await writeFile(path, "gone"); }, narration()), /Make a new narration/, path);
  }
  assert.ok((await readFile(outside)).equals(wav)); assert.equal(await readFile(`${outside}.part`, "utf8"), "mine"); assert.ok((await readFile(other)).equals(wav));
  // A copy of a project still names the sound of the original.
  await at(file); const copy = join(home, "..", "own-copy"); await cp(home, copy, { recursive: true });
  const project = JSON.parse(await readFile(join(copy, "project.json"), "utf8")); await writeFile(join(copy, "project.json"), JSON.stringify({ ...project, id: "own-copy" }));
  await assert.rejects(narrate("own-copy", change), /copied/); assert.ok((await readFile(file)).equals(wav));
  // Stereo, 8 bits, and more in the file than its sound.
  for (const [offset, value] of [[22, 2], [34, 8], [40, 10]] as const) { const odd = Buffer.from(wav); odd.writeUInt16LE(value, offset); await writeFile(file, odd); await assert.rejects(narrate(p, change), /changed outside Cutroom/); assert.ok((await readFile(file)).equals(odd)); }
});

test("text for one line is cleaned like a script, and must say something", async () => {
  const { p } = await silent("Clean");
  for (const text of ["[show the menu]", "\u{1F389}"]) await assert.rejects(narrate(p, { narration: "m1", lines: { 2: text } }), /line 2 has nothing to say/);
  const r = await narrate(p, { narration: "m1", lines: { 2: "It gave [show coins] everyone coins." } }); // this wording is voiced already
  assert.equal(r.lines[1]!.phrase, "p1"); assert.deepEqual(r.replaced, [{ line: 2, before: "p3", now: "p1" }]);
  assert.deepEqual(r.past, [{ phrase: "p3", now: "p1" }]);
});

test("an edit that is several rewordings behind is told, and lines taken out are named", async () => {
  const { p } = await silent("Behind"), said = async (a: object) => ((await callTool("narrate", { project: p, narration: "m1", ...a })).content[0] as { text: string }).text;
  await callTool("create_edit", { project: p, title: "E", format: "short", clips: [{ media: "m1", from: "p0" }, { media: "m1", from: "p1" }] });
  const a = await said({ lines: { 1: "" } }); // line 2 was reworded in an earlier call
  assert.match(a, /\{"op":"replace","ids":\["c2"\],"clips":\[\{"media":"m1","from":"p3"\}\]\}/); assert.match(a, /\{"op":"remove","ids":\["c1"\]\}/); assert.match(a, /c1 plays "Nobody played it\." \(p0\)/); assert.match(a, /No longer in the script: p0/); assert.match(a, /Not in e v1 yet: line 2 \(p2\)/);
  const b = await said({ script: ["Nobody played it.", "It gave everyone gems.", "Never fix it."] });
  assert.match(b, /New in the script: line 1/); assert.doesNotMatch(b, /"remove"/); assert.match(b, /"from":"p3"/);
});

test("new wording keeps the trims of the lines around it", async () => {
  const past = [{ phrase: "p1", now: "p3" }], t = await make([{ from: "w1", to: "w8" }]), { ops, notes } = behind(t, ctx, "m1", past);
  assert.deepEqual(ops, [{ op: "replace", ids: ["c1"], clips: [{ media: "m1", from: "w1", to: "p0" }, { media: "m1", from: "p3" }, { media: "m1", from: "w7", to: "w8" }] }]); assert.deepEqual(notes, []);
  assert.equal(time.outputWords((await revise(t, ...ops as Operation[])).t, ctx.transcripts).map((w) => w.text).join(" "), "played it. It gave everyone gems. Never fix");
  const trimmed = behind(await make([{ from: "w5", to: "w6" }]), ctx, "m1", past);
  assert.deepEqual(trimmed.ops, [{ op: "replace", ids: ["c1"], clips: [{ media: "m1", from: "p3" }] }]); assert.match(trimmed.notes.join(), /c1 was trimmed to "everyone coins\." of p1.*w10 to w13/);
  const shared = behind(await make([{ from: "w3", to: "w4" }, { from: "w5", to: "w6" }]), ctx, "m1", past); // half a line each: the new one must not play twice
  assert.deepEqual(shared.ops, []); assert.match(shared.notes.join(), /c1 and c2 each play a part of p1/);
});

test("a script matched later leaves the captions of an edit alone, but spells what is added to it", async () => {
  const plain = { ...ctx, spelling: new Map<string, string>() }, first = new Editor(plain, blank, undefined, {}); first.insertClips(0, [{ from: "p1" }]); await first.queue();
  const t = first.finish(); assert.deepEqual(t.captions.corrections, {});
  const spelled = { ...ctx, spelling: new Map([["m1:w6", "KOINZ."], ["m1:w9", "IT!"]]) }, change = async (op: Operation) => { const e = new Editor(spelled, t, undefined, {}, t); await e.apply(op); return e.finish().captions.corrections; };
  assert.deepEqual(await change({ op: "change", ids: ["c1"], set: { volume: 0.5 } }), {});
  assert.deepEqual(await change({ op: "insert", after: "end", clips: [{ from: "p2" }] }), { "m1:w9": "IT!" });
});

test("a line that cannot be said is found before the voice loads, and named by its number in the script", { skip: !existsSync(join(import.meta.dirname, "../../worker/.venv")) }, async () => {
  const p = (await store.createProject("Mute")).id, stages: number[] = [];
  await assert.rejects(narrate(p, { script: ["Hello.", "Hello again.", "\u00bd", "Bye.", "\u2153"], report: (f) => { stages.push(f); } }), /lines 3 \('\u00bd'\), 5 \('\u2153'\) of the script/);
  assert.ok(Math.max(...stages) < 0.1, "nothing was voiced");
  await assert.rejects(narrate(p, { script: ["Hello.", "\u{1F389}"] }), /Line 2 has nothing to say/);
  const job = join(dir, "keycap.json"); await writeFile(job, JSON.stringify({ voice: "af_heart", lines: ["1\ufe0f\u20e3 first"] }));
  assert.match((await worker<{ lines: [string, string | null][][] }>("words", [job])).lines[0]![0]![1] ?? "", /w.*n/);
});

test("a new line before a reworded one is not taken for it", { skip: !ready && "the voice model is not on this computer" }, async () => {
  const p = (await store.createProject("Insert")).id, { media: m } = await narrate(p, { script: ["Nobody played it.", "It gave everyone coins.", "Never fix it."] });
  const r = await narrate(p, { narration: m.id, script: ["Nobody played it.", "\u{1F389} This is a brand new line.", "It gave everyone gems."] });
  assert.deepEqual(r.replaced, [{ line: 3, before: "p1", now: "p4" }]); assert.deepEqual(r.added, [2]); assert.deepEqual(r.dropped, ["p2"]); assert.deepEqual(r.past, [{ phrase: "p1", now: "p4" }, { phrase: "p2" }]);
  assert.equal((await store.getTranscript(p, m.id))!.phrases[3]!.text, "\u{1F389} This is a brand new line."); // a sign at the beginning is kept
  assert.deepEqual((await readdir(join(process.env.CUTROOM_HOME!, "projects", p, "assets"))), ["narration-1.wav"]);
});
