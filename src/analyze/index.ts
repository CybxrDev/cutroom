import { existsSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { FFMPEG } from "../core/ffmpeg.ts";
import { analysisDir } from "../core/paths.ts";
import type { Media } from "../core/schema.ts";
import { Transcript } from "../core/schema.ts";
import { getMedia, getProject, getTranscript, readJson, serialize, writeJson } from "../core/store.ts";
import { follow } from "./faces.ts";
import { findHighlights } from "./highlights.ts";
import { makeSheet, sheetTimes } from "./sheet.ts";
import { groupTakes, markFillers, toPhrases } from "./text.ts";
import type { RawWord } from "./text.ts";
import { Analysis } from "./types.ts";
import type { AnalyzeOptions, AnalyzeResult, ContactSheet, FaceTrack } from "./types.ts";
import { extractSound, makeProxy, scaled } from "./video.ts";
import { worker } from "./worker.ts";
export { importMedia, probe } from "./import.ts";
export { setupWorker } from "./worker.ts";
export type { Analysis, AnalyzeOptions, AnalyzeResult, ContactSheet, FaceSample, FaceTrack } from "./types.ts";

/** Raise when results of earlier versions should be redone. */
const CACHE = 1;
const Stamp = z.object({ cache: z.number(), size: z.number(), modified: z.number() });
const Pairs = z.array(z.tuple([z.number(), z.number()]));
const Sound = z.object({ speech: Pairs, silences: Pairs, loudness: z.array(z.number()) });
const Picture = z.object({ shots: z.array(z.number()), motion: z.array(z.number()) });
const Faces = z.object({ frames: z.array(z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]))) });
const range = ([start, end]: [number, number]) => ({ start, end });

const MODELS: Record<string, string> = { turbo: "mlx-community/whisper-large-v3-turbo", small: "mlx-community/whisper-small-mlx" };
function modelRepo(model: string): string {
  const repo = MODELS[model] ?? model;
  if (!/^mlx-community\/[\w.-]+$/.test(repo)) throw new Error(`Unknown speech model "${model}". Use "turbo" (accurate), "small" (faster) or an mlx-community/whisper repo id.`);
  return repo;
}

/** Finds the media and drops cached results when its file has changed since they were made. */
async function open(projectId: string, mediaId: string) {
  const media = getMedia(await getProject(projectId), mediaId), dir = analysisDir(projectId, mediaId);
  const s = await stat(media.path).catch(() => { throw new Error(`"${media.path}" is missing. Put the file back, or import it from its new place.`); });
  const now = { cache: CACHE, size: s.size, modified: s.mtimeMs }, file = join(dir, "source.json");
  await serialize(`stamp:${projectId}/${mediaId}`, async () => {
    const old = await readJson(file, Stamp).catch(() => undefined);
    if (old && old.cache === now.cache && old.size === now.size && old.modified === now.modified) return;
    await rm(dir, { recursive: true, force: true });
    await writeJson(file, now);
  });
  return { media, dir };
}
/** A cached JSON part, made when missing or unreadable. */
async function part<S extends z.ZodType>(file: string, schema: S, make: () => Promise<z.infer<S>>): Promise<z.infer<S>> {
  const old = await readJson(file, schema).catch(() => undefined);
  if (old !== undefined) return old;
  const made = schema.parse(await make());
  await writeJson(file, made);
  return made;
}

/** Heavy: run it inside a job. Every part is cached, so a rerun does no work and an interrupted run continues. */
export async function analyzeMedia(projectId: string, mediaId: string, o: AnalyzeOptions = {}): Promise<AnalyzeResult> {
  const wanted = o.model === undefined ? undefined : modelRepo(o.model);
  const { media, dir } = await open(projectId, mediaId);
  return serialize(`analyze:${projectId}/${mediaId}`, async () => {
    const { signal } = o, warnings: string[] = [];
    const video = media.kind === "video", proxy = join(dir, "proxy.mp4"), pcm = join(dir, "sound.s16");
    // Shares of the bar follow measured cost: transcription dominates.
    const stage = (from: number, to: number, name: string) => { signal?.throwIfAborted(); o.report?.(from, name); return (f: number) => o.report?.(from + (to - from) * f, name); };

    let picture: z.infer<typeof Picture> = { shots: [], motion: [] };
    if (video) {
      if (!existsSync(proxy)) await rm(join(dir, "picture.json"), { force: true });
      picture = await part(join(dir, "picture.json"), Picture, () => makeProxy(media, proxy, { signal, onProgress: stage(0, 0.25, "Making a preview copy") }));
    }

    let sound: z.infer<typeof Sound> = { speech: [], silences: [], loudness: [] }, transcript: Transcript | undefined;
    if (media.hasAudio) try {
      const listen = async () => { if (!existsSync(pcm)) await extractSound(media, pcm, signal); };
      sound = await part(join(dir, "sound.json"), Sound, async () => {
        const onProgress = stage(0.25, 0.3, "Finding speech and silence");
        await listen();
        return worker("audio", [pcm], { signal, onProgress });
      });
      transcript = await getTranscript(projectId, mediaId).catch(() => undefined);
      if (!transcript || (wanted && transcript.model !== wanted)) {
        const model = wanted ?? MODELS.turbo!, onProgress = stage(0.3, 0.97, "Transcribing");
        if (sound.speech.length) await listen();
        const heard = sound.speech.length ? await worker<{ language: string; words: RawWord[] }>("transcribe", [pcm, join(dir, "sound.json"), model], { signal, onProgress }) : { language: "und", words: [] };
        const words = markFillers(heard.words);
        transcript = Transcript.parse({ mediaId, language: heard.language, model, words, phrases: groupTakes(toPhrases(words), words) });
        await writeJson(join(dir, "transcript.json"), transcript);
      }
      if (!transcript.words.length) warnings.push(sound.speech.length ? "Voice was detected but no words could be made out." : "No speech found, so there is no transcript. Use contactSheet and highlights to choose moments.");
    } finally { await rm(pcm, { force: true }); }
    else if (video) warnings.push("This video has no sound.");

    signal?.throwIfAborted();
    const analysis: Analysis = {
      mediaId, duration: media.duration, ...(video && { proxy }),
      silences: sound.silences.map(range), speech: sound.speech.map(range), shots: picture.shots,
      highlights: findHighlights(media.duration, sound.loudness, picture.motion, picture.shots), warnings,
    };
    await writeJson(join(dir, "analysis.json"), analysis);
    o.report?.(1, "Done");
    return { media, analysis, ...(transcript && { transcript }) };
  });
}

/** Cached result, or undefined when analyzeMedia has not finished. */
export const getAnalysis = async (projectId: string, mediaId: string): Promise<Analysis | undefined> => {
  const { dir } = await open(projectId, mediaId);
  return readJson(join(dir, "analysis.json"), Analysis).catch(() => undefined);
};
/** Path of the finished proxy, or undefined. */
export async function getProxy(projectId: string, mediaId: string): Promise<string | undefined> {
  const { dir } = await open(projectId, mediaId), file = join(dir, "proxy.mp4");
  return existsSync(file) ? file : undefined;
}

/** A JPEG grid of frames, each labelled with its source time in seconds. Default: 12 frames over the whole file. */
export async function contactSheet(projectId: string, mediaId: string, o: { start?: number; end?: number; count?: number; signal?: AbortSignal } = {}): Promise<ContactSheet> {
  const { media, dir } = await open(projectId, mediaId);
  if (media.kind === "audio") throw new Error(`"${media.name}" has no picture. Read its transcript instead.`);
  const start = Math.max(0, o.start ?? 0), end = Math.min(media.duration, o.end ?? media.duration), count = media.kind === "image" ? 1 : o.count ?? 12;
  if (!Number.isInteger(count) || count < 1 || count > 48) throw new Error("count must be a whole number from 1 to 48.");
  if (media.kind === "video" && !(end > start)) throw new Error(`Choose start and end inside 0 to ${media.duration.toFixed(1)}s, with end after start.`);
  const times = media.kind === "image" ? [0] : sheetTimes(start, end, count);
  const sheets = join(dir, "sheets"), file = join(sheets, `${start.toFixed(2)}-${end.toFixed(2)}-${count}.jpg`);
  await mkdir(sheets, { recursive: true });
  if (existsSync(file)) { const columns = Math.min(count, media.height! > media.width! ? 6 : 4); return { file, times, columns, rows: Math.ceil(count / columns) }; }
  return makeSheet(media, (await getProxy(projectId, mediaId)) ?? media.path, sheets, file, times, o.signal);
}

const FACE_STEP = 0.2, CHUNK = 60;
/** Works without analyzeMedia (uses the proxy when there is one). Cached per minute of footage, so ask only for the range you need. */
export async function faceTrack(projectId: string, mediaId: string, o: { start?: number; end?: number; signal?: AbortSignal } = {}): Promise<FaceTrack> {
  const { media, dir } = await open(projectId, mediaId);
  if (media.kind !== "video") return { mediaId, step: FACE_STEP, samples: [], cuts: [] };
  const start = Math.max(0, o.start ?? 0), end = Math.min(media.duration, o.end ?? media.duration);
  if (!(end > start)) return { mediaId, step: FACE_STEP, samples: [], cuts: [] };
  const source = (await getProxy(projectId, mediaId)) ?? media.path;
  const small = scaled(media, 240);
  const first = Math.floor(start / CHUNK), frames: z.infer<typeof Faces>["frames"] = [];
  for (let c = first; c * CHUNK < end; c++) {
    const file = join(dir, "faces", `${c}.json`), length = Math.min(CHUNK, media.duration - c * CHUNK);
    const chunk = await serialize(`faces:${projectId}/${mediaId}/${c}`, () => part(file, Faces, () =>
      worker("faces", [FFMPEG, source, String(c * CHUNK), String(length), String(1 / FACE_STEP), String(small.w), String(small.h)], { signal: o.signal })));
    // Exactly one entry per step, so later chunks stay in place whatever rounding ffmpeg did.
    for (let i = 0, n = Math.round(length / FACE_STEP); i < n; i++) frames.push(chunk.frames[i] ?? []);
  }
  const shots = (await readJson(join(dir, "picture.json"), Picture).catch(() => undefined))?.shots ?? [];
  const track = follow(mediaId, frames, first * CHUNK, FACE_STEP, shots);
  // One sample beyond each end lets the caller interpolate.
  return { ...track, samples: track.samples.filter((s) => s.t >= start - FACE_STEP && s.t <= end + FACE_STEP), cuts: track.cuts.filter((t) => t > start && t < end) };
}
