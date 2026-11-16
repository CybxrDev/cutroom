import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { FFMPEG } from "../core/ffmpeg.ts";
import { analysisDir } from "../core/paths.ts";
import type { Media } from "../core/schema.ts";
import { Transcript } from "../core/schema.ts";
import { getMedia, getTranscript, readJson, serialize, updateProject, writeJson } from "../core/store.ts";
import { follow } from "./faces.ts";
import { findHighlights } from "./highlights.ts";
import { makeSheet, sheetTimes } from "./sheet.ts";
import { extended, outdatedMark, refresh } from "./import.ts";
import { groupTakes, markFillers, toPhrases } from "./text.ts";
import type { RawWord } from "./text.ts";
import { Analysis } from "./types.ts";
import type { AnalyzeOptions, AnalyzeResult, ContactSheet, FaceTrack } from "./types.ts";
import { extractSound, makeProxy, scaled, tracksOf } from "./video.ts";
import { worker } from "./worker.ts";
export { importMedia, ownNarration, probe, refresh } from "./import.ts";
export { setupWorker, worker } from "./worker.ts";
export type { Analysis, AnalyzeOptions, AnalyzeResult, ContactSheet, FaceSample, FaceTrack } from "./types.ts";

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

const open = async (projectId: string, mediaId: string) => ({ media: await refresh(projectId, mediaId), dir: analysisDir(projectId, mediaId) });
/** True while the transcript was made from an earlier state of the file. analyzeMedia replaces it. */
export const isOutdated = (projectId: string, mediaId: string) => existsSync(outdatedMark(projectId, mediaId));
/** A cached JSON part, made when missing or unreadable. */
async function part<S extends z.ZodType>(file: string, schema: S, make: () => Promise<z.infer<S>>): Promise<z.infer<S>> {
  const old = await readJson(file, schema).catch(() => undefined);
  if (old !== undefined) return old;
  const made = schema.parse(await make());
  await writeJson(file, made);
  return made;
}

const soundFile = (dir: string, track: number) => join(dir, track === 0 ? "sound.json" : `sound-${track}.json`);
type Heard = Pick<z.infer<typeof Sound>, "speech" | "loudness"> & { title?: string | undefined };
/**
 * Tracks with speech, likeliest voice first: one named as a microphone, then the most speech, and one named as game or music last. Recorders often add a
 * track that mixes everything, so among near equals the one quietest between words wins.
 */
export function rankVoices(heard: Map<number, Heard>): number[] {
  const left = [...heard].map(([track, h]) => {
    const spoken = h.speech.reduce((n, [a, b]) => n + b - a, 0), quiet = h.loudness.filter((_, i) => !h.speech.some(([a, b]) => i / 10 >= a && i / 10 < b)).sort((a, b) => a - b);
    return { track, spoken, between: quiet[quiet.length >> 1] ?? 0, tier: /\bmic|voice|vocal|comment/i.test(h.title ?? "") ? 0 : /\b(game|desktop|system|music|browser|alerts?|sfx|sounds?)\b/i.test(h.title ?? "") ? 2 : 1 };
  }).filter((t) => t.spoken > 0);
  const order: number[] = [];
  while (left.length) {
    const tier = Math.min(...left.map((t) => t.tier)), pool = left.filter((t) => t.tier === tier), most = Math.max(...pool.map((t) => t.spoken));
    const best = pool.filter((t) => t.spoken >= 0.8 * most).sort((a, b) => a.between - b.between || a.track - b.track)[0]!;
    order.push(best.track); left.splice(left.indexOf(best), 1);
  }
  return order;
}

/** Real speech fills its time with words the recognizer is fairly sure of. */
const convincing = (t: Transcript, s: z.infer<typeof Sound>) => t.words.length >= 0.6 * s.speech.reduce((n, [a, b]) => n + b - a, 0)
  && t.words.reduce((n, w) => n + (w.confidence ?? 1), 0) > 0.5 * t.words.length;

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

    let sound: z.infer<typeof Sound> = { speech: [], silences: [], loudness: [] }, transcript: Transcript | undefined, voice: number | undefined, loudness: number[] = [];
    if (media.hasAudio) try {
      const tracks = tracksOf(media);
      let extracted: number | undefined;
      const listen = async (track: number) => {
        if (extracted !== track) { await extractSound(media, track, pcm, signal); extracted = track; }
      };
      const transcribe = async (track: number, from: z.infer<typeof Sound>): Promise<Transcript> => {
        // The transcript belongs to one track: another choice makes it, and everything built on it, stale.
        const used = join(dir, "voice.json");
        if ((await readJson(used, z.number()).catch(() => undefined) ?? 0) !== track) {
          await writeJson(outdatedMark(projectId, mediaId), { track });
          await rm(join(dir, "analysis.json"), { force: true });
          await writeJson(used, track);
        }
        const old = await getTranscript(projectId, mediaId).catch(() => undefined);
        // A narration's words come from its script and are exact, so listening to it again can only make them worse.
        if (old && !isOutdated(projectId, mediaId) && (!wanted || old.model === wanted || existsSync(join(dir, "narration.json")))) return old;
        const model = wanted ?? MODELS.turbo!, onProgress = stage(0.3, 0.97, "Transcribing");
        if (from.speech.length) await listen(track);
        const said = from.speech.length ? await worker<{ language: string; words: RawWord[] }>("transcribe", [pcm, soundFile(dir, track), model], { signal, onProgress }) : { language: "und", words: [] };
        const words = markFillers(said.words);
        const made = Transcript.parse({ mediaId, language: said.language, model, words, phrases: groupTakes(toPhrases(words), words) });
        await writeJson(join(dir, "transcript.json"), made);
        await rm(outdatedMark(projectId, mediaId), { force: true });
        return made;
      };
      const heard = new Map<number, z.infer<typeof Sound>>();
      for (const [i, track] of tracks.entries()) heard.set(track, await part(soundFile(dir, track), Sound, async () => {
        const onProgress = stage(0.25 + (0.05 * i) / tracks.length, 0.25 + (0.05 * (i + 1)) / tracks.length, "Finding speech and silence");
        await listen(track);
        return worker("audio", [pcm], { signal, onProgress });
      }));
      if (media.voiceTrack !== undefined && !heard.has(media.voiceTrack)) throw new Error(`"${media.name}" has no usable audio track ${media.voiceTrack}. Set voiceTrack to one of: ${tracks.join(", ")}.`);
      // Every track is heard in the edit, so a loud moment on any of them counts.
      for (const h of heard.values()) h.loudness.forEach((v, i) => { loudness[i] = Math.max(loudness[i] ?? -70, v); });
      const titled = new Map([...heard].map(([t, h]) => [t, { ...h, title: media.audioTracks?.find((x) => x.index === t)?.title }]));
      // A finished run that found no words on any track keeps its answer.
      const settled = media.voiceTrack ?? (await readJson(join(dir, "analysis.json"), Analysis).catch(() => undefined))?.voiceTrack;
      const ranked = settled !== undefined && heard.has(settled) ? [settled] : rankVoices(titled), candidates = ranked.length ? ranked : [tracks[0]!];
      // Game sound can pass for a voice, but its "transcript" is a few stray words: then try the next track.
      let first: Transcript | undefined, sure = false;
      for (const track of candidates) {
        voice = track; sound = heard.get(track)!;
        transcript = await transcribe(track, sound);
        first ??= transcript;
        if (sure = convincing(transcript, sound)) break;
      }
      if (!sure && voice !== candidates[0]) {
        voice = candidates[0]!; sound = heard.get(voice)!; transcript = first!;
        await writeJson(join(dir, "voice.json"), voice);
        await writeJson(join(dir, "transcript.json"), transcript);
      }
      if (tracks.length > 1 && media.voiceTrack === undefined && sure) {
        const found = media.voiceTrack = voice!;
        await updateProject(projectId, (p) => { getMedia(p, mediaId).voiceTrack ??= found; });
      }
      if (!transcript!.words.length) warnings.push(sound.speech.length ? "Voice was detected but no words could be made out." : "No speech found, so there is no transcript. Use contactSheet and highlights to choose moments.");
    } finally { await rm(pcm, { force: true }); }
    else if (video) warnings.push("This video has no sound.");

    signal?.throwIfAborted();
    const best = findHighlights(media.duration, loudness, picture.motion, picture.shots);
    const spoken = sound.speech.reduce((n, [from, to]) => n + to - from, 0) / (media.duration || 1);
    // Both checked by eye against random windows: narrated footage was no better than chance, silent gameplay was.
    if (best.windows.length && spoken > 0.5) warnings.push("Someone speaks through most of this, so highlights mostly mark stressed words and are no better than random picks. Choose by transcript and contactSheet instead.");
    else if (best.windows.length && !best.heard) warnings.push("The sound has no peaks, so highlights are ranked by picture movement alone. They tend to catch falls, jumps and scene changes but miss other moments: also look at contactSheet over the whole file.");
    const analysis: Analysis = {
      mediaId, duration: media.duration, ...(video && { proxy }),
      silences: sound.silences.map(range), speech: sound.speech.map(range), shots: picture.shots,
      highlights: best.windows, ...(voice !== undefined && { voiceTrack: voice }), warnings,
    };
    await writeJson(join(dir, "analysis.json"), analysis);
    o.report?.(1, "Done");
    return { media, analysis, ...(transcript && { transcript }) };
  });
}

/**
 * For sound Cutroom made itself, whose words are known. `write` puts the new file in place; what was in it before must stay where it was, so that
 * word ids and earlier edits keep their meaning. Then the transcript given here is the file's transcript, and nothing is left to analyze.
 */
export async function writeSpoken(projectId: string, mediaId: string, write: (file: string) => Promise<void>, transcript: Transcript): Promise<Media> {
  const dir = analysisDir(projectId, mediaId), speech = transcript.phrases.map((p): [number, number] => [p.start, p.end]).sort((a, b) => a[0] - b[0]);
  return serialize(`analyze:${projectId}/${mediaId}`, () => extended(projectId, mediaId, write, async (media) => {
    const silences = [0, ...speech.map(([, end]) => end)].map((end, i): [number, number] => [end, speech[i]?.[0] ?? media.duration]).filter(([a, b]) => b - a >= 0.3);
    await writeJson(soundFile(dir, 0), Sound.parse({ speech, silences, loudness: [] }));
    await writeJson(join(dir, "transcript.json"), Transcript.parse(transcript));
    await writeJson(join(dir, "analysis.json"), Analysis.parse({ mediaId, duration: media.duration, silences: silences.map(range), speech: speech.map(range), shots: [], highlights: [], warnings: [] }));
  }));
}

/** Cached result, or undefined when analyzeMedia has not finished or another voiceTrack was chosen since. */
export const getAnalysis = async (projectId: string, mediaId: string): Promise<Analysis | undefined> => {
  const { media, dir } = await open(projectId, mediaId);
  const done = await readJson(join(dir, "analysis.json"), Analysis).catch(() => undefined);
  return done && media.voiceTrack !== undefined && done.voiceTrack !== media.voiceTrack ? undefined : done;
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
