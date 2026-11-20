/** Measures the sound and reads the text of everything that Cutroom makes from an edit with a bleeped word: nothing of it may be left. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
const home = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-leaks-"));
after(() => rmSync(home, { recursive: true, force: true }));
const { Timeline } = await import("../core/schema.ts"), { FFMPEG, FFPROBE, ffmpeg, run } = await import("../core/ffmpeg.ts"), { createOutput, getProject, getTranscript, updateProject } = await import("../core/store.ts");
const { importMedia } = await import("../analyze/index.ts"), { createProject } = await import("../core/store.ts"), { transcript } = await import("../render/fixtures.ts"), { renderTimeline, renderStill } = await import("../render/index.ts");
const { publish } = await import("./index.ts"), { handoff } = await import("./handoff.ts"), { all, frame, parse, timeline, videoFrame } = await import("./play.ts");

/** The hidden word is a tone of its own, the other words are another one. */
const WORD = 1500, OTHER = 700, faces = async (_: string, mediaId: string) => ({ mediaId, step: 0.2, samples: [], cuts: [] }), at = (f: string) => join(home, f);
type Said = [string, number, number][];
const make = (x: object) => Timeline.parse({ schema: 1, format: { width: 320, height: 180, fps: 30 }, captions: { enabled: false }, main: [], ...x });
/** The loudest moment of a tone in one sound of a file, in dB. */
async function loudest(file: string, hz: number, track = 0): Promise<number> {
  const b = (await run(FFMPEG, ["-v", "error", "-i", file, "-map", `0:a:${track}`, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"])).stdout, d = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~3))), n = 480;
  let best = 0;
  for (let i = 0; i + n <= d.length; i += 160) { let c = 0, s = 0; for (let k = 0; k < n; k++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / n), a = 2 * Math.PI * hz * k / 16000; c += d[i + k]! * w * Math.cos(a); s += d[i + k]! * w * Math.sin(a); } best = Math.max(best, Math.hypot(c, s) / n * 4); }
  return 20 * Math.log10(best + 1e-9);
}
const tracks = async (file: string) => String((await run(FFPROBE, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file])).stdout).trim().split("\n").filter(Boolean).length;
async function silent(file: string, what = file) { for (let i = 0; i < await tracks(file); i++) { const db = await loudest(file, WORD, i); assert.ok(db < -30, `${what}: the word is heard at ${db.toFixed(0)} dB`); } }
const files = async (dir: string) => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
/** Every file of a publish folder: its sounds, its text and its name. Where a file is on the disk is not looked at. */
async function clean(dir: string) {
  for (const f of await files(dir)) {
    assert.doesNotMatch(f.slice(dir.length), /damn/i);
    if (/\.(mov|mp4|wav|m4a|mkv)$/.test(f)) await silent(f); else if (!/\.(png|jpg)$/.test(f)) assert.doesNotMatch((await readFile(f, "utf8")).replace(/ src="[^"]*"/g, ""), /damn/i, f);
  }
}
let id = "";
/** Footage in which each word is a tone. The sound may be longer than the picture. */
async function footage(name: string, picture: number, sound: number, words: Said, role: "talking" | "other" = "talking") {
  const say = (hz: number, bad: boolean) => { const w = words.filter(([x]) => /damn/i.test(x) === bad); return w.length ? `(${w.map(([, a, b]) => `between(t\\,${a}\\,${b})`).join("+")})*sin(2*PI*${hz}*t)` : "0"; };
  await ffmpeg(["-f", "lavfi", "-i", `testsrc2=s=320x180:r=30:d=${picture}`, "-f", "lavfi", "-i", `aevalsrc=0.3*(${say(WORD, true)}+${say(OTHER, false)}):s=48000:d=${sound}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", /mkv|webm/.test(name) ? "aac" : "pcm_s16le", at(name)]);
  const m = await importMedia(id, at(name), role); await transcript(id, m.id, words); return m.id;
}
const audio = (media: string, word: string, more = {}) => ({ masks: [{ mediaId: media, word, sound: "mute", text: "damn" }], hidden: [{ text: "damn", sound: "mute" }], ...more }), starred = (media: string, word: string) => ({ enabled: false, corrections: { [`${media}:${word}`]: "d***" } });
const SPEECH: Said = [["that", 0.5, 0.8], ["damn", 1, 1.3], ["boat", 1.5, 1.8], ["sinks", 2.5, 2.8], ["again", 4, 4.3]];
before(async () => { id = (await createProject("Leaks")).id; });

test("sound that is longer than its picture, or repeats, keeps the word covered when it is laid over, music or a sound", async () => {
  const long = await footage("long.mov", 2, 4.8, [["fine", 0.5, 0.8], ["damn", 3.5, 3.8], ["end", 4.2, 4.5]]), loop = await footage("loop.mov", 2, 2.02, [["damn", 0.5, 0.8], ["fine", 1.2, 1.5]]), quiet = await footage("quiet.mov", 14, 14, []);
  const main = (out: number) => [{ id: "a", mediaId: quiet, in: 0, out, volume: 0 }], plays = { at: { t: 0 }, volume: 1 };
  for (const [name, t] of Object.entries({
    overlay: make({ main: main(5), overlays: [{ id: "o", type: "media", mediaId: long, in: 0, duration: 4.7, ...plays }], captions: starred(long, "w1"), audio: audio(long, "w1") }),
    music: make({ main: main(5), captions: starred(long, "w1"), audio: audio(long, "w1", { music: [{ id: "m", mediaId: long, fade: 0, duck: false, ...plays }] }) }),
    effect: make({ main: main(5), captions: starred(long, "w1"), audio: audio(long, "w1", { sfx: [{ id: "s", sound: long, ...plays }] }) }),
    repeated: make({ main: main(13), captions: starred(loop, "w0"), audio: audio(loop, "w0", { music: [{ id: "m", mediaId: loop, in: 0.3, fade: 0, duck: false, ...plays }] }) }),
  })) { const f = at(`${name}.mp4`); await renderTimeline(id, t, f, { faces }); await silent(f, name); assert.ok(await loudest(f, OTHER) > -20, `${name}: the other words are gone`); }
});
test("a handoff holds the word in no file, name or text, whatever the container and whichever recording has it", async () => {
  const web = await footage("web.mkv", 7, 7, SPEECH), cam = await footage("cam.mov", 5, 5, SPEECH), mic = await footage("damn mic.mov", 6, 6, SPEECH.map(([, a, b], i) => [i === 1 ? "damn" : "x", a + 0.7, b + 0.7]));
  // The second recording has the word in its sound, but its transcript does not know it.
  await transcript(id, mic, [["hm", 0.1, 0.2]]);
  const t = make({ main: [{ id: "a", mediaId: web, in: 0.2, out: 2 }, { id: "b", mediaId: web, in: 5.5, out: 6.5 }, { id: "c", mediaId: cam, in: 0, out: 2, volume: 0, secondary: { mediaId: mic, in: 0.7, volume: 1 }, layout: { type: "split", ratio: 0.5 } }],
    captions: { enabled: false, corrections: { [`${web}:w1`]: "d***", [`${cam}:w1`]: "d***" } }, audio: { masks: [web, cam].map((mediaId) => ({ mediaId, word: "w1", text: "damn" })), hidden: [{ text: "damn", sound: "bleep" }] } });
  await updateProject(id, (p) => { p.media.find((m) => m.id === mic)!.name = "damn mic.mov"; });
  const { outputId } = await createOutput(id, "My damn boat", t, "x"), video = at("handoff.mp4"); await renderTimeline(id, t, video, { faces }); 
  const p = await publish(id, outputId, 1, { video, editor: true, candidates: false, faces, description: "A god-damn day. Damn!", chapters: [{ at: 0, title: "Damn start" }, { at: 1, title: "More" }] });
  await clean(p.dir); assert.ok(p.lost.some((l) => /bring a bleeped word back/.test(l))); assert.ok(p.warnings.some((w) => /also written in the title/.test(w)));
  const xml = parse(await readFile(p.files.find((f) => f.file.endsWith(".fcpxml"))!.file, "utf8"));
  // Files outside the folder, too: only recordings that hold the word nowhere may be pointed to with their sound.
  for (const r of all(xml, "media-rep")) { const f = decodeURIComponent(new URL(r.attrs.src!).pathname); if (/\.(mov|mp4|mkv|wav|m4a)$/.test(f)) await silent(f); }
});
test("a fade out of a frozen picture stands still in the handoff as in the render", async () => {
  const cam = await footage("still.mov", 5, 5, [["fine", 0.5, 0.8]]), t = make({ main: [{ id: "a", mediaId: cam, in: 0, out: 1 }, { id: "f", mediaId: cam, in: 1, out: 2, freeze: true }, { id: "b", mediaId: cam, in: 3, out: 4.5, transitionIn: { type: "fade", duration: 0.6 } }] });
  const dir = at("held"); await mkdir(dir); const h = await handoff(id, t, { transcripts: new Map(), title: "Held", name: "held", dir, faces }), root = parse(await readFile(h.file, "utf8")), fade = timeline(root).filter((p) => /fade/.test(p.element.attrs.name ?? ""));
  assert.equal(fade.length, 1); assert.equal(fade[0]!.element.tag, "video"); assert.ok(!fade[0]!.asset?.attrs.hasAudio);
  const video = at("held.mp4"); await renderTimeline(id, t, video, { quality: "final", faces });
  for (const s of [2.1, 2.3, 2.5]) { const mine = await frame(root, s + 0.001, 320), best = Math.min(...await Promise.all([-1, 0, 1].map(async (k) => { const v = await videoFrame(video, s + 0.001 + k / 30, mine.w, mine.h); return mine.data.reduce((n: number, x: number, i: number) => n + Math.abs(x - v[i]!), 0) / v.length; }))); assert.ok(best < 12, `at ${s}s the pictures differ by ${best.toFixed(1)}`); }
});
test("graphics that show what is said get the covered spelling in the handoff as in the render", async () => {
  const cam = await footage("spoken.mov", 5, 5, SPEECH), folder = join(home, "library/scenes/said"), dir = at("spoken"); await mkdir(folder, { recursive: true }); await mkdir(dir);
  // Red when it is given the word, green when it is not.
  await writeFile(join(folder, "scene.json"), JSON.stringify({ id: "said", description: "shows speech", tags: [], duration: 3, props: {} }));
  await writeFile(join(folder, "index.html"), `<div id=t style="position:absolute;inset:0"></div><script>window.scene={async mount({speech=[]}){document.querySelector("#t").style.background=/damn/i.test(speech.map(w=>w.text).join(" "))?"#f00":speech.length?"#0f0":"#00f";}}</script>`);
  const t = make({ main: [{ id: "a", mediaId: cam, in: 0, out: 4 }], overlays: [{ id: "o", type: "scene", scene: "said", at: { t: 0 }, duration: 3 }], captions: starred(cam, "w1"), audio: audio(cam, "w1") });
  await handoff(id, t, { transcripts: new Map([[cam, (await getTranscript(id, cam))!]]), title: "S", name: "s", dir, faces }); await renderTimeline(id, t, at("spoken.mp4"), { faces });
  const graphic = (await files(dir)).find((f) => /graphic/.test(f))!;
  for (const f of [graphic, at("spoken.mp4")]) { const [r, g] = (await run(FFMPEG, ["-v", "error", "-ss", "1", "-i", f, "-frames:v", "1", "-vf", "crop=8:8,scale=1:1,format=rgb24", "-f", "rawvideo", "-"])).stdout; assert.ok(g! > 200 && r! < 60, `${f}: ${r} ${g}`); }
});
test("when it cannot be sure, nothing is made and the reason says what to do", async () => {
  const cam = await footage("change.mov", 5, 5, SPEECH), t = make({ main: [{ id: "a", mediaId: cam, in: 0, out: 4.5 }], captions: starred(cam, "w1"), audio: audio(cam, "w1") }), { outputId } = await createOutput(id, "Change", t, "x"), dir = at("none"); await mkdir(dir);
  const refused = async (edit: typeof t, why: RegExp) => {
    await assert.rejects(renderTimeline(id, edit, at("none.mp4"), { faces }), why); await assert.rejects(renderStill(id, edit, 1, { faces, outFile: at("none.png") }), why);
    await assert.rejects(handoff(id, edit, { transcripts: new Map([[cam, (await getTranscript(id, cam))!]]), title: "x", name: "x", dir, faces }), why); assert.deepEqual(await readdir(dir), []);
  };
  await transcript(id, cam, [["um", 0.1, 0.2], ...SPEECH]); await refused(t, /not the one the mask was made with.*Mask "damn" again/s);
  await transcript(id, cam, [...SPEECH, ["damn", 4.5, 4.8]]); await refused(t, /not covered: "damn" at w5/);
  await transcript(id, cam, SPEECH); await refused({ ...t, captions: { ...t.captions, corrections: { [`${cam}:w1`]: "damn" } } }, /Captions show it/);
  // The file is another one now, with the word at another time, and nothing has looked at it since.
  await copyFile(at("cam.mov"), at("change.mov")); const later = new Date(Date.now() + 5000); await utimes(at("change.mov"), later, later);
  await refused(t, /changed after it was transcribed.*replace_transcript: true/s);
  await assert.rejects(publish(id, outputId, 1, { candidates: false, faces }), /changed after it was transcribed/);
  // Without a bleeped word a changed file stays a warning.
  await renderTimeline(id, make({ main: [{ id: "a", mediaId: cam, in: 0, out: 1 }] }), at("fine.mp4"), { faces });
  assert.ok((await getProject(id)).media.length);
});
