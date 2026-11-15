import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
const tmp = mkdtempSync(join(tmpdir(), "cutroom-analyze-"));
process.env.CUTROOM_HOME = join(tmp, "home");
const { analyzeMedia, contactSheet, faceTrack, getAnalysis, getProxy, importMedia, probe, rankVoices } = await import("./index.ts");
const { createProject, getProject, updateProject } = await import("../core/store.ts");
const { FFMPEG, FFPROBE, run } = await import("../core/ffmpeg.ts");
const { findHighlights } = await import("./highlights.ts");
const { follow } = await import("./faces.ts");

const make = (...args: string[]) => run(FFMPEG, ["-v", "error", "-y", ...args]);
const file = (n: string) => join(tmp, n);
let p = "";
before(async () => { p = (await createProject("t")).id; });
after(() => rmSync(tmp, { recursive: true, force: true }));
// These need the real worker and speech model; they are too large to fetch inside a test.
const speechReady = existsSync(join(homedir(), ".cache/huggingface/hub/models--mlx-community--whisper-large-v3-turbo")) && existsSync(join(import.meta.dirname, "../../worker/.venv"));
const needsSpeech = { skip: speechReady ? false : "speech worker or model not installed" };

test("import reads size, rotation, sound and kind", async () => {
  await make("-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1", "-f", "lavfi", "-i", "sine=d=1", "-shortest", "-pix_fmt", "yuv420p", file("a.mp4"));
  await make("-display_rotation", "90", "-i", file("a.mp4"), "-c", "copy", file("rot.mov"));
  await make("-i", file("a.mp4"), "-c", "copy", file("a.mkv"));
  await make("-f", "lavfi", "-i", "testsrc2=s=720x576:r=25:d=1,setsar=64/45", "-an", file("wide.mp4"));
  await make("-f", "lavfi", "-i", "color=red:s=300x200", "-frames:v", "1", file("still.png"));
  await make("-f", "lavfi", "-i", "testsrc2=s=200x100:r=10:d=1", file("anim.gif"));
  await make("-f", "lavfi", "-i", "sine=d=2", "-i", file("still.png"), "-map", "0", "-map", "1", "-disposition:v", "attached_pic", file("cover.mp3"));
  await make("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=1", "-c:v", "libvpx", "-f", "webm", "-live", "1", file("live.webm"));
  await make("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=0.5", "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-color_trc", "arib-std-b67", "-x265-params", "transfer=arib-std-b67:log-level=none", file("hlg.mov"));
  const a = await importMedia(p, file("a.mp4"), "talking"), rot = await importMedia(p, file("rot.mov"));
  assert.deepEqual([a.id, a.width, a.height, a.fps, a.hasAudio, a.kind, a.role], ["m1", 640, 360, 30, true, "video", "talking"]);
  assert.deepEqual([rot.id, rot.width, rot.height], ["m2", 360, 640]);
  assert.deepEqual((await Promise.all([importMedia(p, file("a.mp4")), importMedia(p, file("a.mp4"))])).map((m) => m.id), ["m1", "m1"]);
  assert.equal((await getProject(p)).media.length, 2);
  assert.equal((await probe(file("wide.mp4"))).width, 1024);
  assert.deepEqual(await probe(file("still.png")), { kind: "image", duration: 0, hasAudio: false, width: 300, height: 200, hdr: false });
  assert.equal((await probe(file("anim.gif"))).kind, "video");
  const cover = await probe(file("cover.mp3"));
  assert.deepEqual([cover.kind, cover.width], ["audio", undefined]);
  assert.ok(Math.abs((await probe(file("live.webm"))).duration - 1) < 0.1);
  assert.equal((await probe(file("hlg.mov"))).hdr, true);
  assert.equal((await probe(file("a.mkv"))).hasAudio, true);
});
test("bad files are refused with a useful message and not registered", async () => {
  writeFileSync(file("junk.mp4"), "not a video"); writeFileSync(file("-odd.mp4"), "");
  await assert.rejects(importMedia(p, file("junk.mp4")), /damaged/);
  await assert.rejects(importMedia(p, file("-odd.mp4")), /damaged/);
  await assert.rejects(importMedia(p, file("nope.mp4")), /File not found/);
  await assert.rejects(importMedia(p, tmp), /not a file/);
  assert.equal((await getProject(p)).media.length, 2);
});
test("silent rotated video: upright proxy, shots at the right time, no transcript, cached", needsSpeech, async () => {
  await make("-f", "lavfi", "-i", "color=navy:s=640x360:r=30:d=2", "-f", "lavfi", "-i", "color=orange:s=640x360:r=30:d=2", "-filter_complex", "concat=2", "-pix_fmt", "yuv420p", file("cut.mp4"));
  await make("-display_rotation", "90", "-i", file("cut.mp4"), "-c", "copy", file("cut.mov"));
  const m = await importMedia(p, file("cut.mov"));
  const r = await analyzeMedia(p, m.id);
  assert.equal(r.transcript, undefined);
  assert.match(r.analysis.warnings.join(), /no sound/);
  assert.equal(r.analysis.shots.length, 1);
  assert.ok(Math.abs(r.analysis.shots[0]! - 2) < 0.05);
  const proxy = (await getProxy(p, m.id))!;
  const size = (await run(FFPROBE, ["-v", "error", "-show_entries", "stream=width,height:stream_side_data=rotation", "-of", "csv=p=0", proxy])).stdout.toString().trim();
  assert.equal(size, "360,640");
  const made = statSync(proxy).mtimeMs, t = performance.now();
  assert.deepEqual((await analyzeMedia(p, m.id)).analysis, r.analysis);
  assert.ok(performance.now() - t < 300);
  assert.equal(statSync(proxy).mtimeMs, made);
  utimesSync(file("cut.mov"), new Date(), new Date(1e9)); // the file was replaced
  assert.equal(await getAnalysis(p, m.id), undefined);
});
test("contact sheet covers the range", async () => {
  const s = await contactSheet(p, "m1", { start: 0, end: 1, count: 5 });
  assert.deepEqual([s.times, s.columns, s.rows], [[0.1, 0.3, 0.5, 0.7, 0.9], 4, 2]);
  assert.deepEqual([...(await run("/usr/bin/head", ["-c", "2", s.file])).stdout], [0xff, 0xd8]);
  assert.deepEqual(await contactSheet(p, "m1", { start: 0, end: 1, count: 5 }), s);
  await assert.rejects(contactSheet(p, "m1", { start: 5, end: 9 }), /start and end inside/);
});
test("a cancelled analysis stops and leaves nothing half made", needsSpeech, async () => {
  const abort = new AbortController();
  await assert.rejects(analyzeMedia(p, "m2", { signal: abort.signal, report: () => abort.abort() }));
  assert.equal(await getAnalysis(p, "m2"), undefined);
});
test("speech: retakes grouped, word edges outside pauses, music gives no words", needsSpeech, async () => {
  const lines = ["So today I want to", "[[slnc 900]]", "So today I want to show you how I built a video editor on my laptop.", "[[slnc 5000]]", "Um, let me try that again.", "[[slnc 1200]]",
    "Today I want to show you how I built a video editor on my laptop.", "[[slnc 1500]]", "The hardest part was the timing of every single word."];
  await run("/usr/bin/say", ["-v", "Samantha", "-o", file("say.aiff"), lines.join(" ")]);
  // Sound that starts late, as cameras write it: times must still be those of the file.
  await make("-f", "lavfi", "-i", "color=gray:s=320x240:r=30:d=30", "-itsoffset", "1.5", "-i", file("say.aiff"), "-shortest", "-pix_fmt", "yuv420p", file("say.mp4"));
  const m = await importMedia(p, file("say.mp4"), "talking");
  const { transcript: t, analysis } = await analyzeMedia(p, m.id);
  const takes = t!.phrases.filter((x) => x.takeGroup);
  assert.equal(new Set(takes.map((x) => x.takeGroup)).size, 1);
  assert.equal(takes.length, 3, JSON.stringify(t!.phrases.map((x) => x.text)));
  assert.ok(t!.words.find((w) => /^um/i.test(w.text))?.filler);
  assert.ok(t!.words[0]!.start > 1.45 && t!.words[0]!.start < 1.8, `first word at ${t!.words[0]!.start}`);
  t!.words.forEach((w, i) => {
    assert.ok(w.end > w.start && w.start >= (t!.words[i - 1]?.end ?? 0), JSON.stringify(w));
    for (const s of analysis.silences) assert.ok(Math.min(w.end, s.end - 0.02) - Math.max(w.start, s.start + 0.02) <= 0.06, `"${w.text}" ${w.start}-${w.end} reaches into silence ${s.start}-${s.end}`);
  });
  await make("-f", "lavfi", "-i", "aevalsrc='0.2*sin(2*PI*220*t)*(1+sin(4*PI*t))+0.15*sin(2*PI*330*t)*(1+sin(3*PI*t))+0.1*sin(2*PI*(440+110*floor(mod(t,4)))*t):d=12'", file("music.wav"));
  const music = await analyzeMedia(p, (await importMedia(p, file("music.wav"), "music")).id);
  assert.deepEqual(music.transcript!.words, []);
});

test("several audio tracks: the microphone is found, and another choice redoes the transcript", needsSpeech, async () => {
  await run("/usr/bin/say", ["-v", "Samantha", "-o", file("mic.aiff"), "The boss fight took me three weeks. [[slnc 1500]] I hope you enjoy it."]);
  await make("-f", "lavfi", "-i", "color=gray:s=320x240:r=30:d=8", "-i", file("mic.aiff"), "-f", "lavfi", "-i", "aevalsrc='0.2*sin(2*PI*220*t)*(1+sin(4*PI*t))':d=8",
    "-filter_complex", "[1]aresample=48000,apad,atrim=end=8,asplit[mic][x];[2]aresample=48000,asplit[game][y];[x][y]amix=normalize=0[all]", "-map", "0:v", "-map", "[all]", "-map", "[mic]", "-map", "[game]",
    "-metadata:s:a:0", "title=Everything", "-metadata:s:a:2", "title=Game", "-pix_fmt", "yuv420p", file("obs.mkv"));
  const m = await importMedia(p, file("obs.mkv"), "gameplay");
  assert.deepEqual(m.audioTracks, [{ index: 0, title: "Everything" }, { index: 1 }, { index: 2, title: "Game" }]);
  assert.equal((await probe(file("a.mp4"))).audioTracks, undefined);
  const first = await analyzeMedia(p, m.id), stored = async () => (await getProject(p)).media.find((x) => x.id === m.id)!;
  assert.deepEqual([(await stored()).voiceTrack, first.analysis.voiceTrack, first.media.voiceTrack], [1, 1, 1]);
  assert.match(first.transcript!.phrases.map((x) => x.text).join(" "), /boss fight/i);
  await updateProject(p, (x) => { x.media.find((y) => y.id === m.id)!.voiceTrack = 2; });
  assert.equal(await getAnalysis(p, m.id), undefined);
  const second = await analyzeMedia(p, m.id);
  assert.equal((await getAnalysis(p, m.id))!.voiceTrack, 2);
  assert.doesNotMatch(second.transcript!.phrases.map((x) => x.text).join(" "), /boss fight/i);
  await updateProject(p, (x) => { x.media.find((y) => y.id === m.id)!.voiceTrack = 7; });
  await assert.rejects(analyzeMedia(p, m.id), /no usable audio track 7.*0, 1, 2/);
});
test("voice track: a named microphone first, then most speech, a mix last among equals", () => {
  const h = (spoken: number, between: number, title?: string) => ({ speech: [[0, spoken]] as [number, number][], loudness: Array.from({ length: 200 }, (_, i) => (i < spoken * 10 ? -15 : between)), title });
  assert.deepEqual(rankVoices(new Map([[0, h(10, -20)], [1, h(9.5, -70)], [2, h(3, -20)]])), [1, 0, 2]);
  assert.deepEqual(rankVoices(new Map([[0, h(15, -20, "Desktop")], [1, h(6, -70, "Mic/Aux")]])), [1, 0]);
  assert.deepEqual(rankVoices(new Map([[0, h(9, -20, "Game")], [1, h(4, -70)], [2, h(8, -30, "Desktop Audio")]])), [1, 2, 0]);
  assert.deepEqual(rankVoices(new Map([[0, h(0, -70)]])), []);
});
test("highlights: a fall stands out from steady running, and silence is admitted", () => {
  const running = Array.from({ length: 1200 }, (_, i) => 5 + 2 * Math.sin(i / 7)).map((v, i) => (i >= 700 && i < 740 ? 0 : v));
  const { windows, heard } = findHighlights(120, Array(1200).fill(-70), running, []);
  assert.equal(heard, false);
  assert.ok(Math.abs(windows[0]!.peak - 70) < 2 || Math.abs(windows[0]!.peak - 74) < 2, JSON.stringify(windows));
  assert.deepEqual(findHighlights(120, Array(1200).fill(-20), Array(1200).fill(3), []).windows, []);
});

const box = (x: number, s = 0.2): [number, number, number, number, number] => [x, 0.3, s, s, 0.9];
test("face track: steady subject, cut on jump, blips dropped, gaps left out", () => {
  const jitter = Array.from({ length: 50 }, (_, i) => [box(0.3 + (i % 2) * 0.01), ...(i > 10 ? [box(0.7, 0.21)] : [])]);
  const steady = follow("m", jitter, 0, 0.2, []);
  assert.equal(steady.cuts.length, 0);
  const xs = steady.samples.slice(3, -3).map((s) => s.x);
  assert.ok(Math.max(...xs) - Math.min(...xs) < 0.004);
  const jump = follow("m", [...Array.from({ length: 20 }, () => [box(0.1)]), ...Array.from({ length: 20 }, () => [box(0.7)])], 10, 0.2, [13.93]);
  assert.deepEqual(jump.cuts, [13.93]);
  assert.ok(jump.samples[19]!.x < 0.11 && jump.samples[20]!.x > 0.69);
  const blip = follow("m", [...Array.from({ length: 10 }, () => [box(0.4)]), [], [], [], [], [], [], [], [], [], [box(0.8)], [], ...Array.from({ length: 10 }, () => [box(0.4)])], 0, 0.2, []);
  assert.deepEqual([blip.samples.length, blip.cuts.length], [20, 0]);
});
test("face track runs on video without faces", needsSpeech, async () => {
  assert.deepEqual((await faceTrack(p, "m1")).samples, []);
});
