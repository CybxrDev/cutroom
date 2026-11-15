/** Pictures sized for a model to read: a few labelled frames on one sheet. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import { home } from "../core/paths.ts";
import type { Rect } from "../core/schema.ts";
import { captureAll } from "../render/capture.ts";
import { loadFormat, loadScene, loadStyle, resolveProps, sceneFormat, sceneInput } from "../scenes/index.ts";

const FONT = ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"].find((f) => existsSync(f));
export type Frame = { file: string; t?: number; label: string; box?: Rect };
export type Picture = { type: "image"; data: string; mimeType: string };
export const picture = async (file: string): Promise<Picture> => ({ type: "image", data: (await readFile(file)).toString("base64"), mimeType: "image/jpeg" });

async function scratch<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const root = join(home(), "cache");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "look-"));
  try { return await work(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
/** Reads left to right, top to bottom. All frames share one shape. */
export const sheet = (frames: Frame[], size: { width: number; height: number }, signal?: AbortSignal) => scratch(async (dir) => {
  const tall = size.height > size.width, o = signal ? { signal } : {}, n = frames.length;
  const columns = Math.min(n, tall ? 5 : n < 5 ? 2 : 3), w = Math.min(n === 1 ? (tall ? 540 : 960) : tall ? 288 : 480, size.width), width = Math.round(w / 2) * 2, height = Math.round(w * size.height / size.width / 2) * 2;
  const one = async (f: Frame, i: number) => {
    const b = f.box, label = f.label.replace(/[^\w .+-]/g, "");
    const draw = [`scale=${width}:${height}`, "setsar=1", ...(b ? [`drawbox=x=${Math.round(b.x * width)}:y=${Math.round(b.y * height)}:w=${Math.round(b.w * width)}:h=${Math.round(b.h * height)}:color=red:t=3`] : []), "format=rgb24", `drawtext=${FONT ? `fontfile='${FONT}':` : ""}text='${label}':fontsize=22:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=5:x=6:y=6`];
    const out = join(dir, `${String(i).padStart(3, "0")}.png`);
    for (const back of f.t === undefined ? [0] : [0, 0.15, 0.6]) {
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...(f.t === undefined ? [] : ["-ss", String(Math.max(0, f.t - back))]), ...SAFE_INPUT, "-i", f.file, "-frames:v", "1", "-vf", draw.join(","), out], o);
      if (existsSync(out)) return;
    }
    throw new Error(`No picture at ${f.t}s.`);
  };
  for (let i = 0; i < n; i += 3) await Promise.all(frames.slice(i, i + 3).map((f, k) => one(f, i + k)));
  const file = join(dir, "sheet.jpg");
  await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-i", join(dir, "%03d.png"), "-vf", `tile=${columns}x${Math.ceil(n / columns)}:padding=4:color=0x606060`, "-frames:v", "1", "-q:v", "4", file], o);
  return picture(file);
});

/** A scene over a plain backdrop at its entrance, hold and exit, so its author can see it. */
export const scenePreview = (id: string, o: { style: string; format: string; props?: Record<string, unknown> }, signal?: AbortSignal) => scratch(async (dir) => {
  const [scene, style, format] = await Promise.all([loadScene(id), loadStyle(o.style), loadFormat(o.format)]), { fps, width, height } = format;
  const props = resolveProps(scene, o.props ?? {}), total = Math.max(3, Math.round(scene.duration * fps)), input = sceneInput(style, sceneFormat(format, format), props, scene.duration);
  const at = [Math.min(4, total - 1), Math.floor(total / 2), Math.max(0, total - 5)], scale = 0.5;
  const { captured } = await captureAll(at.map((from) => ({ scene, style, input, images: {}, imageKey: "", scale, from, to: from + 1 })), join(dir, "frames"), signal ? { signal } : {});
  const frames: Frame[] = [];
  for (const [i, c] of captured.entries()) {
    const file = join(dir, `${i}.png`), shot = c.runs.find((r) => r.file)?.file;
    await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", `gradients=s=${width * scale}x${height * scale}:c0=0x5b6470:c1=0x2b3038:n=2:d=1`, ...(shot ? ["-i", join(c.dir, shot), "-filter_complex", `[0][1]overlay=${c.x}:${c.y}`] : []), "-frames:v", "1", file], signal ? { signal } : {});
    frames.push({ file, label: `${(at[i]! / fps).toFixed(1)}s` });
  }
  return { image: await sheet(frames, format, signal), warnings: [...new Set(captured.flatMap((c) => c.warnings))] };
});
