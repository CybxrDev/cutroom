import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ClipForm, Operation, OverlayForm } from "./forms.ts";
const home = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-mend-"));
const { Timeline } = await import("../core/schema.ts");
const time = await import("../core/time.ts");
const { assetsDir } = await import("../core/paths.ts");
const { Editor } = await import("./build.ts");
const { describe } = await import("./describe.ts");
const { speech, testProject } = await import("./fixture.ts");
type Timeline = ReturnType<typeof Timeline.parse>;

const ctx = { project: testProject(), transcripts: new Map([["m1", speech("m1")]]) }, words = ctx.transcripts.get("m1")!.words;
const blank = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }] });
async function make(clips: ClipForm[], overlays: OverlayForm[] = []) {
  const e = new Editor(ctx, blank, undefined, { punch_cuts: false });
  await e.looks(clips); e.insertClips(0, clips); await e.queue(overlays); await e.settle();
  return e.finish();
}
async function revise(base: Timeline, ...ops: Operation[]) {
  const e = new Editor(ctx, base, undefined, { punch_cuts: false }, base);
  for (const op of ops) await e.apply(op);
  await e.settle();
  return { t: e.finish(), notes: e.notes };
}
const said = (t: Timeline) => time.outputWords(t, ctx.transcripts).map((w) => w.text).join(" ");
const game = ctx.project.media.find((m) => m.role === "gameplay")!.id;

test("a repair stays with the speaker through other changes, and can be taken off again", async () => {
  const t = await make([{ from: "p0", color: { warmth: 0.2 }, steady: "gentle", tighten: false }]);
  assert.equal(t.main[0]!.repair!.grade!.warmth, 0.2);
  const pip = (await revise(t, { op: "change", ids: ["c1"], set: { layout: "pip", second: { media: game } } })).t.main[0]!;
  assert.equal(pip.mediaId, game); assert.equal(pip.repair, undefined); assert.equal(pip.secondary!.repair!.steady, "gentle"); assert.equal(pip.secondary!.repair!.grade!.warmth, 0.2);
  const off = (await revise(t, { op: "change", ids: ["c1"], set: { color: {}, steady: "none" } })).t.main[0]!;
  assert.equal(off.repair, undefined);
  const same = (await revise(t, { op: "replace", ids: ["c1"], clips: [{ from: "p1", tighten: false }] })).t.main[0]!, other = (await revise(t, { op: "replace", ids: ["c1"], clips: [{ media: game, from: 1, to: 3 }] })).t.main[0]!;
  assert.equal(same.repair!.steady, "gentle"); assert.equal(other.repair, undefined);
});
test("someone cut out as an inset stands on the lower edge, and wrong repairs are explained", async () => {
  const t = await make([{ from: "p0", tighten: false, layout: "pip", second: { media: game }, cutout: "person" }]), l = t.main[0]!.layout;
  assert.ok(l.type === "pip" && Math.abs(l.rect.y + l.rect.h - 1) < 1e-9);
  const bad: [ClipForm, RegExp][] = [[{ from: "p0", backdrop: "#000000" }, /needs cutout/], [{ from: "p0", cutout: "person", backdrop: "m99" }, /m99/], [{ from: "p0", cutout: "person", backdrop: "a b" }, /not known/], [{ from: "p0", color: { look_strength: 0.5 } }, /needs color.look/],
    [{ from: "p0", layout: "pip", second: { media: game }, cutout: "person", backdrop: "#ffffff" }, /takes no backdrop/]];
  for (const [f, why] of bad) await assert.rejects(make([f]), why);
});
test("a user's look is copied as plain numbers, and anything else is refused", async () => {
  const file = join(home, "My $(look).cube"), grey = (v: number) => `${v} ${v} ${v}`;
  await writeFile(file, `TITLE "a'; rm -rf"\nLUT_3D_SIZE 2\n${[0, .2, .2, .5, .2, .5, .5, 1].map(grey).join("\n")}\n`);
  const t = await make([{ from: "p0", color: { look: file, look_strength: 0.5 }, tighten: false }]), look = t.main[0]!.repair!.grade!.look!;
  assert.match(look.file, /^look-[a-z0-9-]+\.cube$/); assert.equal(look.strength, 0.5);
  assert.deepEqual(await readdir(assetsDir("p")), [look.file]);
  await assert.rejects(make([{ from: "p0", color: { look: "/etc/hosts" } }]), /cube|LUT|look/i);
  await assert.rejects(make([{ from: "p0", color: { look: "look-none-12345678.cube" } }]), /no look/);
});
test("freezing splits the clip between words, is silent, and later edits keep the held picture", async () => {
  const t = await make([{ from: "p0", to: "p1", tighten: false, zoom: "in" }]), w = words[5]!, before = time.outputDuration(t);
  const { t: f } = await revise(t, { op: "freeze", at: `w5+0.05`, seconds: 1.5 }), [a, held, b] = f.main;
  assert.equal(f.main.length, 3); assert.equal(held!.freeze, true); assert.ok(Math.abs(time.outputDuration(f) - before - 1.5) < 0.01);
  assert.equal(said(f), said(t)); assert.equal(a!.out, b!.in); assert.ok(a!.out <= w.start || a!.out >= w.end);
  assert.equal(held!.zoom!.from, a!.zoom!.to); assert.equal(b!.zoom!.from, a!.zoom!.to);
  assert.match(describe(ctx, f), new RegExp(`${held!.id} .*frozen`));
  const longer = (await revise(f, { op: "trim", ids: [held!.id], end: -0.5 })).t.main[1]!, cut = (await revise(f, { op: "cut", from: time.clipSpans(f)[1]!.start, to: time.clipSpans(f)[1]!.start + 0.5 })).t.main.find((c) => c.freeze)!;
  assert.deepEqual([longer.in, +(longer.out - longer.in).toFixed(3)], [held!.in, 2]); assert.deepEqual([cut.in, +(cut.out - cut.in).toFixed(3)], [held!.in, 1]);
});
test("a masked word is masked everywhere it is said, in captions too, and comes back", async () => {
  const t = await make([{ from: "p0", to: "p2" }]), { t: m, notes } = await revise(t, { op: "set", set: { mask: { words: ["bug"] } } }), uses = words.filter((w) => /^bug\W*$/i.test(w.text));
  assert.deepEqual(m.audio.masks!.map((x) => x.word), uses.map((w) => w.id)); assert.match(m.captions.corrections[`m1:${uses[0]!.id}`]!, /^b\*+/i);
  assert.match(notes.join(" "), /masked in sound and captions/); assert.match(describe(ctx, m), /b\*\*/);
  const back = (await revise(m, { op: "set", set: { mask: { words: ["bug"], sound: "none" } } })).t;
  assert.equal(back.audio.masks, undefined); assert.deepEqual(back.captions.corrections, t.captions.corrections);
  await assert.rejects(revise(t, { op: "set", set: { mask: { words: ["zebra"] } } }), /not in the transcript/);
});
test("something behind the person is written down and can be brought to the front", async () => {
  const t = await make([{ from: "p0", tighten: false }], [{ scene: "back-word", props: { text: "HI" }, at: "p0", behind: true }]);
  assert.equal(t.overlays[0]!.behind, true); assert.match(describe(ctx, t), /behind the person/);
  assert.equal((await revise(t, { op: "change", ids: ["o1"], set: { behind: false } })).t.overlays[0]!.behind, undefined);
});
