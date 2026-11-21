import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Operation } from "./forms.ts";
const dir = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-hits-"));
const { Timeline } = await import("../core/schema.ts");
const { clipSpans } = await import("../core/time.ts");
const store = await import("../core/store.ts");
const { ffmpeg } = await import("../core/ffmpeg.ts");
const { probe: measure } = await import("../analyze/index.ts");
const { closeFrames, findBeats, hitMarks, userHits } = await import("../repair/index.ts");
const { detect } = await import("../render/fixtures.ts");
const { renderTimeline } = await import("../render/index.ts");
const { Editor, loadContext } = await import("./build.ts");
const { describe } = await import("./describe.ts");
after(() => rm(dir, { recursive: true, force: true }));

const probe = async (path: string) => ({ ...await measure(path), path, name: path.split("/").at(-1)! });
type Edit = ReturnType<typeof Timeline.parse>;
const BPM = 128, beat = 60 / BPM, DROP = 0.2 + 16 * beat;
/** Kicks at 128 a minute, louder and fuller from the drop on. */
const song = join(dir, "song.wav");
{ const at = `mod(t-0.2+${beat},${beat})`; await ffmpeg(["-f", "lavfi", "-i", `aevalsrc='(0.25+0.55*gte(t,${DROP}))*sin(2*PI*(55+60*exp(-${at}*30))*${at})*exp(-${at}*12)+0.06*gte(t,${DROP})*(random(0)-0.5)':s=44100:d=24`, song]); }
/** One frame flashes white at each of these frames; the rest is dark. */
const game = async (fps: number, frames: number[]) => { const file = join(dir, `game${fps}.mp4`); await ffmpeg(["-f", "lavfi", "-i", `color=c=0x203040:s=320x180:r=${fps}:d=40,drawbox=c=white:t=fill:enable='${frames.map((f) => `between(n,${f},${f + fps / 30 * 2 - 1})`).join("+")}'`, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest", "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-pix_fmt", "yuv420p", "-c:a", "aac", file]); return file; };
async function start(title: string, fps: number, frames: number[]) {
  const p = await store.createProject(title), a = await probe(await game(fps, frames)), b = await probe(song);
  await store.updateProject(p.id, (x) => { x.media = [{ ...a, id: "m1", role: "gameplay" }, { ...b, id: "m2", role: "music" }] as typeof x.media; });
  return p.id;
}
const blank = (fps: number) => Timeline.parse({ schema: 1, format: { width: 320, height: 180, fps }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }], captions: { enabled: false } });
async function edit(project: string, base: Edit, ops: Operation[], first?: boolean) {
  const ctx = await loadContext(project), e = new Editor(ctx, base, undefined, { punch_cuts: false }, first ? undefined : base);
  if (first) { e.insertClips(0, ops[0]!.clips!); await e.queue([], ops[0]!.music, ops[0]!.sfx); } else for (const op of ops) await e.apply(op);
  return { t: e.finish(), notes: e.notes.join("\n"), ctx };
}
const nearest = (t: number, beats: number[]) => Math.min(...beats.map((b) => Math.abs(b - t)));

for (const [source, output] of [[60, 30], [30, 60], [60, 60], [30, 30]] as const) test(`hits show on the frame of their beat, at any speed: ${source} fps footage in a ${output} fps edit`, async () => {
  // Uneven moments, as in real play: single, two in one clip, slow motion around one, and one at double speed.
  const frames = [2.4, 6.2, 7.1, 13.3, 21.7, 26.35].map((s) => Math.round(s * source)), at = frames.map((f) => f / source), id = await start(`Flash ${source} ${output}`, source, frames);
  const made = (await edit(id, blank(output), [{ op: "insert", music: [{ media: "m2", from: 0.7, duck: false }] as never, clips: [
    { media: "m1", from: 1.6, to: 3.1, hits: [{ at: at[0]! }] }, { media: "m1", from: 5.3, to: 7.9, hits: [{ at: at[1]! }, { at: at[2]! }] },
    { media: "m1", from: 12.1, to: 14.4, hits: [{ at: at[3]!, strong: true, ramp: true }] }, { media: "m1", from: 20.2, to: 23, speed: 2, hits: [{ at: at[4]! }] },
    { media: "m1", from: 25.7, to: 27.2, zoom: "snap", hits: [{ at: at[5]! }] },
  ] }], true)).t;
  const { t, notes } = await edit(id, made, [{ op: "beat" }]);
  assert.match(notes, /Hits on the music/); assert.doesNotMatch(notes, /No beat in reach/);
  const planned = [...notes.matchAll(/([\d.]+) (?:drop|bar|beat|accent) \(/g)].map((m) => Number(m[1]));
  assert.equal(planned.length, 6, notes);
  const file = join(dir, `${id}.mp4`);
  await renderTimeline(id, t, file, { quality: "final" });
  const { flashes } = await detect(file), beats = (await findBeats(id, (await store.getProject(id)).media[1]!)).beats.map((b) => b - 0.7);
  assert.equal(flashes.length, 6, `${flashes} for ${planned}`);
  flashes.forEach((f, i) => { assert.ok(Math.abs(f - planned[i]!) < 0.0055, `flash ${f}, planned ${planned[i]}`); assert.ok(nearest(f, beats) <= 0.6 / output + 1e-3, `flash ${f} is ${nearest(f, beats)} from a beat`); });
  for (const s of clipSpans(t).slice(0, -1)) assert.ok(nearest(s.end, [...beats, ...planned]) <= 0.6 / output + 0.006, `cut at ${s.end}`);
  // The snap zoom starts on its hit, the slow part follows the strong one, and all speeds stay in range.
  const snap = clipSpans(t).find((s) => s.clip.zoom?.ease === "snap")!; assert.ok(Math.abs(snap.start - planned[5]!) < 0.0055);
  const slow = t.main.find((c) => c.speed === 0.5)!; assert.ok(Math.abs(slow.in - at[3]!) < 0.001);
  // A second run finds everything in place.
  await assert.rejects(edit(id, t, [{ op: "beat" }]), /Cuts set to m2/);
});

test("a strong hit takes the drop, a cut in the middle keeps both parts, and graphics stay with their clip", async () => {
  const id = await start("Drop", 30, [150, 300, 450]);
  const made = (await edit(id, blank(30), [{ op: "insert", music: [{ media: "m2" }] as never, sfx: [{ sound: "impact", at: "c3" }], clips: [
    { media: "m1", from: 3, to: 6.4, hits: [{ at: 5 }] }, { media: "m1", from: 9, to: 11.6, hits: [{ at: 10 }] }, { media: "m1", from: 13.8, to: 17, hits: [{ at: 15, strong: true }] }] }], true)).t;
  const { t, notes, ctx } = await edit(id, made, [{ op: "beat" }]);
  assert.match(notes, /drop \(15s in c3\)/, notes);
  assert.deepEqual(t.audio.sfx[0]!.at, { clip: "c3", offset: 0 });
  assert.match(describe(ctx, t), /hits at 15 strong/);
  const cut = (await edit(id, t, [{ op: "cut", from: 1, to: 1.4 }, { op: "beat" }])).t;
  assert.equal(new Set(cut.main.map((c) => c.id)).size, cut.main.length);
  const change = (await edit(id, t, [{ op: "change", ids: ["c2"], set: { zoom: "in" } }])).t;
  assert.deepEqual(change.main[1]!.hits, t.main[1]!.hits);
  await assert.rejects(edit(id, t, [{ op: "change", ids: ["c2"], set: { hits: [{ at: 30 }] } }]), /not in this clip/);
});

test("marks can be corrected, cleared, and one piece changed, without upsetting the rest", async () => {
  const id = await start("Again", 30, [150]), made = (await edit(id, blank(30), [{ op: "insert", music: [{ media: "m2" }] as never, clips: [{ media: "m1", from: 3, to: 7.3, hits: [{ at: 5.1, strong: true, ramp: true }] }, { media: "m1", from: 10, to: 12.3 }] }], true)).t;
  const speeds = (t: Edit) => t.main.filter((c) => c.id.startsWith("c1")).map((c) => c.speed), one = (await edit(id, made, [{ op: "beat" }])).t;
  assert.deepEqual(speeds(one), [2, 0.5]);
  const two = (await edit(id, one, [{ op: "change", ids: ["c1"], set: { hits: [{ at: 5.2, strong: true, ramp: true }] } }, { op: "beat" }])).t;
  assert.deepEqual(speeds(two), [2, 0.5]);
  const cleared = (await edit(id, two, [{ op: "change", ids: ["c1"], set: { hits: [] } }])).t;
  assert.ok(speeds(cleared).every((x) => x === 1) && cleared.main.every((c) => c.pace === undefined));
  // A piece somebody changed by itself keeps its look and its speed.
  const [, piece] = one.main, own = (await edit(id, one, [{ op: "change", ids: [piece!.id], set: { volume: 0.2, speed: 0.25 } }])).t, after = (await edit(id, own, [{ op: "change", ids: ["c2"], set: { zoom: "in" } }, { op: "beat" }])).t.main.find((c) => c.id === piece!.id)!;
  assert.deepEqual([after.volume, after.speed], [0.2, 0.25]);
  // Edits from before the speed had a place of its own.
  const older = structuredClone(one); for (const c of older.main) if (c.pace) { delete c.pace; c.hits = c.hits!.map((h) => ({ ...h, speed: 1 })); }
  assert.deepEqual(speeds((await edit(id, older, [{ op: "change", ids: ["c1"], set: { hits: [{ at: 5.2, strong: true, ramp: true }] } }, { op: "beat" }])).t), [2, 0.5]);
});

test("a picture that covers a clip still covers it after beat, and a long clip full of hits is planned at once", async () => {
  const id = await start("Cover", 30, [150]), made = (await edit(id, blank(30), [{ op: "insert", music: [{ media: "m2" }] as never, clips: [{ media: "m1", from: 3, to: 7.3 }, { media: "m1", from: 10, to: 12.4 }, { media: "m1", from: 20, to: 22.1 }] }], true)).t;
  const span = (t: Edit, c: string) => clipSpans(t).find((s) => s.clip.id === c)!, over = (c: string, n: number) => ({ id: `o${n}`, type: "media" as const, mediaId: "m1", in: 25, at: { clip: c, offset: 0 }, duration: span(made, c).end - span(made, c).start });
  const base = Timeline.parse({ ...made, overlays: [over("c1", 1), over("c2", 2)] }), { t } = await edit(id, base, [{ op: "beat" }]);
  assert.notEqual(span(t, "c1").end, span(base, "c1").end);
  t.overlays.forEach((o, i) => { const s = span(t, `c${i + 1}`); assert.ok(Math.abs(s.start + o.duration - s.end) < 0.002, `${o.id} lasts ${o.duration}, its clip ${s.end - s.start}`); });
  const full = (await edit(id, blank(30), [{ op: "insert", music: [{ media: "m2" }] as never, clips: [{ media: "m1", from: 1, to: 23, hits: Array.from({ length: 30 }, (_, i) => ({ at: 1.5 + i * 0.7 })) }] }], true)).t, cpu = process.cpuUsage();
  await edit(id, full, [{ op: "beat" }]); const used = process.cpuUsage(cpu); assert.ok((used.user + used.system) / 1e6 < 3, `${used.user / 1e6}s`);
});

test("the user's marks are kept by footage, shown in every version, and used by beat", async () => {
  const id = await start("Marks", 30, [150]), made = (await edit(id, blank(30), [{ op: "insert", music: [{ media: "m2" }] as never, clips: [{ media: "m1", from: 4.2, to: 6.5 }] }], true)).t;
  const { outputId } = await store.createOutput(id, "One", made, "");
  const [mark] = await hitMarks(id, outputId, 1, { add: 0.81, strong: true });
  assert.ok(Math.abs(mark!.at - 5) < 1e-3 && mark!.strong && mark!.clip === "c1" && Math.abs(mark!.t - 0.8) < 1e-3, JSON.stringify(mark));
  assert.equal((await hitMarks(id, outputId, 1, { add: 0.84 })).length, 1); await hitMarks(id, outputId, 1, { add: 0.8 });
  // Moving a mark leaves its neighbour alone, and a deleted name never comes back.
  const near = (await hitMarks(id, outputId, 1, { add: 0.8 + 2 / 30 })).find((m) => m.id !== mark!.id)!, moved = await hitMarks(id, outputId, 1, { move: near.id, to: 0.8 + 1 / 30 });
  assert.equal(moved.length, 2); assert.equal(moved.find((m) => m.id === mark!.id)!.at, mark!.at);
  await hitMarks(id, outputId, 1, { remove: near.id }); await assert.rejects(hitMarks(id, outputId, 1, { move: near.id, to: 1 }), /no longer exists/);
  const fresh = (await hitMarks(id, outputId, 1, { add: 1.5 })).find((m) => m.id !== mark!.id)!; assert.notEqual(fresh.id, near.id); await hitMarks(id, outputId, 1, { remove: fresh.id });
  const { t, notes } = await edit(id, made, [{ op: "beat" }]);
  assert.match(notes, /Hits on the music/); assert.equal(t.main[0]!.hits![0]!.user, true);
  const [again] = await hitMarks(id, outputId, 1, { remove: mark!.id }); assert.equal(again, undefined); assert.deepEqual(await userHits(id), []);
  await assert.rejects(hitMarks(id, outputId, 1, { add: 99 }), /Nothing plays/);
});

test("close frames carry their own times", async () => {
  const m = { ...await probe(await game(30, [150])), id: "m1" } as Parameters<typeof closeFrames>[0], r = await closeFrames(m, 4.8, 5.3, 16);
  assert.ok(r.times.some((x) => Math.abs(x - 5) < 0.0015), String(r.times)); assert.ok(r.times.slice(1).every((x, i) => Math.abs(x - r.times[i]! - 1 / 30) < 0.0025), String(r.times)); assert.equal(r.sound, undefined);
});
