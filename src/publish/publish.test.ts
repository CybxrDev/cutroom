import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FFMPEG, FFPROBE, ffmpeg, run } from "../core/ffmpeg.ts";
import { Timeline } from "../core/schema.ts";
import type { Transcript } from "../core/schema.ts";
import { createOutput, getTranscript } from "../core/store.ts";
import { clipSpans, outputDuration } from "../core/time.ts";
import { flashBeep, project as makeProject, transcript as saveWords } from "../render/fixtures.ts";
import { renderStill, renderTimeline } from "../render/index.ts";
import { chapterText, chapters } from "./chapters.ts";
import { frameLength, seconds, write } from "./fcpxml.ts";
import { Folder, safeName } from "./files.ts";
import { handoff, timecodeFrames } from "./handoff.ts";
import { publish } from "./index.ts";
import { all, difference, frame, parse, sec, timeline, videoFrame } from "./play.ts";
import { subtitleCues, toSrt, toVtt } from "./subtitles.ts";
import { MAX_BYTES, editFrame } from "./thumbnails.ts";

const scratch = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "cutroom-publish-"));
const footage = join(scratch, "Ünïcode vidéo 日本 #1 & 100%"), noFaces = async (_: string, mediaId: string) => ({ mediaId, step: 0.2, samples: [], cuts: [] });
before(async () => { process.env.CUTROOM_HOME = join(scratch, "home"); await mkdir(footage, { recursive: true }); });
after(() => rmSync(scratch, { recursive: true, force: true }));

const edit = (o: object) => Timeline.parse({ schema: 1, format: { width: 1920, height: 1080, fps: 30 }, captions: { enabled: false }, ...o });
/** Evenly spoken words from one line of text. */
const said = (text: string, o: { step?: number; language?: string; from?: number } = {}): Map<string, Transcript> => {
  const step = o.step ?? 0.35, words = text.split(/\s+/).map((w, i) => ({ id: `w${i}`, text: w, start: (o.from ?? 0) + i * step, end: (o.from ?? 0) + i * step + step * 0.9 }));
  return new Map([["m1", { mediaId: "m1", language: o.language ?? "en", model: "test", words, phrases: [] }]]);
};
const long = (end: number, o: object = {}) => edit({ main: [{ id: "c1", mediaId: "m1", in: 0, out: end }], ...o });

test("subtitles are readable: short lines, whole phrases, no overlap, nothing lost", () => {
  const text = "Welcome back to the channel. Today I want to show you how we moved an entire house across the river, and why it took us almost three years to do it. Honestly, nobody believed that it would work! But then the ice came early in November.";
  const words = said(text), cues = subtitleCues(long(18), words);
  assert.equal(cues.flatMap((c) => c.lines).join(" "), text);
  for (const [i, c] of cues.entries()) {
    assert.ok(c.lines.length <= 2 && c.lines.every((l) => l.length <= 42), c.lines.join(" | "));
    assert.ok(c.end - c.start >= 0.8 && c.end - c.start <= 7.5, `${c.end - c.start}`);
    if (i) assert.ok(c.start >= cues[i - 1]!.end, "overlap");
    for (const l of c.lines.slice(0, -1)) assert.doesNotMatch(l, /\b(the|a|an|to|of|I|my)$/i);
    assert.doesNotMatch(c.lines.at(-1)!, /\b(the|a|an|to|of|I|my)$/i);
  }
  assert.ok(subtitleCues(edit({ format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c1", mediaId: "m1", in: 0, out: 18 }] }), words).every((c) => c.lines.every((l) => l.length <= 32)));
});

test("subtitles use the finished edit's times, corrections and no fillers", () => {
  const words = said("Um we met Jon in Mundt that year"); words.get("m1")!.words[0]!.filler = true;
  const t = edit({ captions: { enabled: false, corrections: { "m1:w3": "John", "m1:w5": "" } }, main: [{ id: "b", mediaId: "m1", in: 1.7, out: 2.8, speed: 0.5 }, { id: "a", mediaId: "m1", in: 0, out: 1.74 }] });
  const cues = subtitleCues(t, words);
  assert.equal(cues.map((c) => c.lines.join(" ")).join(" / ").replace(" / ", " "), "that year we met John in");
  assert.equal(cues[0]!.start, 0.8);
  assert.ok(cues.at(-1)!.end <= outputDuration(t));
});

test("languages without spaces, very fast speech and touching words still give valid cues", () => {
  const ja = subtitleCues(long(20), said("今日は とても いい 天気 なので 川 まで 散歩 に 行き ました。 それから 友達 と 昼ごはん を 食べて 家 に 帰り ました。", { language: "ja" }));
  assert.ok(ja.every((c) => c.lines.every((l) => l.length <= 16 && !l.includes(" "))));
  const fast = subtitleCues(long(20), said(Array.from({ length: 80 }, (_, i) => `word${i}`).join(" "), { step: 0.12 }));
  assert.equal(fast.flatMap((c) => c.lines).join(" ").split(" ").length, 80);
  fast.forEach((c, i) => assert.ok(c.end > c.start && (!i || c.start >= fast[i - 1]!.end)));
  assert.deepEqual(subtitleCues(long(5), new Map()), []);
});

test("srt and vtt are written the way upload pages read them", () => {
  const cues = [{ start: 0, end: 1.5, lines: ["a < b & c"] }, { start: 3661.0005, end: 3662, lines: ["x --> y", "z"] }];
  assert.equal(toSrt(cues), "1\n00:00:00,000 --> 00:00:01,500\na < b & c\n\n2\n01:01:01,001 --> 01:01:02,000\nx → y\nz\n");
  assert.equal(toVtt(cues), "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\na &lt; b &amp; c\n\n01:01:01.001 --> 01:01:02.000\nx → y\nz\n");
});

test("chapters follow YouTube's rules", () => {
  const card = (id: string, at: number, title: string) => ({ id, type: "scene", scene: "chapter-card", at: { t: at }, duration: 2, props: { title } }), t = (...o: object[]) => long(100, { overlays: o });
  const good = chapters(t(card("a", 7.4, "One"), card("b", 40.9, "Two"), card("c", 70, "Three")), new Map());
  assert.equal(chapterText(good.chapters), "00:00 One\n00:40 Two\n01:10 Three");
  assert.equal(chapterText(chapters(t(card("a", 12, "One"), card("b", 40, "Two")), new Map()).chapters), "00:00 Intro\n00:12 One\n00:40 Two");
  // A chapter under ten seconds, in the middle or at the end, is dropped and reported.
  const short = chapters(t(card("a", 0, "One"), card("b", 30, "Two"), card("x", 35, "Quick"), card("c", 60, "Three"), card("z", 95, "Bye")), new Map());
  assert.equal(chapterText(short.chapters), "00:00 One\n00:30 Two\n01:00 Three"); assert.equal(short.notes.length, 2);
  assert.match(chapters(t(card("a", 0, "One"), card("b", 30, "Two")), new Map()).notes.join(), /at least 3/);
  assert.match(chapters(long(100), new Map(), [{ at: 200, title: "Late" }]).notes.join(), /outside the video/);
  assert.equal(chapterText(chapters(edit({ main: [{ id: "c1", mediaId: "m1", in: 0, out: 4000 }] }), new Map(), [{ at: 0, title: "A" }, { at: 50, title: "B" }, { at: 3700, title: "C" }]).chapters), "00:00 A\n00:50 B\n1:01:40 C");
});

test("files stay in the project, have safe names and never replace what the user made", async () => {
  assert.equal(safeName("../../etc: \"a/b\"?\n"), "etc a b"); assert.equal(safeName("Моё видео 日本!"), "Моё видео 日本!"); assert.equal(safeName("..."), "video"); assert.equal(safeName("CON"), "video");
  assert.ok(Buffer.byteLength(safeName("日".repeat(200))) <= 120);
  const id = await makeProject("Folder test", {}), f = await Folder.open(id, "out", 1), one = await f.text("a.txt", "first");
  assert.equal(await f.text("a.txt", "second"), one);
  await writeFile(one, "the user's words");
  const again = await Folder.open(id, "out", 1), two = await again.text("a.txt", "third");
  assert.ok(two.endsWith("a 2.txt")); assert.equal(await readFile(one, "utf8"), "the user's words");
  assert.equal(await again.text("a.txt", "fourth"), two);
  await assert.rejects(again.text("../b.txt", "x"), /outside|Internal/);
  // The record of what was written is exchanged for a link while the server runs: its target is neither read nor written.
  const victim = join(scratch, "victim.txt"), record = join(f.dir, ".cutroom.json"); await writeFile(victim, JSON.stringify({ "a 2.txt": "x" }));
  await rm(record); symlinkSync(victim, record); await again.text("c.txt", "one"); assert.match(await readFile(victim, "utf8"), /^\{"a 2\.txt":"x"\}$/);
  await rm(record); symlinkSync(victim, record); await (await Folder.open(id, "out", 1)).text("d.txt", "one"); assert.match(await readFile(victim, "utf8"), /^\{"a 2\.txt":"x"\}$/); assert.ok(lstatSync(record).isFile());
  await rename(f.dir, `${f.dir}-old`); const other = join(scratch, "elsewhere"); await mkdir(other); symlinkSync(other, f.dir);
  await assert.rejects(Folder.open(id, "out", 1), /not an ordinary folder/);
  for (const write of [() => again.text("e.txt", "x"), () => again.folder("editor"), () => again.tidy([])]) await assert.rejects(write(), /not an ordinary folder/);
  assert.deepEqual(await readdir(other), []);
});

test("frame lengths and timecodes are exact", () => {
  assert.deepEqual([23.976, 24, 25, 29.97, 30, 59.94, 60].map((r) => write(frameLength(r))), ["1001/24000s", "1/24s", "1/25s", "1001/30000s", "1/30s", "1001/60000s", "1/60s"]);
  assert.deepEqual([timecodeFrames("01:00:00:00", 30), timecodeFrames("01:00:00;00", 30000 / 1001), timecodeFrames("00:01:00;02", 30000 / 1001), timecodeFrames("00:10:00;00", 60000 / 1001)], [108000, 107892, 1800, 35964]);
});

const DTD = process.env.CUTROOM_FCPXML_DTD;
/** Checks what an importer checks: Apple's DTD when it is at hand, whole frames, files that exist, and lanes without collisions. */
async function check(file: string, fps: number) {
  if (DTD) await run("/usr/bin/xmllint", ["--noout", "--dtdvalid", DTD, file]);
  await run("/usr/bin/xmllint", ["--noout", file]);
  const root = parse(await readFile(file, "utf8")), F = seconds(frameLength(fps)), shown = timeline(root), end = sec(all(root, "sequence")[0]!.attrs.duration), whole = (s: number, what: string) => assert.ok(Math.abs(s / F - Math.round(s / F)) < 1e-4, `${what} ${s} is not on a frame`);
  let at = 0;
  for (const p of shown.filter((p) => p.lane === 0)) { assert.ok(Math.abs(p.start - at) < 1e-6, "gap in the spine"); at = p.end; }
  assert.ok(Math.abs(at - end) < 1e-6);
  for (const p of shown) {
    whole(p.start, "start"); whole(p.end, "end"); whole(sec(p.element.attrs.start), "clip start"); assert.ok(p.end <= end + 1e-6);
    if (p.asset && p.asset.attrs.duration !== "0s") { const length = sec(p.asset.attrs.duration); assert.ok(p.source(p.start) >= -1e-6 && p.source(p.end) <= length + F * 1.01, `${p.element.attrs.name} asks for ${p.source(p.end)} of ${length}`); }
    for (const q of shown) if (q !== p && q.lane === p.lane && p.lane) assert.ok(q.start >= p.end - 1e-6 || p.start >= q.end - 1e-6, `two clips on lane ${p.lane}`);
  }
  for (const m of [...all(root, "marker"), ...all(root, "chapter-marker")]) { const p = m.parent!, s = sec(m.attrs.start), a = sec(p.attrs.start); assert.ok(s >= a && s < a + sec(p.attrs.duration)); }
  for (const r of all(root, "media-rep")) assert.ok(existsSync(new URL(r.attrs.src!)), r.attrs.src);
  return { root, shown };
}

test("an edit plays the same from the FCPXML as from the renderer", async () => {
  for (const [fps, size] of [[24000 / 1001, [640, 360]], [30000 / 1001, [360, 640]], [60, [640, 360]]] as const) {
    const talk = join(footage, `talk ${size.join("x")} ${Math.round(fps)}.mov`), pic = join(footage, "bild.png"), voice = join(footage, "stimme.wav"), game = join(footage, "game.mkv");
    await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=8", "-f", "lavfi", "-i", "sine=440:d=8", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", "-timecode", "01:00:00:00", talk]);
    if (!existsSync(pic)) { await ffmpeg(["-f", "lavfi", "-i", "smptehdbars=s=800x600", "-frames:v", "1", pic]); await ffmpeg(["-f", "lavfi", "-i", "sine=300:d=4", voice]); await flashBeep(game, { seconds: 5, size: "640x480" }); }
    const id = await makeProject(`Handoff ${Math.round(fps)}`, { m1: { path: talk, duration: 8, width: 1280, height: 720, fps: 30 }, p: { path: pic, kind: "image", hasAudio: false, width: 800, height: 600 }, v: { path: voice, kind: "audio", duration: 4 }, g: { path: game, duration: 5, width: 640, height: 480, fps: 30, role: "gameplay" } });
    await saveWords(id, "m1", [["hello", 0.4, 0.8], ["there", 0.9, 1.3], ["friend", 2.2, 2.6]]);
    const t = Timeline.parse({ schema: 1, format: { width: size[0], height: size[1], fps }, captions: { enabled: true }, main: [
      { id: "c1", mediaId: "m1", in: 0.25, out: 1.9, zoom: { from: 1, to: 1.5, ease: "linear" } },
      { id: "c2", mediaId: "m1", in: 2, out: 5, speed: 2, volume: 0.5, layout: { type: "fill", focus: { x: 0.2, y: 0.5 } } },
      { id: "c3", mediaId: "m1", in: 5, out: 5.8, speed: 0.75, transitionIn: { type: "fade", duration: 0.4 } },
      { id: "c4", mediaId: "v", in: 0, out: 1.2, secondary: { mediaId: "g", in: 1.1, volume: 0 } },
      { id: "c5", mediaId: "m1", in: 6, out: 7, layout: { type: "split", ratio: 0.6 }, secondary: { mediaId: "g", in: 2, volume: 0 }, transitionIn: { type: "wipe", duration: 0.2 } },
    ], overlays: [
      { id: "o1", type: "media", mediaId: "p", at: { t: 0.5 }, duration: 1, rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 }, enter: "fade", exit: "fade" },
      { id: "o2", type: "media", mediaId: "p", at: { clip: "c2", offset: 0.2 }, duration: 0.8, motion: "push-in" },
      { id: "o3", type: "scene", scene: "lower-third", at: { t: 0.9 }, duration: 2, layer: 1 },
    ], audio: { music: [{ id: "mu", mediaId: "v", at: { t: 0 }, volume: 0.2 }], sfx: [{ id: "s", sound: "pop", at: { t: 1 } }] } });
    const dir = join(scratch, `Übergabe ${Math.round(fps)}`), words = new Map([["m1", (await getTranscript(id, "m1"))!]]);
    await mkdir(dir);
    const h = await handoff(id, t, { transcripts: words, title: "Тест & <test>", name: "Тест", dir, faces: noFaces, chapters: [{ at: 0, title: "A \"quote\"" }, { at: 3, title: "B" }], notes: [{ id: "n", start: 1, text: "fix this", status: "open", createdAt: "" }] });
    assert.deepEqual(h.warnings, []);
    const { root, shown } = await check(h.file, fps);
    assert.equal(all(root, "chapter-marker").length, 2); assert.equal(all(root, "marker").length, 2);
    // The mkv got a copy that Final Cut can read; music shorter than the edit is repeated; the sound of the narration is on its own.
    assert.ok(all(root, "media-rep").every((r) => !/mkv$/.test(r.attrs.src!))); assert.ok(shown.filter((p) => p.element.attrs.audioRole === "music").length >= 2); assert.ok(shown.some((p) => p.lane < 0 && p.element.attrs.name === "v" && p.element.attrs.audioRole === "dialogue"));
    const video = join(dir, "render.mp4"), spans = clipSpans(t); await renderTimeline(id, t, video, { quality: "final", faces: noFaces });
    // Whole-frame starts allow a frame of difference in the footage, so the nearest of three frames counts.
    for (const at of [0.35, 0.95, 1.4, spans[1]!.start + 0.1, spans[1]!.start + 0.6, spans[1]!.start + 1.2, spans[2]!.start + 0.2, spans[2]!.start + 0.8, spans[3]!.start + 0.55, spans[4]!.start + 0.7]) {
      const n = Math.round(at * fps), F = seconds(frameLength(fps)), mine = await frame(root, (n + 0.01) * F, 320), off = Math.min(...await Promise.all([-1, 0, 1].map(async (k) => difference(mine.data, await videoFrame(video, (n + k) * F, mine.w, mine.h)))));
      assert.ok(off < 12, `at ${at.toFixed(2)}s of ${fps.toFixed(2)} fps the pictures differ by ${off.toFixed(1)}`);
    }
    const graphic = shown.find((p) => /lower-third/.test(p.element.attrs.name!))!, { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_name,pix_fmt,nb_frames,r_frame_rate", "-of", "csv=p=0", decodeURIComponent(new URL(all(graphic.asset!, "media-rep")[0]!.attrs.src!).pathname)]);
    assert.match(String(stdout), new RegExp(`^prores,yuva444p1[02]le,${write(frameLength(fps)).replace(/^(\d+)\/(\d+)s$/, "$2/$1")},${Math.round((graphic.end - graphic.start) * fps)}`));
    assert.ok(!(await readdir(join(dir, "media"))).some((f) => f.startsWith(".")), "working files were left");
  }
});

/** Loudness, in dB, of one tone in a stretch of one audio track. */
async function tone(file: string, track: number, from: number, to: number, hz: number): Promise<number> {
  const RATE = 16000, { stdout } = await run(FFMPEG, ["-v", "error", "-ss", from.toFixed(4), "-t", (to - from).toFixed(4), "-i", file, "-map", `0:a:${track}`, "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"]), d = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + (stdout.length & ~3)));
  let a = 0, b = 0; for (const [i, x] of d.entries()) { const v = x * (1 - Math.cos(2 * Math.PI * i / d.length)); a += v * Math.cos(2 * Math.PI * hz * i / RATE); b += v * Math.sin(2 * Math.PI * hz * i / RATE); }
  return 20 * Math.log10(2 * Math.hypot(a, b) / d.length + 1e-9);
}
test("a covered word cannot be heard in any sound that the FCPXML points to", async () => {
  // The voice is a tone of 440 Hz and the game a tone of 300 Hz, each on its own track. The word is said from 3.0 to 3.4s, and "again" from 6.0 to 6.3s.
  const talk = join(footage, "swears.mkv"), voice = join(footage, "voice.m4a"), size = [640, 360] as const;
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=10", "-f", "lavfi", "-i", "sine=440:d=10", "-f", "lavfi", "-i", "sine=300:d=10", "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", talk]);
  await ffmpeg(["-f", "lavfi", "-i", "sine=440:d=6", "-c:a", "aac", voice]);
  const id = await makeProject("Swearing", { m1: { path: talk, duration: 10, width: 640, height: 360, fps: 30 }, v: { path: voice, kind: "audio", duration: 6 } });
  await saveWords(id, "m1", [["you", 2.5, 2.8], ["damn", 3, 3.4], ["bug", 3.6, 3.9], ["again", 6, 6.3], ["fine", 8.2, 8.5]]); await saveWords(id, "v", [["oh", 0.5, 0.8], ["hell", 1, 1.4]]);
  const t = Timeline.parse({ schema: 1, format: { width: size[0], height: size[1], fps: 30 }, captions: { enabled: false, corrections: { "m1:w1": "d***", "m1:w3": "a****", "v:w1": "h***" } }, main: [
    { id: "c1", mediaId: "m1", in: 2.23, out: 4, zoom: { from: 1, to: 1.3, ease: "linear" } }, { id: "c2", mediaId: "m1", in: 2.4, out: 4.4, speed: 2 }, { id: "c3", mediaId: "m1", in: 5, out: 5.95 },
    // The clip before fades out over the start of this one, and its next word is the one to cover.
    { id: "c4", mediaId: "m1", in: 2.9, out: 3.9, layout: { type: "split", ratio: 0.5 }, transitionIn: { type: "fade", duration: 0.5 } }, { id: "c5", mediaId: "v", in: 0.2, out: 2 }, { id: "c6", mediaId: "m1", in: 8, out: 9 },
  ], overlays: [{ id: "o", type: "media", mediaId: "m1", in: 2.8, at: { clip: "c6", offset: 0.1 }, duration: 0.8, volume: 1, rect: { x: 0, y: 0, w: 0.4, h: 0.4 } }],
  audio: { masks: [{ mediaId: "m1", word: "w1" }, { mediaId: "m1", word: "w3", sound: "mute" }, { mediaId: "v", word: "w1" }] } });
  const dir = join(scratch, "covered"); await mkdir(dir);
  const words = new Map([["m1", (await getTranscript(id, "m1"))!], ["v", (await getTranscript(id, "v"))!]]), h = await handoff(id, t, { transcripts: words, title: "Covered", name: "covered", dir, faces: noFaces });
  assert.deepEqual(h.warnings, []); assert.ok(h.lost.some((l) => /covered for good/.test(l)));
  const { root, shown } = await check(h.file, 30), spans = clipSpans(t), fileOf = (p: (typeof shown)[number]) => decodeURIComponent(new URL(all(p.asset!, "media-rep")[0]!.attrs.src!).pathname);
  let heard = 0;
  // The clip that fades out holds the muted word. Everything that plays while a covered word is said, also with its sound switched off, since another editor may switch it on.
  const probe = async (at: number, lane = 0) => { for (const p of shown.filter((p) => (!lane || p.lane === lane) && p.asset?.attrs.hasAudio && at >= p.start && at < p.end)) {
    const file = fileOf(p), s = p.source(at); assert.notEqual(file, talk); assert.notEqual(file, voice); assert.doesNotMatch(file, /m1-Swears/i);
    for (let track = 0; track < +p.asset!.attrs.audioSources!; track++) { for (const hz of [440, 300]) { const db = await tone(file, track, s - 0.08, s + 0.08, hz); assert.ok(db < -70, `${hz} Hz at ${db.toFixed(0)} dB, ${at.toFixed(2)}s, ${p.element.attrs.name}`); } const b = await tone(file, track, s - 0.08, s + 0.08, 1000); assert.ok(/fade/.test(p.element.attrs.name!) ? b < -70 : b > -40, `bleep at ${b.toFixed(0)} dB, track ${track} at ${s.toFixed(2)}s of ${file}`); }
    heard++;
  } };
  await probe(spans[0]!.start + 3.2 - 2.23); await probe(spans[1]!.start + (3.2 - 2.4) / 2); await probe(spans[3]!.start + 0.3); await probe(spans[4]!.start + 1); await probe(spans[5]!.start + 0.1 + 0.4, 1);
  assert.equal(heard, 7);
  const fading = shown.find((p) => /fade/.test(p.element.attrs.name!))!; assert.ok((await tone(fileOf(fading), 0, fading.source(fading.start + 0.2), fading.source(fading.start + 0.3), 440)) < -70);
  // The words around it are untouched, and so is the picture.
  const first = shown.find((p) => p.lane === 0)!; for (const s of [2.65, 3.75]) assert.ok(await tone(fileOf(first), 0, first.source(s - 2.23) - 0.05, first.source(s - 2.23) + 0.05, 440) > -22);
  const video = join(dir, "render.mp4"); await renderTimeline(id, t, video, { quality: "final", faces: noFaces });
  for (const at of [0.5, 1.2, spans[1]!.start + 0.5, spans[3]!.start + 0.7]) { const mine = await frame(root, at + 0.001, 320), off = Math.min(...await Promise.all([-1, 0, 1].map(async (k) => difference(mine.data, await videoFrame(video, at + 0.001 + k / 30, mine.w, mine.h))))); assert.ok(off < 12, `at ${at.toFixed(2)}s the pictures differ by ${off.toFixed(1)}`); }
  // Clips without such a word still use the footage itself, or its copy for editors.
  assert.ok(shown.some((p) => p.lane === 0 && p.start === spans[5]!.start && !/covered/.test(p.element.attrs.name!)));
});

test("publish makes one folder with everything, twice without harm", async () => {
  const file = join(footage, "clip.mp4"); await flashBeep(file, { seconds: 6, size: "1280x720" });
  const id = await makeProject("Kit", { m1: { path: file, duration: 6, width: 1280, height: 720, fps: 30 }, st: { path: join(footage, "bild.png"), kind: "image", hasAudio: false, attribution: { source: "wikimedia", author: "Ann", license: "CC BY 4.0", creditRequired: true } } });
  if (!existsSync(join(footage, "bild.png"))) await ffmpeg(["-f", "lavfi", "-i", "smptehdbars=s=800x600", "-frames:v", "1", join(footage, "bild.png")]);
  await saveWords(id, "m1", [["Hello", 0.2, 0.6], ["world.", 0.7, 1.2]]);
  const t = long(5, { overlays: [{ id: "o", type: "media", mediaId: "st", at: { t: 2 }, duration: 1 }] }), { outputId, version } = await createOutput(id, "My: first/video", t, "");
  const one = await publish(id, outputId, version, { faces: noFaces, video: file });
  assert.deepEqual((await readdir(one.dir)).filter((f) => !f.startsWith(".")).sort(), ["My first video.en.srt", "My first video.en.vtt", "My first video.mp4", "description.txt"]);
  assert.match(await readFile(join(one.dir, "description.txt"), "utf8"), /^Credits:\n.*by Ann/);
  assert.ok(one.look.candidates && one.candidates.length >= 2 && one.candidates.some((c) => c.mediaId === "st")); assert.equal(one.facts.spoken, "Hello world.");
  const two = await publish(id, outputId, version, { faces: noFaces, video: file, description: "About <this>.", thumbnails: [{ frame: one.candidates[0]!.ref, text: "Hello world", accent: "world" }] });
  assert.equal(two.dir, one.dir); assert.equal(two.made.length, 4); assert.equal((await readdir(one.dir)).filter((f) => f.endsWith(".srt")).length, 1);
  assert.match(await readFile(join(one.dir, "description.txt"), "utf8"), /^About ‹this›\.\n\nCredits/);
  for (const m of two.made) { assert.ok(m.bytes <= MAX_BYTES); const { stdout } = await run(FFPROBE, ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", m.file]); assert.equal(String(stdout).trim(), "1920,1080"); const px = (await run(FFMPEG, ["-v", "error", "-i", m.file, "-vf", "scale=64:36,format=gray", "-f", "rawvideo", "-"])).stdout; assert.ok(Math.max(...px) - Math.min(...px) > 100, `${m.design} is flat`); }
  await writeFile(join(one.dir, "My first video.en.vtt"), "changed by the user");
  await publish(id, outputId, version, { faces: noFaces, title: "New name", thumbnails: [{ frame: "st", text: "Hi", design: "giant" }] });
  assert.deepEqual((await readdir(one.dir)).filter((f) => /srt|vtt/.test(f)).sort(), ["My first video.en.vtt", "New name.en.srt", "New name.en.vtt"]);
  await assert.rejects(publish(id, outputId, version, { faces: noFaces, thumbnails: [{ frame: "nope", text: "x" }] }), /Known media/);
  await assert.rejects(publish(id, outputId, version, { faces: noFaces, thumbnails: [{ frame: "../x", text: "x" }] }), /does not name a frame/);
});

test("a video made only of scenes offers its own frames, without captions, and takes them back at full size", async () => {
  const voice = join(footage, "erzählt.wav"); await ffmpeg(["-f", "lavfi", "-i", "sine=300:d=4", voice]);
  const id = await makeProject("Scenes only", { m1: { path: voice, kind: "audio", duration: 4 } }); await saveWords(id, "m1", [["Nobody", 0.2, 0.6], ["came.", 0.7, 3.6]]);
  const scene = (id: string, at: number, props: object) => ({ id, type: "scene", scene: "character-scene", at: { t: at }, duration: 2, layer: 0, props: { shot: "medium", talk: false, ...props } });
  const t = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, captions: { enabled: true, position: "middle" }, main: [{ id: "c1", mediaId: "m1", in: 0, out: 4 }], overlays: [scene("o1", 0, { set: "studio" }), scene("o2", 2, { set: "island", character: "zoe" }), { id: "o3", type: "scene", scene: "hook-blocks", at: { t: 0 }, duration: 4, layer: 3, props: { text: "Laid over" } }] }), { outputId, version } = await createOutput(id, "Scenes", t, "");
  const one = await publish(id, outputId, version, { faces: noFaces }), at = one.candidates.map((c) => c.t);
  assert.ok(one.look.candidates && at.length >= 4 && at.some((x) => x < 2) && at.some((x) => x > 2), `${at}`); assert.ok(one.candidates.every((c) => /^edit@[\d.]+$/.test(c.ref) && c.face && c.face.h > 0.1 && !c.picture));
  // The same as an edit that never had captions or a title over the scenes.
  const clean = join(scratch, "clean.jpg"), given = join(scratch, "given.jpg"), px = async (f: string) => (await run(FFMPEG, ["-v", "error", "-i", f, "-vf", "scale=54:96,format=gray", "-f", "rawvideo", "-"])).stdout;
  await renderStill(id, { ...t, captions: { ...t.captions, enabled: false }, overlays: t.overlays.slice(0, 2) }, at[0]!, { outFile: clean, quality: "final" }); const face = await editFrame(id, t, at[0]!, given);
  const [a, b] = [await px(clean), await px(given)]; assert.ok(a.every((v, i) => Math.abs(v - b[i]!) < 4)); assert.ok(face);
  const size = await run(FFPROBE, ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", given]); assert.equal(String(size.stdout).trim(), "1080,1920");
  const two = await publish(id, outputId, version, { faces: noFaces, thumbnails: [{ frame: one.candidates[0]!.ref, text: "Nobody came", design: "giant" }] }); assert.deepEqual([two.made.length, two.made[0]!.width, two.made[0]!.height], [1, 1080, 1920]);
  await assert.rejects(publish(id, outputId, version, { faces: noFaces, thumbnails: [{ frame: "edit@9", text: "x" }] }), /only 4\.0s/);
});
