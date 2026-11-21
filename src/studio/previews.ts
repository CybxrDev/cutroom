/**
 * Pictures and short clips of library scenes for the Library page. The renderer draws them, in its own browser without a network, and Studio
 * shows only the finished pixels: the code of a scene, which may come from a stranger, never runs in or beside Studio's page.
 * One small batch at a time, only what somebody is looking at, and never next to a render.
 */
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FFMPEG, run } from "../core/ffmpeg.ts";
import { takeLock } from "../core/lock.ts";
import { home, REPO } from "../core/paths.ts";
import type { Media } from "../core/schema.ts";
import { captureAll } from "../render/capture.ts";
import type { Captured, CaptureRequest } from "../render/capture.ts";
import { hashOf, loadScene, loadStyle, resolveProps, RUNTIME_SOURCE, sceneFiles, sceneFormat, sceneInput } from "../scenes/index.ts";
import type { Scene, Style } from "../scenes/index.ts";
import type { PreviewState, Shape } from "./types.ts";

const SHAPES = { wide: { width: 1920, height: 1080 }, tall: { width: 1080, height: 1920 } }, SCALE = 1 / 3, FPS = 15, LONGEST = 5;
/** Change it when the way previews are made changes. */
const MADE = "2";
const PHOTO = "photo";
/** Built-in scenes that say little with their defaults, and the moment that shows one best. */
const SAMPLES: Record<string, { props?: Record<string, unknown>; at?: number }> = {
  callout: { props: { x: .52, y: .34, w: .24, h: .2, shape: "circle", label: "Right here" } },
  "screenshot-frame": { props: { image: PHOTO, address: "example.com/store", caption: "Top of the charts" } },
  "devlog-title": { props: { episode: "7", subtitle: "The one with the boats" } },
  "chapter-card": { props: { subtitle: "Three weeks, no plan" } },
  "end-card": { at: 4 },
};
export type PreviewRequest = { scene: string; style: string; shape: Shape; kind: "still" | "clip" };
type Item = { key: string; file: string; request: PreviewRequest; scene: Scene; style: Style; asked: number };

const folder = () => join(home(), "cache", "library");
const wanted = new Map<string, Item>(), broken = new Map<string, string>();
let working: Promise<void> | undefined, now: Set<string> = new Set(), blocked = false, paused = false;

/** The finished file, or how far it is. Asking again keeps it wanted: what has scrolled away is forgotten. */
export async function preview(request: PreviewRequest): Promise<{ file: string } | PreviewState> {
  let scene: Scene, style: Style;
  try { [scene, style] = await Promise.all([loadScene(request.scene), loadStyle(request.style)]); } catch (e) { return { state: "failed", error: (e as Error).message }; }
  const key = hashOf(MADE, RUNTIME_SOURCE, scene.hash, style.hash, request.shape, request.kind), file = join(folder(), `${key}.${request.kind === "clip" ? "mp4" : "jpg"}`);
  const made = await stat(file).catch(() => undefined);
  if (made?.size) { const t = new Date(); if (+t - made.mtimeMs > 864e5) await utimes(file, t, t).catch(() => {}); return { file }; }
  const error = broken.get(key);
  if (error) return { state: "failed", error };
  const old = wanted.get(key);
  if (old) old.asked = Date.now(); else wanted.set(key, { key, file, request, scene, style, asked: Date.now() });
  working ??= work().finally(() => { working = undefined; });
  return { state: now.has(key) ? "drawing" : blocked ? "busy" : "waiting" };
}
/** For moving the folder: ends what is being drawn and starts nothing until it is called with false. */
export async function pausePreviews(on: boolean) { paused = on; if (on) { wanted.clear(); drawing?.abort(new Error("Stopped for a move of the folder.")); await working; } }
/** A picture or clip that takes longer than this keeps renders waiting. */
const PATIENCE = 45_000;
let drawing: AbortController | undefined;

async function work() {
  for (;;) {
    for (const [k, i] of wanted) if (Date.now() - i.asked > 4000) wanted.delete(k);
    if (paused || !wanted.size) return;
    // The user's own scenes come alone and after the defaults: one that hangs takes half a minute to give up on.
    const mine = (i: Item) => !i.scene.dir.startsWith(REPO), all = [...wanted.values()].sort((a, b) => Number(mine(a)) - Number(mine(b))), first = all.find((i) => i.request.kind === "clip") ?? all[0]!;
    const batch = first.request.kind === "clip" || mine(first) ? [first] : all.filter((i) => i.request.kind === "still" && !mine(i) && !i.scene.stage === !first.scene.stage).slice(0, 3);
    let release: () => void;
    // Pictures are not worth slowing down a render for, nor its memory.
    try { release = await takeLock("heavy", { pollMs: 50, onWait: () => { throw new Error("busy"); } }); } catch { blocked = true; await sleep(1500); continue; }
    blocked = false; now = new Set(batch.map((i) => i.key));
    try {
      try { await draw(batch); } catch (e) {
        // One broken scene must not take the others with it.
        if (!paused) for (const i of batch) if (batch.length === 1) broken.set(i.key, message(e)); else await draw([i]).catch((x) => broken.set(i.key, message(x)));
      }
    } finally { release(); now = new Set(); for (const i of batch) wanted.delete(i.key); }
  }
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

async function draw(items: Item[]) {
  const stop = drawing = new AbortController(), timer = setTimeout(() => stop.abort(new Error("It takes too long to draw a preview.")), PATIENCE);
  try { await drawAll(items, stop.signal); } catch (e) { throw stop.signal.aborted ? stop.signal.reason : e; } finally { clearTimeout(timer); drawing = undefined; }
}
async function drawAll(items: Item[], signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-library-"));
  try {
    const requests: CaptureRequest[] = [], places: { item: Item; on?: number; at: number; frames: number }[] = [];
    for (const item of items) {
      const { scene, style, request } = item, size = { ...SHAPES[request.shape], fps: FPS }, format = sceneFormat(size), own = !scene.dir.startsWith(REPO), sample = SAMPLES[scene.id];
      const given = Object.fromEntries([...Object.entries(sample?.props ?? {}).filter(([k]) => k in scene.props), ...(own ? Object.entries(scene.props).filter(([, p]) => p.type === "image" && !p.default).map(([k]) => [k, PHOTO]) : [])]);
      let props: Record<string, unknown>;
      try { props = resolveProps(scene, given); } catch { props = resolveProps(scene, {}); }
      const photo = Object.values(props).includes(PHOTO) ? await standIn("photo", 1200, 750) : "", { images, key: imageKey } = await sceneFiles(scene, props, (id) => ({ id, kind: "image", path: photo }) as Media);
      const total = Math.max(1, Math.round(scene.duration * FPS)), whole = scene.backdrop || style.backdrop.everywhere && scene.tags.includes("full-screen");
      const still = Math.min(total - 1, Math.round((sample?.at ?? (scene.props.words ? scene.duration * .62 : Math.min(scene.duration * .6, Math.max(scene.duration - .8, scene.duration * .5)))) * FPS));
      const from = request.kind === "clip" ? 0 : still, to = request.kind === "clip" ? Math.min(total, LONGEST * FPS) : still + 1;
      let on: number | undefined;
      if (whole) { const back = await loadScene(style.backdrop.scene), p = resolveProps(back, style.backdrop.props), at = Math.min(still, Math.round(back.duration * FPS) - 1); on = requests.length; requests.push({ scene: back, style, input: sceneInput(style, format, p, back.duration), images: {}, imageKey: "", scale: SCALE, from: at, to: at + 1, loop: true }); }
      places.push({ item, ...(on !== undefined && { on }), at: requests.length, frames: to - from });
      // Tilted and blurred layers take the processor half a second a frame; as a loop they go to the graphics chip.
      requests.push({ scene, style, input: sceneInput(style, format, props, scene.duration, { face: null, captions: null, ...(whole && { whole: true }) }), images, imageKey, scale: SCALE, from, to, ...(scene.tags.includes("3d") && { loop: true }) });
    }
    const { captured } = await captureAll(requests, join(dir, "frames"), { signal });
    await mkdir(folder(), { recursive: true });
    for (const p of places) await put(p.item, captured[p.at]!, p.on === undefined ? undefined : captured[p.on]!, p.frames, dir);
    // Loops are kept with the backdrops, where these are of no use to a render.
    for (const p of places) if (requests[p.at]!.loop) await rm(captured[p.at]!.dir, { recursive: true, force: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
  await tidy();
}
/** Lays the drawn frames on the backdrop, or on a picture that stands for footage. */
async function put({ request, file, scene, key }: Item, c: Captured, back: Captured | undefined, frames: number, dir: string) {
  const { width, height } = SHAPES[request.shape], w = Math.round(width * SCALE), h = Math.round(height * SCALE), clip = request.kind === "clip", rate = String(FPS);
  const field = back?.runs.find((r) => r.file)?.file, under = field ? join(back!.dir, field) : await standIn("footage", w, h), out = join(dir, `${key}.${clip ? "mp4" : "jpg"}`);
  const inputs = ["-loop", "1", "-framerate", rate, "-i", under], graph = [`[0]scale=${w}:${h},setsar=1,format=rgb24[under]`];
  if (c.runs.some((r) => r.file)) {
    const blank = join(dir, `${key}-blank.png`), list = join(dir, `${key}.txt`), pw = Math.round(c.w), ph = Math.round(c.h);
    if (c.runs.some((r) => !r.file)) await run(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", `color=black@0:s=${pw}x${ph},format=rgba`, "-frames:v", "1", blank]);
    const files = c.runs.flatMap((r) => Array<string>(r.frames).fill(r.file ? join(c.dir, r.file) : blank)), quote = (f: string) => `file '${f.replace(/'/g, "'\\''")}'`;
    await writeFile(list, ["ffconcat version 1.0", ...files.flatMap((f) => [quote(f), `duration ${(1 / FPS).toFixed(6)}`])].join("\n"));
    inputs.push("-safe", "0", "-f", "concat", "-i", list);
    graph.push(`[1]fps=${rate},format=rgba,scale=${pw}:${ph}[over]`, `[under][over]overlay=${Math.round(c.x)}:${Math.round(c.y)}:eof_action=repeat,format=yuv420p[out]`);
  } else graph.push("[under]format=yuv420p[out]");
  if (!c.runs.some((r) => r.file) && scene.id !== "backdrop") throw new Error("It draws nothing with the texts it comes with.");
  await run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...inputs, "-filter_complex", graph.join(";"), "-map", "[out]", "-frames:v", String(clip ? frames : 1), ...(clip ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-movflags", "+faststart"] : ["-q:v", "3"]), out]);
  // Beside its place first: the temporary folder may be on another disk.
  const part = `${file}.${process.pid}.part`;
  await copyFile(out, part); await rename(part, file);
}
/** Made here, so that no picture has to come with Cutroom. */
async function standIn(what: "photo" | "footage", w: number, h: number): Promise<string> {
  const file = join(folder(), `${what}-${MADE}-${w}x${h}.jpg`);
  if (await stat(file).catch(() => undefined)) return file;
  await mkdir(folder(), { recursive: true });
  const part = `${file}.${process.pid}.jpg`, picture = what === "photo" ? `gradients=s=${w}x${h}:c0=0x2f6f8f:c1=0xe9c46a:seed=3:x0=0:y0=0:x1=${w}:y1=${h},drawgrid=w=${w / 8}:h=${w / 8}:t=2:c=white@0.4`
    : `gradients=s=${w}x${h}:c0=0x32435a:c1=0x6d6f86:c2=0xb98f7c:c3=0x54504f:nb_colors=4:seed=3:x0=0:y0=0:x1=${Math.round(w * .15)}:y1=${h},vignette=PI/5`;
  await run(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", picture, "-frames:v", "1", "-q:v", "2", part]);
  await rename(part, file);
  return file;
}
const MOST = 1200;
async function tidy() {
  const names = await readdir(folder());
  if (names.length <= MOST) return;
  const all = await Promise.all(names.map(async (n) => ({ n, at: (await stat(join(folder(), n)).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { n } of all.sort((a, b) => a.at - b.at).slice(0, all.length - MOST * .75)) await rm(join(folder(), n), { force: true });
}
