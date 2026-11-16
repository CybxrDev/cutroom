/** Turns a script into narration media whose transcript is the script itself, with the time of every word. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { importMedia, ownNarration, worker, writeSpoken } from "../analyze/index.ts";
import { ffmpeg, run } from "../core/ffmpeg.ts";
import { analysisDir, assetsDir } from "../core/paths.ts";
import type { Media, Transcript, Word } from "../core/schema.ts";
import { getMedia, getProject, getTranscript, readJson, serialize, updateProject, writeJson } from "../core/store.ts";
import { pairLines } from "./lines.ts";
import { readLine } from "./script.ts";
import { find, pairUp, tokens } from "./words.ts";

/** The better voices of Kokoro-82M by its authors' own grades, best first. All 28 English ones work. */
export const VOICES: Record<string, string> = {
  af_heart: "woman, American, warm", af_bella: "woman, American, lively", bf_emma: "woman, British", af_nicole: "woman, American, whispering, slow",
  am_michael: "man, American, calm", am_fenrir: "man, American, deep", am_puck: "man, American, quick", bm_george: "man, British", bm_fable: "man, British", af_kore: "woman, American", af_sarah: "woman, American",
};
const OTHERS = "af_alloy af_aoede af_jessica af_nova af_river af_sky am_adam am_echo am_eric am_liam am_onyx am_santa bf_alice bf_isabella bf_lily bm_daniel bm_lewis".split(" ");

const RATE = 24000, BYTES = 2, GAP = 0.4, HEADER = 44, MOST_LINES = 400, LONGEST = 1200;
const State = z.object({
  voice: z.string(), speed: z.number(), say: z.record(z.string(), z.string()),
  /** The script as it stands, with the phrase that says each line. */
  lines: z.array(z.object({ text: z.string(), phrase: z.string() })),
  /** Everything voiced so far. Nothing is ever taken out of the file, so older versions of an edit go on working. */
  voiced: z.array(z.object({ key: z.string(), phrase: z.string() })),
  /** For a phrase that was reworded, the one that took its place. */
  became: z.record(z.string(), z.string()).optional(),
});
type State = z.infer<typeof State>;
const stateFile = (p: string, m: string) => join(analysisDir(p, m), "narration.json");

const Spoken = z.object({ lines: z.array(z.object({ start: z.number(), end: z.number(), words: z.array(z.tuple([z.number(), z.number()]).nullable()) })) });
type Spoken = z.infer<typeof Spoken>;
type Voiced = { sound: Buffer; spoken: Spoken; language: string };
type Voicing = { voice: string; speed: number; say: Record<string, string> };
/** A line to voice, with its number in the script. */
type Line = { text: string; n: number };

export type NarrateOptions = Partial<Voicing> & { /** The whole script, one entry per line. */ script?: string[]; /** An existing narration to change. */ narration?: string; /** New text by line number, from 1. An empty text takes the line out. */ lines?: Record<string, string>; signal?: AbortSignal; report?: (progress: number, stage?: string) => void };
export type Narrated = {
  media: Media; voice: string; lines: { text: string; phrase: string; start: number; end: number; fresh: boolean }[];
  /** Lines whose sound is new, and the phrase that said them before. */
  replaced: { line: number; before: string; now: string }[];
  /** Lines, from 1, that are new in the script and replace nothing. */
  added: number[];
  /** Phrases that no line uses any more and nothing replaces. */
  dropped: string[];
  /** Every phrase voiced at any time that the script does not have now, with the phrase that says its line today. Without one, the line was taken out. */
  past: { phrase: string; now?: string }[];
};

const plain = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
/** What decides how a line sounds. A pronunciation only counts for lines that have its word. */
const keyOf = (text: string, v: Voicing) => JSON.stringify([text, v.voice, v.speed, Object.entries(v.say).filter(([w]) => text.split(" ").some((x) => plain(x).replace(/'s$/, "") === plain(w))).sort()]);

async function systemVoice(voice: string): Promise<string> {
  const name = voice.replace(/^say:?/, "").trim();
  if (process.platform !== "darwin") throw new Error('Voices that start with "say" are those of macOS. Use one of Kokoro\'s, such as af_heart.');
  const known = [...(await run("/usr/bin/say", ["-v", "?"])).stdout.toString().matchAll(/^(.+?)\s+([a-z]{2,3}_\w+)\s+#/gm)].map((m) => ({ name: m[1]!.trim(), language: m[2]! }));
  if (!name) return "";
  const hit = known.find((v) => v.name.toLowerCase() === name.toLowerCase()) ?? known.find((v) => v.name.toLowerCase().startsWith(name.toLowerCase()));
  if (!hit) throw new Error(`This Mac has no voice "${name}". It has: ${known.filter((v) => !v.name.includes("(")).slice(0, 45).map((v) => `${v.name} [${v.language}]`).join(", ")}, among others.`);
  return hit.name;
}
async function checkVoice(voice: string, lines: string[]): Promise<string> {
  if (/^say(:|$)/.test(voice)) { const name = await systemVoice(voice); return name ? `say:${name}` : "say"; }
  const ids = [...Object.keys(VOICES), ...OTHERS], v = voice.toLowerCase().trim().replace(/[\s-]+/g, "_"), id = ids.includes(v) ? v : ids.find((x) => x.split("_")[1] === v);
  if (!id) throw new Error(`There is no voice "${voice}". Voices: ${Object.entries(VOICES).map(([k, d]) => `${k} (${d})`).join(", ")}. Or a voice of this Mac: "say:" and its name.`);
  const text = lines.join(""), foreign = text.replace(/[\p{Script=Latin}\P{L}]/gu, "").length;
  if (foreign > 0.1 * text.replace(/\P{L}/gu, "").length) throw new Error(`The voice ${id} speaks English only. For another language use a voice of this Mac, such as "say:Thomas" for French; those may not be used in published videos.`);
  return id;
}

/** Voices of macOS do not tell when they say each word, so the result is listened to like a recording, and the script laid over it. */
async function bySystem(given: Line[], v: Voicing, dir: string, o: NarrateOptions): Promise<Voiced> {
  const lines = given.map((l) => l.text), name = v.voice.replace(/^say:?/, ""), parts: Buffer[] = [], starts: number[] = [], say = new Map(Object.entries(v.say).filter(([, s]) => !s.startsWith("/")).map(([w, s]) => [plain(w), s]));
  let at = 0;
  for (const [i, line] of lines.entries()) {
    const text = join(dir, "line.txt"), wav = join(dir, "line.wav"), raw = join(dir, "line.s16");
    // "[[" starts a command of the speech program.
    await writeFile(text, line.split(" ").map((w) => say.get(plain(w)) ?? w).join(" ").replace(/\[\[|\]\]/g, " "));
    await run("/usr/bin/say", [...(name ? ["-v", name] : []), "-r", String(Math.round(180 * v.speed)), "-f", text, "-o", wav, "--file-format=WAVE", `--data-format=LEI16@${RATE}`], { ...(o.signal && { signal: o.signal }) });
    await ffmpeg(["-i", wav, "-af", "silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.06,areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.09,areverse", "-ar", String(RATE), "-ac", "1", "-f", "s16le", raw]);
    const sound = await readFile(raw);
    if (sound.length < RATE * BYTES * 0.05) throw new Error(`The voice "${name || "say"}" made no sound for line ${given[i]!.n}. Choose another voice.`);
    starts.push(at / RATE); parts.push(sound, Buffer.alloc(RATE * BYTES));
    at += sound.length / BYTES + RATE;
    o.report?.(0.05 + 0.25 * (i + 1) / lines.length, "Speaking");
  }
  const all = join(dir, "all.s16"), pcm = join(dir, "all16.s16"), heardFile = join(dir, "sound.json"), sound = Buffer.concat(parts);
  await writeFile(all, sound);
  await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", all, "-ar", "16000", "-f", "s16le", pcm]);
  await writeFile(heardFile, JSON.stringify(await worker("audio", [pcm], { signal: o.signal })));
  const { words: heard, language } = await worker<{ language: string; words: { text: string; start: number; end: number }[] }>("transcribe", [pcm, heardFile, "mlx-community/whisper-large-v3-turbo"], { signal: o.signal, onProgress: (f) => o.report?.(0.3 + 0.65 * f, "Finding when each word is said") });
  return { sound, language, spoken: { lines: lines.map((line, i) => { const start = starts[i]!, end = (starts[i + 1] ?? at / RATE) - 1; return { start, end, words: laid(line.split(" "), heard.filter((w) => w.start >= start - 0.2 && w.start < end + 0.2), start + 0.06, end - 0.09) }; }) } };
}
/** Times for written words from recognised ones. Words the recognizer missed share the time between their neighbours. */
export function laid(script: string[], heard: { text: string; start: number; end: number }[], start: number, end: number): [number, number][] {
  const line = tokens(script), said = tokens(heard.map((w) => w.text)), match = find(line, said, new Float64Array(said.length)), out: ([number, number] | undefined)[] = script.map(() => undefined);
  const share = (words: number[], from: number, to: number) => { const long = words.map((i) => script[i]!.length + 1), all = long.reduce((a, b) => a + b, 0); let t = from; words.forEach((i, k) => { const next = t + (to - from) * long[k]! / all; out[i] = [t, next]; t = next; }); };
  for (const g of match ? pairUp(script, line, heard.map((w) => w.text), said, match.pairs) : []) share(g.script, heard[g.said[0]!]!.start, heard[g.said.at(-1)!]!.end);
  for (let i = 0; i < script.length; i++) {
    if (out[i]) continue;
    let j = i;
    while (j < script.length && !out[j]) j++;
    const from = out[i - 1]?.[1] ?? start;
    share(Array.from({ length: j - i }, (_, k) => i + k), from, Math.max(from + 0.03 * (j - i), out[j]?.[0] ?? end));
  }
  return out as [number, number][];
}

async function speak(lines: Line[], v: Voicing, o: NarrateOptions): Promise<Voiced> {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-voice-"));
  try {
    if (v.voice.startsWith("say")) return await bySystem(lines, v, dir, o);
    const job = join(dir, "job.json"), out = join(dir, "voice.s16");
    await writeFile(job, JSON.stringify({ ...v, lines: lines.map((l) => l.text), numbers: lines.map((l) => l.n) }));
    o.report?.(0.02, "Loading the voice");
    const spoken = Spoken.parse(await worker("speak", [job, out], { signal: o.signal, onProgress: (f) => o.report?.(0.05 + 0.9 * f, "Speaking") }));
    return { sound: await readFile(out), spoken, language: "en" };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** The head of a WAV file: PCM, one channel, 16 bits. */
function head(bytes: number): Buffer {
  const h = Buffer.alloc(HEADER);
  h.write("RIFF", 0); h.writeUInt32LE(36 + bytes, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * BYTES, 28); h.writeUInt16LE(BYTES, 32); h.writeUInt16LE(8 * BYTES, 34); h.write("data", 36); h.writeUInt32LE(bytes, 40);
  return h;
}
/** Never overwrites a file, whoever made it. */
async function freshFile(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) { const file = join(dir, `narration-${n}.wav`), f = await open(file, "wx").catch((e: NodeJS.ErrnoException) => { if (e.code === "EEXIST") return undefined; throw e; }); if (f) { await f.close(); return file; } }
}

/** The samples of a narration, if the file still is as it was written here. */
async function samplesOf(file: string, id: string): Promise<Buffer> {
  const b = await readFile(file);
  if (b.length < HEADER || (b.length - HEADER) % BYTES !== 0 || !b.subarray(0, HEADER).equals(head(b.length - HEADER))) throw new Error(`The sound file of ${id} was changed outside Cutroom. Make a new narration.`);
  return b.subarray(HEADER);
}
/** Puts a file in place in one step. The temporary file has a name nobody can foresee and is never one that exists. */
async function replaceFile(file: string, data: Buffer) {
  const tmp = join(dirname(file), `.${randomUUID()}.tmp`), f = await open(tmp, "wx");
  try { try { await f.writeFile(data); } finally { await f.close(); } await rename(tmp, file); } catch (e) { await rm(tmp, { force: true }); throw e; }
}

/** Heavy: run it inside a job. Only lines that have not been voiced this way before are voiced. */
export async function narrate(projectId: string, o: NarrateOptions): Promise<Narrated> {
  await getProject(projectId);
  return o.narration ? serialize(`narrate:${projectId}/${o.narration}`, () => make(projectId, o)) : make(projectId, o);
}
async function make(projectId: string, o: NarrateOptions): Promise<Narrated> {
  const old = o.narration ? await readJson(stateFile(projectId, o.narration), State) : undefined, before = o.narration ? getMedia(await getProject(projectId), o.narration) : undefined;
  if (before && !old) throw new Error(`"${before.id}" is not a narration made here, so its lines cannot be voiced again. Leave out narration to make a new one.`);
  let texts = o.script ?? old?.lines.map((l) => l.text) ?? [];
  /** With changes by number it is known which line each one was. */
  let was: number[] | undefined;
  if (o.lines) {
    const changes = new Map(Object.entries(o.lines).map(([k, t]) => [Number(k), readLine(t)]));
    const bad = [...changes.keys()].find((n) => !Number.isInteger(n) || n < 1 || n > texts.length);
    if (bad !== undefined) throw new Error(`There is no line ${bad}: the script has lines 1 to ${texts.length}. To add lines, give the whole script.`);
    const mute = Object.entries(o.lines).find(([k, t]) => t.trim() && !changes.get(Number(k)));
    if (mute) throw new Error(`The new text of line ${mute[0]} has nothing to say. Text in [brackets] is a direction and is not spoken. To take the line out, give "".`);
    was = texts.flatMap((_, i) => (changes.get(i + 1) === "" ? [] : [i]));
    texts = texts.map((t, i) => changes.get(i + 1) ?? t).filter(Boolean);
  }
  if (!texts.length) throw new Error("The script has no lines to say.");
  if (texts.length > MOST_LINES) throw new Error(`The script has ${texts.length} lines. Make at most ${MOST_LINES} at a time.`);
  /** The number the caller knows a line by. */
  const number = (i: number) => (was?.[i] ?? i) + 1;
  const silent = texts.findIndex((t) => !/[\p{L}\p{N}]/u.test(t));
  if (silent >= 0) throw new Error(`Line ${number(silent)} has nothing to say. Write it in words, or leave it out.`);
  const long = texts.findIndex((t) => t.length > LONGEST);
  if (long >= 0) throw new Error(`Line ${number(long)} has ${texts[long]!.length} characters. Break it into shorter lines, one for each picture.`);
  const v: Voicing = { voice: await checkVoice(o.voice ?? old?.voice ?? "af_heart", texts), speed: o.speed ?? old?.speed ?? 1, say: { ...old?.say, ...o.say } };

  if (old && old.voice.startsWith("say") !== v.voice.startsWith("say")) throw new Error("Voices of this Mac may not be used in published videos and the others may, so they are kept in separate narrations. Leave out narration, and give the whole script, to make a new one.");

  const previous = before ? await getTranscript(projectId, before.id) : undefined;
  if (before && !previous) throw new Error(`The transcript of ${before.id} is missing, so it cannot be changed. Make a new narration.`);
  // Looked at before anything is voiced, so that a refusal costs nothing.
  const existing = before ? await samplesOf(await ownNarration(projectId, before.id), before.id) : undefined;

  // Sound that exists is used again, each piece for one line.
  const spare = [...(old?.voiced ?? [])], current = new Set(old?.lines.map((l) => l.phrase));
  spare.sort((a, b) => Number(current.has(b.phrase)) - Number(current.has(a.phrase)));
  const have = texts.map((t) => { const i = spare.findIndex((s) => s.key === keyOf(t, v)); return i < 0 ? undefined : spare.splice(i, 1)[0]!.phrase; });
  const todo = texts.flatMap((t, i) => (have[i] ? [] : [{ text: t, i }]));
  const made = todo.length ? await speak(todo.map((x) => ({ text: x.text, n: number(x.i) })), v, o) : undefined;
  o.signal?.throwIfAborted();
  o.report?.(0.96, "Saving");

  const parts: Buffer[] = [existing ?? Buffer.alloc(0)], words: Word[] = [...previous?.words ?? []], phrases = [...previous?.phrases ?? []];
  let at = parts[0]!.length / BYTES, w = Math.max(-1, ...words.map((x) => Number(x.id.slice(1)))) + 1, p = Math.max(-1, ...phrases.map((x) => Number(x.id.slice(1)))) + 1;
  made?.spoken.lines.forEach((s, k) => {
    const { text, i } = todo[k]!, sound = made.sound.subarray(Math.round(s.start * RATE) * BYTES, Math.round(s.end * RATE) * BYTES), gap = Buffer.alloc(Math.round(GAP * RATE) * BYTES), shift = at / RATE - s.start;
    const own: Word[] = [];
    let ahead = "";
    text.split(" ").forEach((t, n) => {
      const time = s.words[n];
      // A dash or a sign that is not spoken stays with the word before it, or at the beginning with the one after.
      if (!time) { const last = own.at(-1); if (last) last.text += ` ${t}`; else ahead += `${t} `; return; }
      own.push({ id: `w${w++}`, text: ahead + t, start: +(time[0] + shift).toFixed(3), end: +(time[1] + shift).toFixed(3), confidence: 1 });
      ahead = "";
    });
    if (!own.length) throw new Error(`Nothing was said for line ${number(i)}.`);
    const id = `p${p++}`;
    words.push(...own);
    phrases.push({ id, start: own[0]!.start, end: own.at(-1)!.end, text: own.map((x) => x.text).join(" "), wordIds: own.map((x) => x.id) });
    have[i] = id;
    parts.push(sound, gap);
    at += (sound.length + gap.length) / BYTES;
  });

  const then = old?.lines ?? [], now = texts.map((text, i) => ({ text, phrase: have[i]! })), pairs = was ? was.map((a, b): [number, number] => [a, b]) : pairLines(then, now);
  const kept = new Set(now.map((l) => l.phrase)), known = new Set(then.map((l) => l.phrase)), replaced = pairs.flatMap(([a, b]) => { const x = then[a]!.phrase, y = now[b]!.phrase; return x === y || kept.has(x) || known.has(y) ? [] : [{ line: b + 1, before: x, now: y }]; });
  const gone = new Set(then.map((l) => l.phrase).filter((x) => !kept.has(x) && !replaced.some((r) => r.before === x)));
  const became = { ...old?.became };
  // Narrations from before this was kept: wordings of one line are takes of each other.
  if (old && !old.became) for (const x of phrases) { const takes = x.takeGroup && !known.has(x.id) ? then.filter((l) => phrases.find((y) => y.id === l.phrase)?.takeGroup === x.takeGroup) : []; if (takes.length === 1) became[x.id] = takes[0]!.phrase; }
  for (const r of replaced) became[r.before] = r.now;
  for (const x of kept) delete became[x];
  const byId = new Map(phrases.map((x) => [x.id, x]));
  let group = Math.max(0, ...phrases.map((x) => Number(x.takeGroup?.slice(1) ?? 0)));
  for (const r of replaced) { const x = byId.get(r.before)!, y = byId.get(r.now)!; y.takeGroup = x.takeGroup ??= y.takeGroup ?? `t${++group}`; }
  /** The phrase that says a line today, followed through all its rewordings. */
  const today = (phrase: string, seen: string[] = []): string | undefined => { const next = became[phrase]; return kept.has(phrase) ? phrase : next === undefined || seen.includes(next) ? undefined : today(next, [...seen, phrase]); };
  const past = phrases.filter((x) => !kept.has(x.id)).map((x) => { const to = today(x.id); return { phrase: x.id, ...(to && { now: to }) }; });

  const save = async (file: string) => { if (made) { const sound = Buffer.concat(parts); await replaceFile(file, Buffer.concat([head(sound.length), sound])); } };
  let media = before;
  if (!media) {
    const file = await freshFile(assetsDir(projectId));
    try { await save(file); media = await importMedia(projectId, file, "talking"); } catch (e) { await rm(file, { force: true }); throw e; }
    const system = v.voice.startsWith("say");
    await updateProject(projectId, (x) => { getMedia(x, media!.id).attribution = { source: system ? "macOS voice" : `Kokoro-82M voice ${v.voice}`, license: system ? "not licensed for publishing: Apple allows its voices for personal, non-commercial use only" : "synthetic voice, free to publish (model Apache-2.0)", creditRequired: false }; });
  }
  const { id } = media, transcript: Transcript = { mediaId: id, language: previous?.language ?? made?.language ?? "en", model: v.voice.startsWith("say") ? "macos-say" : "kokoro-82m", words, phrases };
  if (made || replaced.length) media = await writeSpoken(projectId, id, before ? save : async () => {}, transcript);
  await writeJson(stateFile(projectId, id), { ...v, lines: texts.map((text, i) => ({ text, phrase: have[i]! })), voiced: [...(old?.voiced ?? []), ...todo.map((x) => ({ key: keyOf(x.text, v), phrase: have[x.i]! }))], became } satisfies State);
  return {
    media, voice: v.voice, replaced, dropped: [...gone], past,
    added: old ? now.flatMap((l, i) => (known.has(l.phrase) || replaced.some((r) => r.now === l.phrase) ? [] : [i + 1])) : [],
    lines: texts.map((text, i) => { const x = byId.get(have[i]!)!; return { text, phrase: x.id, start: x.start, end: x.end, fresh: todo.some((y) => y.i === i) }; }),
  };
}

// ---------- the user's own recording ----------

const spellingFile = (p: string, m: string) => join(analysisDir(p, m), "spelling.json");
const Spelling = z.record(z.string(), z.object({ heard: z.string(), script: z.string() }));
/** How the script spells what is said in a recording, by word id. Edits use it for captions. A word that was transcribed anew since is left out. */
export async function getSpelling(projectId: string, t: Transcript): Promise<Map<string, string>> {
  const file = spellingFile(projectId, t.mediaId), known = existsSync(file) ? await readJson(file, Spelling).catch(() => undefined) : undefined;
  return new Map(known ? t.words.flatMap((w) => { const s = known[w.id]; return s?.heard === w.text ? [[w.id, s.script] as const] : []; }) : []);
}
/** Keeps only words that the script spells differently. */
export const setSpelling = (projectId: string, t: Transcript, script: Record<string, string>) =>
  writeJson(spellingFile(projectId, t.mediaId), Object.fromEntries(t.words.flatMap((w) => { const s = script[w.id]; return s === undefined || s === w.text ? [] : [[w.id, { heard: w.text, script: s }]]; })));
