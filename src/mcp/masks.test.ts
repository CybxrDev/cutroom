/** A word that the user asked to have bleeped stays covered through caption fixes, new footage and new transcripts, or the edit is refused. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Transcript } from "../core/schema.ts";
import type { ClipForm, Operation } from "./forms.ts";
const home = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-masks-"));
after(() => rmSync(home, { recursive: true, force: true }));
const { Timeline } = await import("../core/schema.ts"), { outputWords } = await import("../core/time.ts"), { toPhrases } = await import("../analyze/text.ts"), { hideIn, hideInProps } = await import("../core/masks.ts");
const { spokenWords } = await import("../publish/subtitles.ts"), { Editor } = await import("./build.ts"), { testProject } = await import("./fixture.ts");
type Timeline = ReturnType<typeof Timeline.parse>;
type Context = { project: ReturnType<typeof testProject>; transcripts: Map<string, Transcript>; spelling?: Map<string, string> };

const said = (text: string, mediaId = "m1"): Transcript => { const words = text.split(" ").map((x, i) => ({ id: `w${i}`, text: x, start: 0.5 + i * 0.35, end: 0.8 + i * 0.35 })); return { mediaId, language: "en", model: "t", words, phrases: toPhrases(words) }; };
const ctx = (text: string, spelling?: Record<string, string>): Context => ({ project: testProject(), transcripts: new Map([["m1", said(text)]]), ...(spelling && { spelling: new Map(Object.entries(spelling)) }) });
const blank = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }] });
const first = async (c: Context, clip: ClipForm = { media: "m1", from: "w0", to: `w${c.transcripts.get("m1")!.words.length - 1}`, tighten: false }) => { const e = new Editor(c, blank, undefined, { punch_cuts: false }); await e.looks([clip]); e.insertClips(0, [clip]); await e.queue([]); await e.settle(); return e.finish(); };
const revise = async (c: Context, base: Timeline, ...ops: Operation[]) => { const e = new Editor(c, base, undefined, { punch_cuts: false }, base); for (const op of ops) await e.apply(op); await e.settle(); return { t: e.finish(), notes: e.notes.join(" ") }; };
const mask = (words: string[], sound?: "mute" | "none"): Operation => ({ op: "set", set: { mask: { words, ...(sound && { sound }) } } }), fix = (f: Record<string, string>): Operation => ({ op: "set", set: { captions: { fix: f } } });
const heard = (c: Context, t: Timeline) => outputWords(t, c.transcripts).map((w) => t.audio.masks?.some((m) => m.mediaId === w.mediaId && m.word === w.id) ? "-" : w.text).join(" ");
const read = (c: Context, t: Timeline) => spokenWords(t, c.transcripts).map((w) => w.text).join(" ");

test("a word is found as it is shown, not only as the recognizer heard it", async () => {
  let c = ctx("that damn boat and that dam ship"), t = await first(c), r = await revise(c, t, fix({ dam: "damn" }), mask(["damn"]));
  assert.equal(heard(c, r.t), "that - boat and that - ship"); assert.equal(read(c, r.t), "that d*** boat and that d*** ship");
  c = ctx("that damn boat and that dam ship", { "m1:w5": "damn" }); t = await first(c); r = await revise(c, t, mask(["damn"]));
  assert.equal(heard(c, r.t), "that - boat and that - ship"); assert.doesNotMatch(read(c, r.t), /dam/);
  // By id only that use is covered, and the other one is named although it was heard as another word.
  r = await revise(c, t, mask(["w1"]));
  assert.equal(heard(c, r.t), "that - boat and that dam ship"); assert.match(r.notes, /Also said and not masked: w5/);
  // A caption fix that comes later cannot write the word out again.
  r = await revise(c, (await revise(c, t, mask(["damn"]))).t, fix({ w1: "damn", w5: "damn" }), { op: "set", set: { loudness: -16 } }); assert.doesNotMatch(read(c, r.t), /dam/);
});
test("words that are joined or split in captions stay covered", async () => {
  const c = ctx("what a god damn mess here"), t = await first(c), joined = (await revise(c, t, fix({ "god damn": "goddamn" }))).t;
  assert.equal(read(c, joined), "what a goddamn mess here");
  let r = await revise(c, joined, mask(["damn"])); assert.doesNotMatch(read(c, r.t), /damn/i); assert.equal(heard(c, r.t), "what a god - mess here");
  r = await revise(c, joined, mask(["goddamn"])); assert.equal(heard(c, r.t), "what a - - mess here"); assert.doesNotMatch(read(c, r.t), /damn/i);
  r = await revise(c, joined, mask(["w3"])); assert.doesNotMatch(read(c, r.t), /damn/i);
  r = await revise(c, (await revise(c, t, mask(["damn"]))).t, fix({ "god damn": "goddamn" })); assert.doesNotMatch(read(c, r.t), /damn/i);
  const hyphen = ctx("a god-damn mess"), h = await revise(hyphen, await first(hyphen), mask(["damn"])); assert.doesNotMatch(read(hyphen, h.t), /damn/i); assert.equal(heard(hyphen, h.t), "a - mess");
});
test("footage and narration that come later are covered too, but not what the user left on purpose", async () => {
  const c = ctx("that damn boat"), t = (await revise(c, await first(c), mask(["damn"], "mute"))).t, later = ctx("that damn boat that Damn, ship");
  const r = await revise(later, t, { op: "replace", ids: ["c1"], clips: [{ media: "m1", from: "w3", to: "w5", tighten: false }] });
  assert.equal(heard(later, r.t), "that - ship"); assert.equal(r.t.audio.masks!.find((m) => m.word === "w4")!.sound, "mute"); assert.match(r.notes, /Masked as well.*w4/); assert.doesNotMatch(read(later, r.t), /damn/i);
  const two = ctx("a damn boat a damn ship"), one = (await revise(two, await first(two), mask(["w1"]))).t;
  assert.equal(heard(two, (await revise(two, one, { op: "set", set: { loudness: -16 } })).t), "a - boat a damn ship");
  // Taking one use off keeps the rest covered, also after later changes.
  const all = (await revise(two, await first(two), mask(["damn"]))).t, off = (await revise(two, all, mask(["w4"], "none"))).t;
  assert.equal(heard(two, (await revise(two, off, { op: "set", set: { loudness: -16 } })).t), "a - boat a damn ship");
  const none = (await revise(two, off, mask(["damn"], "none"))).t; assert.equal(none.audio.masks, undefined); assert.equal(none.audio.hidden, undefined); assert.equal(read(two, none), "a damn boat a damn ship");
});
test("a mask never moves to another word when a recording gets a new transcript", async () => {
  const c = ctx("that damn boat"), t = (await revise(c, await first(c, { media: "m1", from: 0, to: 3 }), mask(["damn"]))).t, op: Operation = { op: "set", set: { loudness: -16 } };
  const moved = ctx("um so that damn boat"); let r = await revise(moved, t, op);
  assert.deepEqual(r.t.audio.masks!.map((m) => m.word), ["w3"]); assert.equal(read(moved, r.t), "um so that d*** boat");
  // Heard as another word now: nobody knows where it is, so nothing goes on until the user says.
  const lost = ctx("so that dam boat"); await assert.rejects(revise(lost, t, op), /transcribed again.*"damn".*mask those words/s);
  r = await revise(lost, t, mask(["w2"])); assert.equal(heard(lost, r.t), "so that - boat");
  r = await revise(lost, t, mask(["damn"], "none")); assert.equal(r.t.audio.masks, undefined); assert.equal(read(lost, r.t), "so that dam boat");
  // Edits from before the spelling was kept.
  const old = structuredClone(t); delete old.audio.hidden; for (const m of old.audio.masks!) delete m.text;
  assert.equal((await revise(c, old, op)).t.audio.masks![0]!.text, "damn"); await assert.rejects(revise(ctx("so that dam boat"), old, op), /transcribed again/);
});
test("texts that Cutroom writes or draws show no hidden word", () => {
  const hidden = [{ text: "damn", sound: "bleep" as const }, { text: "what the hell", sound: "bleep" as const }];
  assert.equal(hideIn("DAMN, a god-damn dam! What the hell? https://x.org/damn", hidden), "D***, a god-d*** dam! W*** t** h***? https://x.org/damn");
  assert.deepEqual(hideInProps({ title: "Damn!", file: "damn.png", rows: [{ a: "damn" }] }, { title: { type: "text" }, file: { type: "media" }, rows: { type: "list" } }, hidden), { title: "D***!", file: "damn.png", rows: [{ a: "d***" }] });
  assert.equal(hideIn("damn", [{ ...hidden[0]!, kept: ["m1:w1"] }]), "damn");
});
