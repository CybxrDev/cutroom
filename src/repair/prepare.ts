import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { FFMPEG } from "../core/ffmpeg.ts";
import { renderCacheDir } from "../core/paths.ts";
import type { Media } from "../core/schema.ts";
import { readJson, serialize, writeJson } from "../core/store.ts";
import { worker } from "../analyze/index.ts";
import { pictureFilter } from "./picture.ts";
import { planSteady } from "./steady.ts";
import type { Move, Strength } from "./steady.ts";

type Work = { signal?: AbortSignal; report?: (progress: number, stage?: string) => void };
export type Range = { start: number; end: number };
/**
 * A stretch of a source made ready for the renderer: a file whose first frame is source time `from`, at a constant `fps`, upright and in ordinary
 * colours. Use it wherever the source would be read between `from` and `to`; source time t is t - from in the file.
 */
export type Prepared<T> = T & { file: string; from: number; to: number; fps: number };

const Common = { file: z.string().regex(/^[\w.-]+$/), from: z.number().nonnegative(), to: z.number(), fps: z.number().positive() };
const SteadyInfo = z.object({ ...Common, zoom: z.number(), before: z.number(), after: z.number(), agree: z.number(), held: z.number() });
const CutoutInfo = z.object({ ...Common, cover: z.array(z.number()), change: z.array(z.number()), soft: z.array(z.number()), gaps: z.array(z.number()) });
export type Steady = Prepared<Omit<z.infer<typeof SteadyInfo>, keyof typeof Common>>;
export type Cutout = Prepared<Omit<z.infer<typeof CutoutInfo>, keyof typeof Common>>;

/** Frames beyond the wanted stretch, so that small trims and transitions reuse the work. */
const HANDLE = 1, MOST_SECONDS = 600, MOST_BYTES = 6e9;
const versions = { steady: 1, cutout: 2, beats: 2 };

/** One folder per source file as it is now: an edited source has another name, so nothing stale is reused. */
export async function place(projectId: string, media: Media, kind: keyof typeof versions, settings: string) {
  const info = await stat(media.path).catch(() => { throw new Error(`The file for "${media.name}" is missing: ${media.path}. Put it back or import it again.`); });
  const key = createHash("sha256").update(JSON.stringify([versions[kind], media.path, info.size, info.mtimeMs, settings])).digest("hex").slice(0, 20);
  return join(renderCacheDir(projectId), "repair", `${kind}-${key}`);
}
async function find<S extends z.ZodType<{ file: string; from: number; to: number }>>(dir: string, schema: S, r: Range): Promise<z.infer<S> | undefined> {
  for (const name of existsSync(dir) ? await readdir(dir) : []) {
    if (!/^[0-9a-f-]+\.json$/.test(name)) continue;
    const info = await readJson(join(dir, name), schema).catch(() => undefined);
    if (!info || info.from > r.start + 1e-3 || info.to < r.end - 1e-3) continue;
    const file = join(dir, info.file);
    if (!existsSync(file)) continue;
    await utimes(file, new Date(), new Date()).catch(() => {});
    return { ...info, file };
  }
  return undefined;
}
/** Every piece is touched when it is made or found again, so what a render that still runs asked for, here or in another process, is younger than this. */
const IN_USE_MS = 4 * 3600_000;
/** Oldest pieces go first once a project's prepared pictures pass a few GB. Only files made here are ever removed, and none that a running render may need. */
export async function prune(root: string) {
  if (!(await lstat(root)).isDirectory()) return;
  const files = await Promise.all((await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && /^[0-9a-f-]{36}(\.partial)?\.(mp4|mkv)$/.test(e.name))
    .map(async (e) => { const path = join(e.parentPath, e.name), s = await stat(path); return { path, size: s.size, at: s.mtimeMs }; }));
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) { if (total <= MOST_BYTES || Date.now() - f.at < IN_USE_MS) break; await rm(f.path, { force: true }); total -= f.size; }
}

/** The stretch in whole source frames, with handles. `seek` sits a quarter frame early so rounding cannot skip the first one. */
function frames(media: Media, r: Range, handle = HANDLE) {
  if (media.kind !== "video") throw new Error(`"${media.name}" is not a video.`);
  if (!(r.end > r.start && r.start >= 0 && r.start < media.duration)) throw new Error(`Choose a stretch inside 0 to ${media.duration.toFixed(1)}s.`);
  if (r.end - r.start > MOST_SECONDS) throw new Error(`Choose at most ${MOST_SECONDS} seconds at a time: only the part an edit uses needs this.`);
  // Phones write 29.98 or 59.94 for a variable rate; a whole or NTSC rate keeps times exact.
  const raw = Math.min(60, media.fps ?? 30), whole = Math.round(raw), ntsc = whole * 1000 / 1001, rate = Math.abs(raw - ntsc) < 0.004 ? ntsc : Math.abs(raw - whole) < 0.3 ? whole : raw;
  const first = Math.max(0, Math.floor((r.start - handle) * rate)), last = Math.min(Math.ceil((r.end + handle) * rate), Math.floor(media.duration * rate));
  return { rate, text: rate === ntsc ? `${whole * 1000}/1001` : String(rate), first, count: Math.max(1, last - first), from: first / rate, to: last / rate, seek: Math.max(0, first - 0.25) / rate };
}
const sized = (media: Media, long: number) => { const k = Math.min(1, long / Math.max(media.width!, media.height!)); return { w: Math.round(media.width! * k / 2) * 2, h: Math.round(media.height! * k / 2) * 2 }; };
// Nearly lossless, and quick to seek in.
const ENCODE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "13", "-g", "15", "-movflags", "+faststart"];

/** How the camera moves, one entry per frame. Light: about a tenth of real time on the preview copy. */
export async function measureMotion(media: Media, source: string, r: Range, o: Work & { handle?: number } = {}) {
  const f = frames(media, r, o.handle), { w, h } = sized(media, 640);
  const { frames: moves } = await worker<{ frames: Move[] }>("motion", [FFMPEG, source, String(f.seek), String(f.count), f.text, String(w), String(h), pictureFilter(media, source, w, h, "area")], { signal: o.signal, onProgress: (p) => o.report?.(p, "Following the camera") });
  return { moves, ...f };
}

/** The steadied picture if it was made before, without doing any work. */
export async function steadyReady(projectId: string, media: Media, r: Range, strength: Strength): Promise<Steady | undefined> {
  return find(await place(projectId, media, "steady", strength), SteadyInfo, { start: r.start, end: Math.min(r.end, frames(media, r).to) });
}
/** Heavy: run it inside a job. Reused for any stretch it already covers. `shots`: times where a new shot begins. */
export async function steadyPicture(projectId: string, media: Media, r: Range, o: Work & { strength?: Strength; shots?: number[] } = {}): Promise<Steady> {
  const strength = o.strength ?? "normal", dir = await place(projectId, media, "steady", strength);
  return serialize(`repair:${dir}`, async () => {
    const old = await find(dir, SteadyInfo, { start: r.start, end: Math.min(r.end, frames(media, r).to) });
    if (old) return old;
    const m = await measureMotion(media, media.path, r, { signal: o.signal, report: (p, s) => o.report?.(p * 0.4, s) });
    const { w, h } = sized(media, 1920), plan = planSteady(m.moves, m.rate, w, h, strength, (o.shots ?? []).map((t) => Math.round(t * m.rate) - m.first));
    await mkdir(dir, { recursive: true });
    const id = randomUUID(), temporary = join(dir, `${id}.partial.mp4`), todo = join(dir, `${id}.plan`);
    try {
      await writeFile(todo, JSON.stringify({ start: m.seek, fps: m.text, w, h, filter: pictureFilter(media, media.path, w, h), encode: ENCODE, matrices: plan.matrices }));
      const { frames: done } = await worker<{ frames: number }>("warp", [FFMPEG, media.path, todo, temporary], { signal: o.signal, onProgress: (p) => o.report?.(0.4 + p * 0.6, "Steadying the picture") });
      await rename(temporary, join(dir, `${id}.mp4`));
      const { matrices: _, ...numbers } = plan, info = { file: `${id}.mp4`, from: m.from, to: m.from + done / m.rate, fps: m.rate, ...numbers };
      await writeJson(join(dir, `${id}.json`), info);
      await prune(join(dir, ".."));
      return { ...info, file: join(dir, info.file) };
    } finally { await rm(temporary, { force: true }); await rm(todo, { force: true }); }
  });
}

/**
 * Heavy: run it inside a job. A grey video, white where a person is. "quick" is for text behind someone, where the background stays and
 * edges are forgiven; "fine" for a new background. `steady` cuts out the steadied picture instead of the source.
 */
export async function cutoutPeople(projectId: string, media: Media, r: Range, o: Work & { quality?: "quick" | "fine"; steady?: Steady | undefined; /** Seconds added at each end. */ handle?: number } = {}): Promise<Cutout> {
  const quality = o.quality ?? "quick", dir = await place(projectId, media, "cutout", `${quality} ${o.steady?.file ?? ""}`);
  return serialize(`repair:${dir}`, async () => {
    const f = frames(media, r, o.handle ?? 0.5), old = await find(dir, CutoutInfo, { start: r.start, end: Math.min(r.end, f.to) });
    if (old) return old;
    const shift = o.steady?.from ?? 0, source = o.steady?.file ?? media.path, { w, h } = sized(media, quality === "fine" ? 1920 : 1280), id = randomUUID(), temporary = join(dir, `${id}.partial.mkv`);
    const filter = o.steady ? pictureFilter({ ...media, hdr: false }, source, w, h) : pictureFilter(media, source, w, h);
    await mkdir(dir, { recursive: true });
    try {
      const made = await worker<{ frames: number; cover: number[]; change: number[]; soft: number[]; gaps: number[] }>("people", [FFMPEG, source, String(Math.max(0, f.seek - shift)), String(f.count), f.text, String(w), String(h), filter, quality, temporary],
        { signal: o.signal, onProgress: (p) => o.report?.(p, "Cutting out the person") });
      await rename(temporary, join(dir, `${id}.mkv`));
      const { frames: done, ...numbers } = made, info = { file: `${id}.mkv`, from: f.from, to: f.from + done / f.rate, fps: f.rate, ...numbers };
      await writeJson(join(dir, `${id}.json`), info);
      await prune(join(dir, ".."));
      return { ...info, file: join(dir, info.file) };
    } finally { await rm(temporary, { force: true }); }
  });
}
