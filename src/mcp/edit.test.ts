import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ClipForm, Operation, OverlayForm } from "./forms.ts";
process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-edit-"));
const { Timeline } = await import("../core/schema.ts");
const time = await import("../core/time.ts");
const { Editor } = await import("./build.ts");
const { describe, review } = await import("./describe.ts");
const { largeFaces } = await import("./faces.ts");
const { speech, testProject } = await import("./fixture.ts");

const ctx = { project: testProject(), transcripts: new Map([["m1", speech("m1")]]) }, words = ctx.transcripts.get("m1")!.words;
const blank = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }] });
type Extra = { overlays?: OverlayForm[]; sfx?: { sound: string; at: string | number }[]; music?: { media: string }[] };
async function make(clips: ClipForm[], x: Extra = {}, o: { max_pause?: number; punch_cuts?: boolean } = { punch_cuts: false }) {
  const e = new Editor(ctx, blank, undefined, o);
  e.insertClips(0, clips); await e.queue(x.overlays, x.music, x.sfx);
  return { t: e.finish(), e };
}
async function revise(base: Timeline, ...ops: Operation[]) {
  const e = new Editor(ctx, base, undefined, { punch_cuts: false }, base);
  for (const op of ops) await e.apply(op);
  return { t: e.finish(), notes: e.notes };
}
type Timeline = ReturnType<typeof Timeline.parse>;
const said = (t: Timeline) => time.outputWords(t, ctx.transcripts).map((w) => w.text).join(" ");
const at = (t: Timeline, id: string) => { const x = [...t.overlays, ...t.audio.sfx, ...t.audio.music].find((o) => o.id === id); return x && time.resolveAnchor(t, x.at, ctx.transcripts); };
const ids = (t: Timeline) => t.main.map((c) => c.id);
/** No cut may touch a word that is heard, or let in part of one that is not. */
function clean(t: Timeline) {
  for (const c of t.main) for (const w of c.mediaId === "m1" ? words : []) for (const edge of [c.in, c.out]) assert.ok(edge <= w.start + 1e-6 || edge >= w.end - 1e-6, `${c.id} cuts ${w.id} at ${edge}`);
}

test("the fixture has the takes and fillers the tests rely on", () => {
  const p = ctx.transcripts.get("m1")!.phrases;
  assert.equal(p.length, 6); // the pause inside the second line splits it
  assert.equal(p[3]!.takeGroup, p[4]!.takeGroup);
  assert.equal(words[3]!.filler, true);
});
test("clips by phrase lose fillers and long pauses, cut between words", async () => {
  const { t, e } = await make([{ from: "p0", to: "p2" }]);
  assert.equal(said(t), "So this is, my level editor. The hardest bug took three weeks to find.");
  assert.deepEqual(ids(t), ["c1_1", "c1_2", "c1_3", "c1_4"]);
  assert.deepEqual([e.removed.fillers, e.removed.pauses], [1, 2]);
  clean(t);
  const kept = (await make([{ from: "p0", to: "p2", tighten: false }])).t;
  assert.equal(kept.main.length, 1); assert.match(said(kept), /um/);
});
test("seconds, clock times, text numbers, ranges in one string and words all work; cuts move off words", async () => {
  const w = words[8]!, { t } = await make([{ media: "m1", from: w.start + 0.05, to: String(words[10]!.end - 0.05) }, { from: "p0-p1" }, { from: "m1:w38", to: "w39" }, { media: "m2", from: "0:05", to: "0:07.5" }]);
  clean(t);
  assert.equal(said(t), "hardest bug took So this is, my level editor. The hardest bug took three Never trust");
  assert.deepEqual([t.main.at(-1)!.in, t.main.at(-1)!.out], [5, 7.5]);
});
test("the sound kept around words never reaches into another shot", async () => {
  const a = words[7]!, b = words[37]!, cutFrom = async (shots: number[], clip: ClipForm) => { const e = new Editor({ ...ctx, shots: new Map([["m1", shots]]) }, blank, undefined, { punch_cuts: false }); e.insertClips(0, [clip]); const m = e.finish().main; return [m[0]!.in, m.at(-1)!.out] as const; };
  for (const clip of [{ from: "w7", to: "w37" }, { from: "w7", to: "w37", tighten: false }, { media: "m1", from: a.start + 0.1, to: "w37" }]) {
    const [i, o] = await cutFrom([], clip); assert.ok(i < a.start - 0.05 && o > b.end + 0.05);
    const [i2, o2] = await cutFrom([1, a.start - 0.04, b.end + 0.04, 20], clip);
    assert.ok(i2 > a.start - 0.04 + 0.016 && i2 <= a.start, `starts at ${i2}`); assert.ok(o2 < b.end + 0.04 - 0.016 && o2 >= b.end, `ends at ${o2}`);
    // Changes exactly at the word's edge, or in the middle of a word, never cost more than a breath of it.
    const [i3, o3] = await cutFrom([a.start, b.end], clip); assert.ok(i3 > a.start && i3 <= a.start + 0.0121 && o3 < b.end && o3 >= b.end - 0.0301);
    assert.deepEqual(await cutFrom([a.start + 0.15, b.end - 0.15], clip), [i, o]);
  }
});
test("mistakes in clips say what to do", async () => {
  await assert.rejects(make([{ from: "p99" }]), /Clip 1 of 1.*p0 to p5/);
  await assert.rejects(make([{ from: "p3", to: "p1" }]), /comes before/);
  await assert.rejects(make([{ media: "m9", from: "p1" }]), /not in project/);
  await assert.rejects(make([{ media: "m2", from: "p1" }]), /no transcript/);
  await assert.rejects(make([{ from: "p1", layout: "pip" }]), /second/);
  await assert.rejects(make([{ from: "p1", crop: [0, 0, 1, 1] }]), /crop only works with/);
  await assert.rejects(make([{ from: "p1" }], { overlays: [{ scene: "title-pop", props: { nope: 1 }, at: 0 }] }), /has no prop "nope"/);
  await assert.rejects(make([{ from: "p1" }], { overlays: [{ media: "m3", at: "p4" }] }), /not spoken in this edit/);
});
test("a facecam over gameplay is audible, captioned, and the game runs on through its cuts", async () => {
  const { t } = await make([{ from: "p1", to: "p2", layout: "pip", second: { media: "m2", from: 4 } }, { from: "p5", layout: "split", second: { media: "m2" } }]);
  const [a, b, c] = t.main;
  assert.equal(a!.mediaId, "m2"); assert.equal(a!.secondary!.mediaId, "m1"); assert.equal(a!.secondary!.volume, 1); assert.ok(a!.volume < 0.5);
  assert.equal(a!.in, 4); assert.equal(b!.in, a!.out);
  assert.equal(c!.mediaId, "m1"); assert.ok(Math.abs(c!.secondary!.in! - b!.out) < 0.002); assert.ok(c!.secondary!.volume < 0.5);
  assert.equal(said(t), "The hardest bug took three weeks to find. Never trust your camera.");
  // Revisions treat the speaker as the clip, though the game is the main picture.
  const r = (await revise(t, { op: "cut", from: "w8" }, { op: "change", ids: ["c2"], set: { layout: "fill" } }, { op: "change", ids: ["c1"], set: { volume: 0.8, second: { volume: 0 } } })).t;
  assert.equal(said(r), "The bug took three weeks to find. Never trust your camera.");
  assert.equal(r.main.at(-1)!.layout.type, "fill"); assert.equal(r.main.at(-1)!.secondary, undefined);
  assert.equal(r.main[0]!.secondary!.volume, 0.8); assert.equal(r.main[0]!.volume, 0);
});
test("the game is lowered against the voice when a recording keeps them apart", async () => {
  await assert.rejects(make([{ from: "p1", game_volume: 0.3 }]), /one audio track/);
  const project = testProject(); Object.assign(project.media[0]!, { audioTracks: [{ index: 0 }, { index: 1, title: "Mic" }], voiceTrack: 1 });
  const e = new Editor({ ...ctx, project }, blank, undefined, { punch_cuts: false });
  e.insertClips(0, [{ from: "p1", game_volume: 0.3 }]);
  const t = e.finish(); assert.deepEqual(t.main[0]!.trackVolumes, { 0: 0.3 });
  const r = new Editor({ ...ctx, project }, t, undefined, {}, t);
  await r.apply({ op: "change", ids: ["c1"], set: { speed: 1.2 } }); assert.deepEqual(r.finish().main[0]!.trackVolumes, { 0: 0.3 });
});
test("jump cuts alternate the framing, and a slow zoom runs through its pieces", async () => {
  const jump = (await make([{ from: "p0", to: "p2" }], {}, { punch_cuts: true })).t;
  assert.ok(jump.main.some((c) => c.zoom) && jump.main.some((c) => !c.zoom));
  const slow = (await make([{ from: "p0", to: "p2", zoom: "in" }])).t.main.map((c) => c.zoom!);
  assert.equal(slow[0]!.from, 1); assert.equal(slow.at(-1)!.to, 1.12);
  slow.slice(1).forEach((z, i) => assert.equal(z.from, slow[i]!.to));
});
test("overlays land on words, phrases, clips and seconds", async () => {
  const { t } = await make([{ from: "p2" }, { from: "p4" }], { overlays: [{ scene: "title-pop", props: { title: "Hi" }, at: 0.2 }, { media: "m3", at: "w31", until: "w33" }, { media: "m2", at: "c2-0.5", seconds: 1 }], sfx: [{ sound: "pop", at: "w31+0.1" }], music: [{ media: "m2" }] });
  const w = (id: string) => time.outputWords(t, ctx.transcripts).find((x) => x.id === id)!;
  assert.equal(at(t, "o1"), 0.2); assert.equal(at(t, "o2"), w("w31").start);
  assert.ok(Math.abs(w("w31").start + t.overlays[1]!.duration - w("w33").end) < 0.002);
  assert.ok(Math.abs(at(t, "o3")! - (time.clipSpans(t)[1]!.start - 0.5)) < 0.001);
  assert.ok(Math.abs(at(t, "s1")! - w("w31").start - 0.1) < 1e-6); assert.deepEqual(t.audio.music[0]!.at, { t: 0 });
});

const base = (await make([{ from: "p1", to: "p2" }, { from: "p4" }, { from: "p5" }], { overlays: [{ media: "m3", at: "w29", seconds: 1 }, { scene: "title-pop", props: { title: "Hi" }, at: "c3+0.2" }] })).t;
test("graphics stay on their footage through every kind of revision", async () => {
  const gap = (t: Timeline) => at(t, "o1")! - time.outputWords(t, ctx.transcripts).find((w) => w.id === "w29")!.start;
  for (const ops of [[{ op: "remove", ids: ["c1"] }], [{ op: "move", ids: ["c2"], after: "start" }], [{ op: "cut", from: "w26", to: "w27" }], [{ op: "trim", ids: ["c2"], start: 0.4 }], [{ op: "insert", after: "start", clips: [{ from: "p0" }] }]] as Operation[][]) {
    const { t } = await revise(base, ...ops);
    clean(t); assert.ok(Math.abs(gap(t)) < 1e-6, ops[0]!.op); assert.ok(Math.abs(at(t, "o2")! - time.clipSpans(t).find((s) => s.clip.id === "c3")!.start - 0.2) < 0.001);
  }
  // Cutting the first words of a clip moves a title placed on its start to what now comes first.
  const opened = (await make([{ from: "p1", to: "p2" }], { overlays: [{ scene: "title-pop", props: { title: "Hi" }, at: 0 }] })).t;
  assert.equal(at((await revise(opened, { op: "cut", from: "p1" })).t, "o1"), 0);
  const gone = await revise(base, { op: "remove", ids: ["c3"] });
  assert.equal(at(gone.t, "o2"), undefined); assert.match(gone.notes.join(), /Removed overlay o2/);
  const swapped = await revise(base, { op: "replace", ids: ["c3"], clips: [{ from: "p0" }] });
  assert.ok(Math.abs(at(swapped.t, "o2")! - time.clipSpans(swapped.t).find((s) => s.clip.id.startsWith("c3"))!.start - 0.2) < 0.001);
});
test("cutting by seconds uses the base version's clock and whole words", async () => {
  const ws = time.outputWords(base, ctx.transcripts), a = ws.find((w) => w.id === "w28")!, b = ws.find((w) => w.id === "w30")!;
  const { t } = await revise(base, { op: "remove", ids: ["c1"] }, { op: "cut", from: a.start + 0.05, to: b.end - 0.05 });
  assert.equal(said(t), "It turned camera was upside down the whole time. Never trust your camera.".replace("camera was", "camera was"));
  clean(t);
  assert.deepEqual(ids(t), ["c2_1", "c2_2", "c3"]);
  assert.equal(said((await revise(base, { op: "cut", from: "w38", to: "w39" })).t).endsWith("time. your camera."), true);
});
test("trims roll over pieces and can add footage back", async () => {
  const long = (await revise(base, { op: "trim", ids: ["c1"], start: 2 })).t;
  assert.ok(time.outputDuration(base) - time.outputDuration(long) > 1.6); clean(long);
  const more = (await revise(base, { op: "trim", ids: ["c3"], end: -0.5 })).t;
  assert.ok(Math.abs(time.outputDuration(more) - time.outputDuration(base) - 0.5) < 0.05);
  await assert.rejects(revise(base, { op: "trim", ids: ["c3"], start: 30 }), /only 1\.\ds long/);
});
test("settings, captions and extras can be changed, and bad operations are explained", async () => {
  const { t } = await revise(base, { op: "set", set: { format: "long", captions: { position: "top", fix: { camera: "Kamera", "w38": "Always", "turned out": "Surprise:" }, emphasize: ["trust"] } } }, { op: "change", ids: ["o1"], set: { seconds: 2, at: "w30" } }, { op: "add", sfx: [{ sound: "ding", at: "c3" }] });
  assert.equal((await revise(base, { op: "set", set: { captions: { preset: "none" } } })).t.captions.enabled, false);
  await assert.rejects(revise(base, { op: "set", set: { captions: { preset: "karaoke" } } }), /not a caption preset. Presets: .*bold-pop/);
  assert.equal(t.format.width, 1920); assert.equal(t.captions.position, "top"); assert.equal(t.captions.corrections["m1:w38"], "Always");
  assert.equal(t.captions.corrections["m1:w31"], "Kamera"); assert.equal(t.captions.corrections["m1:w41"], "Kamera.");
  assert.deepEqual([t.captions.corrections["m1:w27"], t.captions.corrections["m1:w28"]], ["Surprise:", ""]);
  assert.equal(t.overlays[0]!.duration, 2); assert.deepEqual(ids(t), ids(base));
  for (const [op, why] of [[{ op: "remove", ids: ["c9"] }, /no "c9".*c1, c2, c3.*o1, o2/], [{ op: "trim", ids: ["c1"] }, /needs start or end/], [{ op: "cut", from: "p0" }, /None of the words/], [{ op: "move", ids: ["c1"], after: "c1" }, /being moved/],
    [{ op: "change", ids: ["c1"], set: { zom: "in" } }, /zom/], [{ op: "remove", ids: ["c1", "c2", "c3"] }, /no clips left/], [{ op: "insert", clips: [{ from: "p0" }] }, /needs after/], [{ op: "set", set: { style: "nope" } }, /no style "nope"/], [{ op: "trim", ids: ["c1"], clips: [] }, /does not take clips/]] as [Operation, RegExp][]) await assert.rejects(revise(base, op), why, JSON.stringify(op));
});
test("the review finds repeated takes, repeated footage and length", async () => {
  const info = { id: "short", description: "", width: 1080, height: 1920, fps: 30, duration: { min: 15, max: 60 }, safe: { top: 0, right: 0, bottom: 0, left: 0 }, captions: {}, pacing: [] };
  const found = (await review(ctx, (await make([{ from: "p3" }, { from: "p4" }, { from: "p5" }, { from: "p5" }])).t, info)).join("\n");
  // The same line in other words, split over two phrases and not marked as a take.
  const line = (id: string, from: number, text: string) => text.split(" ").map((w, i) => ({ id: `w${from + i}`, text: w, start: from + i * 0.3 + 1, end: from + i * 0.3 + 1.25 }));
  const parts = [line("p0", 0, "The story of Fairview is really a story of a town in transition."), line("p1", 12, "So the story of Fairview,"), line("p2", 15, "it is a town in transition."), line("p3", 22, "Two roads meet near the old mill.")];
  const other = { ...ctx, transcripts: new Map([["m1", { mediaId: "m1", language: "en", model: "t", words: parts.flat(), phrases: parts.map((ws, i) => ({ id: `p${i}`, start: ws[0]!.start, end: ws.at(-1)!.end, text: ws.map((w) => w.text).join(" "), wordIds: ws.map((w) => w.id) })) }]]) };
  const e = new Editor(other, blank, undefined, { punch_cuts: false });
  e.insertClips(0, [{ from: "p0" }, { from: "p1", to: "p3" }]);
  const close = (await review(other, e.finish(), info)).join("\n");
  assert.match(close, /p0 and p1-p2 say much the same/); assert.doesNotMatch(close, /p3/);
  assert.match(found, /p3 and p4 are takes of the same line/); assert.match(found, /plays twice: w38 to w41/); assert.match(found, /under the usual 15s/);
  assert.doesNotMatch((await review(ctx, base, info)).join("\n"), /takes of the same|Cut through/);
});

const spans = (t: Timeline) => time.clipSpans(t);
const teaser = async (x: Extra = {}) => (await make([{ from: "p5" }, { from: "p0" }, { from: "p5" }], x)).t;
test("a graphic stays with its clip when the same line is also used elsewhere", async () => {
  const { t } = await make([{ from: "p0" }, { from: "p5" }], { overlays: [{ media: "m3", at: "p5", seconds: 1 }] });
  assert.equal((t.overlays[0]!.at as { clip: string }).clip, "c2");
  const r = (await revise(t, { op: "insert", after: "start", clips: [{ from: "p5" }] })).t, body = spans(r).find((s) => s.clip.id === "c2")!;
  assert.ok(at(r, "o1")! >= body.start, "it jumped to the teaser");
  // An edit from before clips were recorded behaves the same.
  const old = structuredClone(t); delete (old.overlays[0]!.at as { clip?: string }).clip;
  assert.equal(at((await revise(old, { op: "insert", after: "start", clips: [{ from: "p5" }] })).t, "o1"), at(r, "o1"));
  // It follows a piece of its clip, and never moves to the teaser when its own clip goes.
  const split = (await revise(r, { op: "cut", from: "c2:w39" })).t;
  assert.equal((split.overlays[0]!.at as { clip: string }).clip, "c2_1");
  const gone = await revise(r, { op: "remove", ids: ["c2"] });
  assert.equal(gone.t.overlays.length, 0); assert.match(gone.notes.join(), /Removed overlay o1/);
  // Taken out and put back elsewhere in one revision: it goes along.
  const moved = (await revise(t, { op: "remove", ids: ["c2"] }, { op: "insert", after: "start", clips: [{ from: "p5" }] })).t;
  assert.equal((moved.overlays[0]!.at as { clip: string }).clip, "c3");
});
test("footage used twice: until ends at the first run, and another use can be named", async () => {
  const t = await teaser({ overlays: [{ media: "m3", at: "p5", until: "p5" }, { media: "m3", at: "c3:p5", until: "p5" }] });
  assert.ok(t.overlays[0]!.duration < 1.5); assert.ok(at(t, "o2")! > spans(t).at(-1)!.start); assert.ok(t.overlays[1]!.duration < 1.5);
  const { e } = await make([{ from: "p5" }, { from: "p0" }, { from: "p5" }], { overlays: [{ media: "m3", at: "p5", seconds: 1 }] });
  assert.match(e.notes.join(), /plays in c1 and c3.*"c3:p5"/);
});
test("cutting a line that plays twice asks which one", async () => {
  const t = await teaser();
  await assert.rejects(revise(t, { op: "cut", from: "p5" }), /plays 2 times, in c1 and c3.*"c1:p5" or "c3:p5"/);
  assert.deepEqual(ids((await revise(t, { op: "cut", from: "c3:p5" })).t), ["c1", "c2_1", "c2_2"]);
  assert.deepEqual(ids((await revise(t, { op: "cut", from: "c1:p5" })).t), ["c2_1", "c2_2", "c3"]);
});
test("an overlay remembers what it lasts through, and its length follows every cut", async () => {
  const { t } = await make([{ from: "p4" }, { from: "p5" }], { overlays: [{ media: "m3", at: "p4", until: "p4" }, { media: "m3", at: "c1", until: "c1" }] }), w = (x: Timeline, id: string) => time.outputWords(x, ctx.transcripts).find((o) => o.id === id)!;
  assert.deepEqual(t.overlays[0]!.until, { mediaId: "m1", word: "w37", clip: "c1" });
  const ends = (x: Timeline, i: number, id: string) => Math.abs(at(x, x.overlays[i]!.id)! + x.overlays[i]!.duration - w(x, id).end);
  const r = (await revise(t, { op: "cut", from: "w28", to: "w35" })).t;
  assert.ok(ends(r, 0, "w37") < 0.01); assert.ok(Math.abs(at(r, "o2")! + r.overlays[1]!.duration - spans(r).find((s) => s.clip.id === "c2")!.start) < 0.04);
  // And again on the revision, now with the last word itself gone.
  const again = (await revise(r, { op: "cut", from: "w37" })).t;
  assert.equal(again.overlays[0]!.until!.word, "w36"); assert.ok(ends(again, 0, "w36") < 0.01);
  assert.equal((await revise(t, { op: "change", ids: ["o1"], set: { seconds: 2 } })).t.overlays[0]!.until, undefined);
});
const sameSession = () => { const project = testProject(); project.media[1]!.duration = 24.3; return { ...ctx, project }; };
const build = (c: typeof ctx, clips: ClipForm[], base?: Timeline) => { const e = new Editor(c, base ?? blank, undefined, { punch_cuts: false }, base); if (!base) e.insertClips(0, clips); return e; };
const lag = (c: Timeline["main"][number]) => c.layout.type === "pip" ? c.in - c.secondary!.in! : c.secondary!.in! - c.in;
test("a facecam and its gameplay stay in step through every cut", async () => {
  const c = sameSession(), e = build(c, [{ from: "p0", to: "p5", layout: "pip", second: { media: "m2" } }]), t = e.finish();
  assert.ok(t.main.length > 4); for (const x of t.main) assert.ok(Math.abs(lag(x)) < 0.002, x.id);
  assert.match(e.notes.join(), /equally long, so they are kept in step/);
  // Added, replaced and re-laid clips keep the distance, also when the caller sets it.
  const late = build(c, [{ from: "p4", layout: "pip", second: { media: "m2", from: 15 } }, { from: "p1", layout: "pip", second: { media: "m2" } }]).finish(), by = 15 - late.main[0]!.secondary!.in!;
  for (const x of late.main) assert.ok(Math.abs(lag(x) - by) < 0.002, x.id);
  const r = build(c, [], late); await r.apply({ op: "replace", ids: ["c1"], clips: [{ from: "p5" }] }); await r.apply({ op: "insert", after: "end", clips: [{ from: "p0", layout: "split", second: { media: "m2" } }] });
  for (const x of r.finish().main) assert.ok(Math.abs(lag(x) - by) < 0.002, x.id);
  // Files of different length: running on is the default, says so, and can be changed.
  const other = await make([{ from: "p0", to: "p2", layout: "pip", second: { media: "m2" } }]);
  assert.match(other.e.notes.join(), /set second.sync true/);
  const fixed = (await revise(other.t, { op: "change", ids: ["c1"], set: { second: { sync: true } } })).t.main.map(lag);
  assert.ok(fixed.every((l) => Math.abs(l - fixed[0]!) < 0.002));
  assert.ok(build(c, [{ from: "p0", to: "p2", layout: "pip", second: { media: "m2", sync: false } }]).finish().main.some((x) => Math.abs(lag(x)) > 0.3));
});
test("two files holding the same speech are aligned by it", () => {
  const b = speech("m2"); for (const w of b.words) { w.start += 1.23; w.end += 1.23; }
  const t = build({ ...ctx, transcripts: new Map([["m1", ctx.transcripts.get("m1")!], ["m2", b]]) }, [{ media: "m1", from: "p0", to: "p2", layout: "split", second: { media: "m2" } }]).finish();
  for (const x of t.main) assert.ok(Math.abs(lag(x) - 1.23) < 0.01);
});
test("a finished sentence keeps its breath before another place, and never sound that plays again", async () => {
  // w6 "editor." is followed by a pause of a second, w5 "level" by none.
  const after = async (clips: ClipForm[]) => (await make(clips)).t.main;
  const [a] = await after([{ from: "w0", to: "w6", tighten: false }, { from: "p5" }]); assert.ok(Math.abs(a!.out - words[6]!.end - 0.24) < 1e-6);
  const [b] = await after([{ from: "w0", to: "w5", tighten: false }, { from: "p5" }]); assert.ok(b!.out <= words[6]!.start && b!.out - words[5]!.end < 0.03);
  const [c, d] = await after([{ from: "w34", to: "w37" }, { from: "p5" }]); assert.ok(c!.out <= d!.in, `${c!.out} ${d!.in}`);
});
test("a sentence broken off or joined in the middle is reported, fillers and an opening And are not", async () => {
  const about = async (clips: ClipForm[]) => (await review(ctx, (await make(clips)).t)).filter((w) => /middle of a sentence/.test(w)).join("\n");
  assert.match(await about([{ from: "w7", to: "w9" }, { from: "p5" }]), /stops in the middle of a sentence: c1 after w9 "The hardest bug", which goes on "took three weeks to"/);
  assert.match(await about([{ from: "w40", to: "w41" }]), /starts in the middle of a sentence: c1 at w40/);
  // A hidden word stays hidden here too.
  const base = (await make([{ from: "w7", to: "w9" }, { from: "p5" }])).t, covered = (await revise(base, { op: "set", set: { mask: { words: ["bug"] } } } as Operation)).t;
  assert.match((await review(ctx, covered)).join("\n"), /after w9 "The hardest b\*\*"/);
  // Other scripts end their sentences with other signs, and some transcripts have none.
  for (const [text, end] of [["これ は 本 です", "。"], ["यह एक किताब है", "।"], ["هل هذا كتاب", "؟"], ["no signs at all", ""]] as const) {
    let at = 0; const ws = [0, 1, 2].flatMap((p) => text.split(" ").map((x, i, all) => ({ id: `w${p * all.length + i}`, text: x + (i === all.length - 1 ? end : ""), start: at += 0.32, end: at + 0.3, confidence: 1 }))), n = ws.length / 3;
    const foreign = { ...ctx, transcripts: new Map([["m1", { ...ctx.transcripts.get("m1")!, words: ws, phrases: [0, 1, 2].map((p) => ({ id: `p${p}`, start: ws[p * n]!.start, end: ws[p * n + n - 1]!.end, text, wordIds: ws.slice(p * n, p * n + n).map((w) => w.id) })) }]]) };
    assert.doesNotMatch((await review(foreign, build(foreign, [{ from: "p1" }]).finish())).join("\n"), /middle of a sentence/, text);
  }
  assert.equal(await about([{ from: "p0", to: "p2" }, { from: "p5" }]), "");
  assert.equal(await about([{ from: "w7", to: "w9" }, { from: "w10", to: "w14" }]), "");
});
test("a chosen frame rate stays when the format changes", async () => {
  const { t } = await make([{ from: "p0" }]), set = async (b: Timeline, s: object) => (await revise(b, { op: "set", set: s } as Operation)).t;
  const one = await set(await set(t, { format: "short" }), { fps: 60 }); assert.equal(one.format.fps, 60);
  const two = await set(one, { format: "youtube" }); assert.deepEqual([two.format.width, two.format.fps], [1920, 60]);
});
test("a start for the second picture is kept or explained", async () => {
  const { t, e } = await make([{ from: "p4", layout: "pip", second: { media: "m2", from: 28 } }]);
  assert.equal(t.main[0]!.in, 28); assert.match(e.notes.join(), /m2 ends at 30\.0s.*last frame is held.*start it at 25\.5s or earlier/);
  await assert.rejects(make([{ from: "p4", layout: "pip", second: { media: "m2", from: 31 } }]), /30\.0s long, so second.from cannot be 31/);
  const wrap = await make([{ from: "p4", layout: "split", second: { media: "m2", from: 24 } }, { from: "p0", layout: "split", second: { media: "m2" } }]);
  assert.match(wrap.e.notes.join(), /m2 is used up, so it starts again from 0/);
  await assert.rejects(make([{ from: "p5", layout: "split", crop: [0, 0, 0.5, 1], second: { from: 3, crop: [0.5, 0, 0.5, 1] } }]), /always play in step/);
});
test("replacing or cutting pieces never makes ids that mean two things", async () => {
  const { t } = await make([{ from: "p0", to: "p2" }]);
  const one = (await revise(t, { op: "replace", ids: ["c1_2"], clips: [{ from: "p5" }] })).t;
  assert.deepEqual(ids(one), ["c1_1", "c2", "c1_3", "c1_4"]);
  const many = (await revise(t, { op: "replace", ids: ["c1_2"], clips: [{ from: "p0" }] })).t;
  assert.equal(new Set(ids(many)).size, many.main.length); assert.deepEqual(ids(many), ["c1_1", "c2_1", "c2_2", "c1_3", "c1_4"]);
  const lines = describe(ctx, one).split("\n").filter((l) => /^c\d/.test(l)).map((l) => l.split(" 0")[0]!.split(/ \d/)[0]);
  assert.equal(new Set(lines).size, lines.length); assert.ok(lines.includes("c1_1") && lines.includes("c1_3 to c1_4"));
  // The number of a removed piece is not given to another.
  assert.ok(!ids((await revise(t, { op: "remove", ids: ["c1_4"] }, { op: "cut", from: "w8" })).t).includes("c1_4"));
  assert.deepEqual(ids((await revise(one, { op: "replace", ids: ["c2"], clips: [{ from: "p4" }] })).t), ["c1_1", "c2", "c1_3", "c1_4"]);
});
test("change moves between split, pip and fill", async () => {
  const pip = (await make([{ from: "p5", layout: "pip", second: { media: "m2", from: 4 }, crop: [0, 0, 0.5, 0.5] }])).t, to = async (t: Timeline, set: Record<string, unknown>) => (await revise(t, { op: "change", ids: ["c1"], set })).t;
  const split = await to(pip, { layout: "split" }), c = split.main[0]!;
  assert.deepEqual([c.layout.type, c.mediaId, c.secondary!.mediaId, c.secondary!.in, (c.layout as { primaryCrop?: object }).primaryCrop], ["split", "m1", "m2", 4, { x: 0, y: 0, w: 0.5, h: 0.5 }]);
  const back = await to(split, { layout: "pip" }); assert.deepEqual(back.main[0], pip.main[0]);
  const fill = await to(pip, { layout: "fill" }); assert.equal(fill.main[0]!.secondary, undefined);
  assert.equal((await to(fill, { second: { media: "m2" } })).main[0]!.layout.type, "split");
  assert.equal((await to(fill, { layout: "pip", second: { media: "m2" } })).main[0]!.layout.type, "pip");
  for (const t of [split, back, fill]) assert.equal(said(t), said(pip));
});
test("an operation that changes nothing fails with a reason", async () => {
  for (const [ops, why] of [[[{ op: "trim", ids: ["c3"], start: 0.15 }], /inside a word/], [[{ op: "move", ids: ["c1"], after: "start" }], /already in that place/], [[{ op: "set", set: { style: "clean" } }], /already has these values/],
    [[{ op: "change", ids: ["o1"], set: { seconds: 1 } }], /already has/], [[{ op: "replace", ids: ["c3"], clips: [{ from: "p0" }] }, { op: "cut", from: "p5" }], /already removed or replaced/], [[{ op: "set", set: { captions: { fix: { zebra: "x" } } } }], /"zebra" was not found/],
    [[{ op: "change", ids: ["o1"], set: { at: "w29" } }], /exactly as it was/], [[{ op: "move", ids: ["c1"], after: "end" }, { op: "move", ids: ["c1"], after: "start" }], /exactly as it was/]] as [Operation[], RegExp][]) await assert.rejects(revise(base, ...ops), why, JSON.stringify(ops));
  const end = (await make([{ media: "m2", from: 20, to: 29.5 }])).t;
  assert.match((await revise(end, { op: "trim", ids: ["c1"], end: -3 })).notes.join(), /Only 0\.5s could be added/);
  await assert.rejects(revise((await make([{ media: "m2", from: 20, to: 30 }])).t, { op: "trim", ids: ["c1"], end: -3 }), /no more footage/);
});
test("without the transcript a revision is refused, and nothing is dropped", () => {
  assert.throws(() => new Editor({ project: ctx.project, transcripts: new Map() }, base, undefined, {}, base), /transcript of m1 is missing.*o1.*import_media/);
});

test("medium sits between fill and fit, keeps the face, and can be changed either way", async () => {
  const { t } = await make([{ from: "p0", to: "p2", layout: "medium" }, { from: "p5", layout: "fit", amount: 0.3, focus: [0.4, 0.5] }], {}, { punch_cuts: true });
  assert.deepEqual(t.main[0]!.layout, { type: "fit", background: "blur", amount: 0.5, focus: "auto" });
  assert.ok(t.main.some((c) => c.zoom), "jump cuts still change the framing");
  assert.deepEqual(t.main.at(-1)!.layout, { type: "fit", background: "blur", amount: 0.3, focus: { x: 0.4, y: 0.5 } });
  assert.match(describe(ctx, t), /\[medium\].*\[fit amount 0.3, focus 0.4,0.5\]/s);
  const last = t.main.at(-1)!.id, layout = async (set: Record<string, unknown>) => (await revise(t, { op: "change", ids: [last], set })).t.main.at(-1)!.layout;
  assert.deepEqual(await layout({ layout: "fit" }), { type: "fit", background: "blur", amount: 0, focus: "auto" });
  assert.deepEqual(await layout({ amount: 0.6 }), { type: "fit", background: "blur", amount: 0.6, focus: { x: 0.4, y: 0.5 } });
  assert.deepEqual(await layout({ layout: "fill" }), { type: "fill", focus: { x: 0.4, y: 0.5 } });
  assert.equal((await layout({ speed: 1.5 }) as { amount: number }).amount, 0.3);
  await assert.rejects(make([{ from: "p0", layout: "fit", focus: [0.4, 0.5] }]), /focus only works with layout fill or medium/);
  await assert.rejects(make([{ from: "p0", amount: 0.4 }]), /amount only works with layout fit or medium/);
});
test("a face that fills the frame is reported with the change that helps", async () => {
  const track = (w: number) => async (_: string, mediaId: string) => ({ mediaId, step: 0.2, cuts: [], samples: [{ t: 0.6, x: 0.4, y: 0.2, w, h: 0.4, score: 1 }] });
  const { t } = await make([{ from: "p0" }, { media: "m2", from: 0, to: 2 }]), look = (x: Timeline, w: number) => largeFaces(ctx.project, x, [0.2, 3.5], undefined, track(w));
  // A vertical frame shows 32% of the width of a wide picture, so a face of 20% takes 63% of it.
  assert.match((await look(t, 0.2))!, /up to 63%.* in 1 clip \(c1\).*"ids":\["c1"\],"set":\{"layout":"medium"\}/);
  assert.equal(await look(t, 0.12), undefined);
  assert.equal(await look((await make([{ from: "p0", layout: "medium" }])).t, 0.2), undefined);
});
test("the presenter moves between the full picture and the corner by itself, unless a cut or a card is wanted", async () => {
  const corner = { from: "p1", layout: "corner", second: { media: "m2", from: 0 } } as const;
  const { t } = await make([{ from: "p0" }, corner, { from: "p2" }], {}, { punch_cuts: false, max_pause: 5 }), inset = t.main.find((c) => c.layout.type === "pip")!, entries = (x: Timeline) => x.main.filter((c) => c.transitionIn).map((c) => `${c.id.replace(/_\d+$/, "")} ${c.transitionIn!.type}`);
  assert.deepEqual(entries(t), ["c2 move", "c3 move"]);
  assert.ok(inset.layout.type === "pip" && inset.layout.radius === 0.5 && inset.layout.border! > 0 && Math.abs(inset.layout.rect.w * 1080 - inset.layout.rect.h * 1920) < 1);
  assert.match(describe(ctx, t), /corner circle over m2, move in/);
  const cut = await make([{ from: "p0" }, { ...corner, transition: "none" }]); assert.deepEqual(entries(cut.t), []);
  const card = await make([{ from: "p0" }, corner, { from: "p2" }], { overlays: [{ scene: "statement", at: "p2", seconds: 1, props: { text: "Three *weeks*" } }] }); assert.deepEqual(entries(card.t), ["c2 move"]);
  // An edit from before is not given moves it did not have.
  const old = await revise(cut.t, { op: "change", ids: ["c1"], set: { volume: 0.5 } }); assert.deepEqual(entries(old.t), []);
  const plain = await revise(t, { op: "change", ids: ["c2"], set: { layout: "pip" } }), l = plain.t.main.find((c) => c.layout.type === "pip")!.layout; assert.ok(l.type === "pip" && l.radius < 0.5 && !l.border);
});
test("transitions, colours by meaning and the backdrop are written down, and a style brings its captions", async () => {
  const { t } = await make([{ from: "p0" }, { from: "p1", transition: "whip" }, { from: "p2", layout: "fit", background: "style" }], {}, { punch_cuts: false });
  assert.deepEqual(t.main.find((c) => c.transitionIn)!.transitionIn, { type: "whip", duration: 0.3 });
  assert.ok(t.main.some((c) => c.layout.type === "fit" && c.layout.background === "style"));
  const r = await revise(t, { op: "set", set: { captions: { colors: { bug: "bad", w4: "none" }, position: "upper" } } });
  assert.deepEqual(r.t.captions.tones, { bug: "bad", "m1:w4": "none" }); assert.equal(r.t.captions.position, "upper");
  const { loadFormat } = await import("../scenes/index.ts"), info = await loadFormat("short"), first = { ...info.captions };
  const e = new Editor(ctx, { ...t, captions: { ...t.captions, preset: first.preset!, position: first.position!, maxWords: first.maxWords! } }, info, {}, t);
  await e.apply({ op: "set", set: { style: "story-short" } }); assert.deepEqual([e.t.captions.preset, e.t.captions.position], ["meaning-pop", "upper"]);
});
test("a voice with nothing to see gets a guide for scenes", async () => {
  const { guideFor } = await import("./guides.ts"), p = testProject(), voice = { ...p, media: [{ ...p.media[0]!, kind: "audio" as const, role: "talking" as const }] };
  assert.deepEqual([(await guideFor({ ...voice, title: "Robux" }))?.id, (await guideFor({ ...voice, title: "How servers work" }))?.id, (await guideFor({ ...voice, title: "Robux" }, true))?.id], ["story-short", "3d-explainer", "3d-explainer"]);
  assert.equal((await guideFor({ ...voice, title: "Robux" }))?.style, "story-short");
});
test("a bare word id is enough when only one recording of the edit can mean it", async () => {
  const short = { ...speech("m7"), mediaId: "m7" }; short.words = short.words.slice(0, 8); short.phrases = short.phrases.slice(0, 1);
  const project = testProject(), two = { project: { ...project, media: [...project.media, { ...project.media.find((m) => m.id === "m1")!, id: "m7" }] }, transcripts: new Map([["m1", speech("m1")], ["m7", short]]) };
  const build = async (clips: ClipForm[], ...ops: Operation[]) => { const e = new Editor(two, blank, undefined, { punch_cuts: false }); e.insertClips(0, clips); const t = e.finish(), r = new Editor(two, t, undefined, { punch_cuts: false }, t); for (const op of ops) await r.apply(op); return r.finish(); };
  const fix = (id: string): Operation => ({ op: "set", set: { captions: { fix: { [id]: "Fixed" } } } });
  // m7 has no w38. Both have w5, but only m1 says it here. When both do, the question stays.
  assert.deepEqual((await build([{ from: "m1:p4", to: "m1:p5" }, { from: "m7:w0", to: "m7:w2" }], fix("w38"))).captions.corrections, { "m1:w38": "Fixed" });
  assert.deepEqual((await build([{ from: "m1:w5", to: "m1:w6" }, { from: "m7:w0", to: "m7:w2" }], fix("w5"))).captions.corrections, { "m1:w5": "Fixed" });
  await assert.rejects(build([{ from: "m1:w0", to: "m1:w2" }, { from: "m7:w0", to: "m7:w2" }], fix("w1")), /Which media is "w1" in/);
  assert.equal((await build([{ from: "m1:w5", to: "m1:w6" }, { from: "m7:w0", to: "m7:w2" }], { op: "add", sfx: [{ sound: "ding", at: "w6" }] })).audio.sfx.length, 1);
});
