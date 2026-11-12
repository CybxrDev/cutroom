/** Builds a small, realistic Cutroom folder for tests and the browser walkthrough. Burned-in source time shows which moment is on screen. */
import { constants } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpeg } from "../core/ffmpeg.ts";
import { analysisDir, outputDir, projectDir, versionName } from "../core/paths.ts";
import { Timeline } from "../core/schema.ts";
import type { Media, Transcript } from "../core/schema.ts";
import { addVersion, createOutput, createProject, updateNotes, updateProject, writeJson } from "../core/store.ts";

const SPEECH = "So um I spent two years watching tutorials and shipping nothing. Then I made one rule. Build the ugly version first. The first game took a weekend and it was terrible. But people actually played it. That changed how I work. Now every idea gets one evening. If it is fun with boxes and circles it will be fun with art. Pick one tiny idea tonight and finish it.";
type Cut = [id: string, start: number, end: number];

function transcript(mediaId: string, length: number): Transcript {
  const tokens = SPEECH.split(" "), step = length / tokens.length;
  const words = tokens.map((text, i) => ({ id: `w${i}`, text, start: +(i * step).toFixed(3), end: +(i * step + step * 0.82).toFixed(3), ...(text === "um" && { filler: true }) }));
  return { mediaId, language: "en", model: "fixture", words, phrases: [{ id: "p0", start: 0, end: length, text: SPEECH, wordIds: words.map((w) => w.id) }] };
}
async function source(file: string, w: number, h: number, length: number, hue: string, footage?: string) {
  if (footage) return ffmpeg(["-ss", "5", "-t", String(length), "-i", footage, "-vf", `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=30`, "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", file]);
  const label = `drawtext=text='source %{pts\\:hms}':fontsize=${Math.round(Math.min(w, h) / 13)}:fontcolor=white:x=(w-tw)/2:y=h*0.12:box=1:boxcolor=black@0.5:boxborderw=12`;
  await ffmpeg(["-f", "lavfi", "-i", `gradients=s=${w / 5}x${h / 5}:r=30:d=${length}:c0=${hue}:c1=0xf0c9a0:c2=0x2b2233:n=3:speed=0.02`, "-f", "lavfi", "-i", `sine=f=220:d=${length}`,
    "-vf", `scale=${w}:${h},${label},drawbox=x=iw*0.3:y=ih*0.38:w=iw*0.4:h=ih*0.3:color=0xe8b48c:t=fill`, "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file]);
}
const timeline = (w: number, h: number, mediaId: string, cuts: Cut[], extra: object = {}) =>
  Timeline.parse({ schema: 1, format: { width: w, height: h, fps: 30 }, main: cuts.map(([id, a, b]) => ({ id, mediaId, in: a, out: b })), ...extra });

async function renderCuts(src: string, projectId: string, outputId: string, n: number, cuts: Cut[], quality: "draft" | "final") {
  const parts = cuts.map(([, a, b], i) => `[0:v]trim=${a}:${b},setpts=PTS-STARTPTS[v${i}];[0:a]atrim=${a}:${b},asetpts=PTS-STARTPTS[a${i}]`).join(";");
  const file = `${versionName(n)}.mp4`;
  await ffmpeg(["-i", src, "-filter_complex", `${parts};${cuts.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${cuts.length}:v=1:a=1[v][a]`, "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", join(outputDir(projectId, outputId), file)]);
  await updateProject(projectId, (p) => { p.outputs.find((o) => o.id === outputId)!.versions.find((v) => v.n === n)!.render = { file, quality }; });
}
async function project(title: string, name: string, w: number, h: number, length: number, hue: string, footage?: string) {
  const p = await createProject(title);
  await mkdir(join(projectDir(p.id), "assets"), { recursive: true });
  const path = join(projectDir(p.id), "assets", name);
  await source(path, w, h, length, hue, footage);
  const media: Media = { id: "m1", path, kind: "video", name, duration: length, width: w, height: h, fps: 30, hasAudio: true, hdr: false, role: "talking" };
  await updateProject(p.id, (x) => { x.media.push(media); });
  await writeJson(join(analysisDir(p.id, "m1"), "transcript.json"), transcript("m1", length));
  return { id: p.id, path };
}

const V1: Cut[] = [["intro", 0, 5], ["rule", 5, 11], ["game", 11, 18], ["outro", 24, 29]];
const V2: Cut[] = [["intro", 1, 5], ["rule", 5, 11], ["game", 13, 18], ["outro", 24, 29]];
const V3: Cut[] = [["rule", 5.5, 11], ["intro", 1, 5], ["game", 13, 18], ["outro", 24, 29]];
const GRAPHICS = {
  overlays: [
    { id: "title", type: "scene", scene: "title-card", at: { t: 0.2 }, duration: 2.4, props: { title: "Two years, zero games" } },
    { id: "laptop", type: "media", mediaId: "m1", at: { clip: "game", offset: 0.5 }, duration: 2 },
  ],
  audio: { music: [{ id: "bed", mediaId: "m1", at: { t: 0 } }], sfx: [{ id: "s1", sound: "whoosh", at: { clip: "game", offset: 0 } }] },
};

export type Fixture = { short: { projectId: string; outputId: string }; wide: { projectId: string; outputId: string }; addVersion: (rendered: boolean) => Promise<number>; renderTeaser: () => Promise<void> };
/** Requires CUTROOM_HOME to point at a temporary folder. Real footage can replace the generated pictures when judging the design. */
export async function makeFixture(footage: { talk?: string; wide?: string } = {}): Promise<Fixture> {
  if (!process.env.CUTROOM_HOME) throw new Error("Set CUTROOM_HOME to a temporary folder first.");
  const wide = await project("Devlog 12: water shader", "devlog-screen.mp4", 1280, 720, 30, "0x1d5c63", footage.wide);
  const wideCuts: Cut[] = [["open", 0, 8], ["shader", 10, 22]];
  const wo = await createOutput(wide.id, "Devlog main cut", timeline(1920, 1080, "m1", wideCuts, GRAPHICS_WIDE), "Opening, then the shader breakdown");
  await renderCuts(wide.path, wide.id, wo.outputId, 1, wideCuts, "final");

  const talk = await project("Stop watching tutorials", "IMG_4127.mov.mp4", 540, 960, 30, "0x7a3b2e", footage.talk);
  const o = await createOutput(talk.id, "Tutorial trap, 45s", timeline(1080, 1920, "m1", V1, GRAPHICS), "First cut: best takes, bold captions");
  await renderCuts(talk.path, talk.id, o.outputId, 1, V1, "draft");
  await addVersion(talk.id, o.outputId, timeline(1080, 1920, "m1", V2, GRAPHICS), "Trimmed the slow open and the pause before the game story");
  await renderCuts(talk.path, talk.id, o.outputId, 2, V2, "draft");
  await updateNotes(talk.id, o.outputId, 1, () => [
    { id: "n1", start: 0.4, text: "Cut the um, get to the point faster", status: "addressed", addressedIn: 2, reply: "Now opens on “I spent two years”. One second shorter.", createdAt: "2026-01-01T10:00:00.000Z" },
    { id: "n2", start: 11, end: 13, text: "This pause drags", status: "addressed", addressedIn: 2, reply: "Removed the two seconds before “weekend”.", createdAt: "2026-01-01T10:01:00.000Z" },
    { id: "n3", start: 19, text: "Maybe a louder ending?", status: "open", createdAt: "2026-01-01T10:02:00.000Z" },
  ]);
  const teaser: Cut[] = [["tease", 5, 11]];
  const square = await createOutput(talk.id, "Square teaser", timeline(1080, 1080, "m1", teaser), "Six second teaser, not rendered yet");
  return {
    short: { projectId: talk.id, outputId: o.outputId }, wide: { projectId: wide.id, outputId: wo.outputId },
    renderTeaser: () => renderCuts(talk.path, talk.id, square.outputId, 1, teaser, "draft"),
    addVersion: async (rendered) => {
      const n = await addVersion(talk.id, o.outputId, timeline(1080, 1920, "m1", V3, GRAPHICS), "Opens on the rule, story follows");
      if (rendered) await renderCuts(talk.path, talk.id, o.outputId, n, V3, "draft");
      return n;
    },
  };
}
const GRAPHICS_WIDE = { overlays: [{ id: "lower", type: "scene", scene: "lower-third", at: { clip: "shader", offset: 0.5 }, duration: 3, props: { title: "Depth fade" } }] };

/** A long edit of many clips around an existing video, which is linked by copy-on-write rather than encoded. */
export async function addLongEdit(video: string, seconds: number) {
  const p = await createProject("Long talk");
  await updateProject(p.id, (x) => { x.media.push({ id: "m1", path: video, kind: "video", name: "talk.mp4", duration: seconds, width: 1920, height: 1080, fps: 30, hasAudio: true, hdr: false, role: "talking" }); });
  const words = Array.from({ length: Math.floor(seconds * 2.5) }, (_, i) => ({ id: `w${i}`, text: SPEECH.split(" ")[i % 60]!, start: i * 0.4, end: i * 0.4 + 0.33 }));
  await writeJson(join(analysisDir(p.id, "m1"), "transcript.json"), { mediaId: "m1", language: "en", model: "fixture", words, phrases: [] } satisfies Transcript);
  const cuts = Array.from({ length: Math.floor(seconds / 4) }, (_, i): Cut => [`c${i}`, i * 4, i * 4 + 4]);
  const o = await createOutput(p.id, "Full talk", timeline(1920, 1080, "m1", cuts), "Everything, lightly trimmed");
  await copyFile(video, join(outputDir(p.id, o.outputId), "v001.mp4"), constants.COPYFILE_FICLONE);
  await updateProject(p.id, (x) => { x.outputs[0]!.versions[0]!.render = { file: "v001.mp4", quality: "final" }; });
  return { projectId: p.id, outputId: o.outputId };
}

/** A project folder whose file is damaged, to check that it does not hide the others. */
export async function addDamagedProject() {
  await mkdir(projectDir("damaged"), { recursive: true });
  await writeFile(join(projectDir("damaged"), "project.json"), "{ not json");
  return () => rm(projectDir("damaged"), { recursive: true, force: true });
}
