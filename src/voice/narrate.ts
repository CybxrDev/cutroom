/** Turns a script into narration media whose transcript is the script itself, with the time of every word. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { importMedia, ownNarration, writeSpoken } from "../analyze/index.ts";
import { analysisDir, assetsDir } from "../core/paths.ts";
import type { Media, Transcript, Word } from "../core/schema.ts";
import { getMedia, getProject, getTranscript, readJson, serialize, updateProject, writeJson } from "../core/store.ts";
import { pairLines } from "./lines.ts";
import { BYTES, plain, RATE } from "./engine.ts";
import type { Engine, Line, Voicing } from "./engine.ts";
import { chooseVoice, engineOf } from "./engines/index.ts";
import { groups, pauseAfter } from "./pacing.ts";
import { LONGEST_PAUSE, readLine } from "./script.ts";
import type { Mark } from "./script.ts";
import { divide, silence } from "./sound.ts";
import type { Piece } from "./sound.ts";

const HEADER = 44, MOST_LINES = 400, LONGEST = 1200;
/** Silence kept in the file after every line. Longer than any pause, so a pause can change without voicing anything again. */
const ROOM = LONGEST_PAUSE + 0.1;
const Marked = z.object({ alone: z.literal(true).optional(), before: z.number().optional(), after: z.number().optional() });
const State = z.object({
  voice: z.string(), speed: z.number(), say: z.record(z.string(), z.string()),
  /** The script as it stands, with the phrase that says each line. */
  lines: z.array(z.object({ text: z.string(), phrase: z.string(), mark: Marked.optional() })),
  /** Everything voiced so far. Nothing is ever taken out of the file, so older versions of an edit go on working. */
  voiced: z.array(z.object({ key: z.string(), phrase: z.string(), /** How long the voice itself rested before the next line, when they were spoken together. */ rest: z.number().optional() })),
  /** For a phrase that was reworded, the one that took its place. */
  became: z.record(z.string(), z.string()).optional(),
});
type State = z.infer<typeof State>;
const stateFile = (p: string, m: string) => join(analysisDir(p, m), "narration.json");

export type NarrateOptions = Partial<Voicing> & { /** The whole script, one entry per line, and what was marked on each. */ script?: string[]; marks?: Mark[]; /** An existing narration to change. */ narration?: string; /** New text by line number, from 1. An empty text takes the line out. */ lines?: Record<string, string>; signal?: AbortSignal; report?: (progress: number, stage?: string) => void };
export type Narrated = {
  media: Media; voice: string; /** What kind of voice that is. */ kind: string; /** What the user must be told about it. */ tell?: string;
  lines: { text: string; phrase: string; start: number; end: number; /** Silence after it in an edit. */ pause: number; fresh: boolean }[];
  /** Lines, from 1, in which a listener did not hear all the words. */
  unsure: number[];
  /** Lines whose sound is new, and the phrase that said them before. */
  replaced: { line: number; before: string; now: string }[];
  /** Lines, from 1, that are new in the script and replace nothing. */
  added: number[];
  /** Phrases that no line uses any more and nothing replaces. */
  dropped: string[];
  /** Every phrase voiced at any time that the script does not have now, with the phrase that says its line today. Without one, the line was taken out. */
  past: { phrase: string; now?: string }[];
};

/** What decides how a line sounds. A pronunciation only counts for lines that have its word. */
const keyOf = (text: string, v: Voicing, mark: Mark) => JSON.stringify([text, v.voice, v.speed, Object.entries(v.say).filter(([w]) => text.split(" ").some((x) => plain(x).replace(/'s$/, "") === plain(w))).sort(), ...(mark.alone ? ["alone"] : [])]);

/** Lines spoken together keep one tone. A line whose neighbours are voiced already is spoken with them again, and only its own sound is kept. */
async function speak(takes: Line[][], engine: Engine, v: Voicing, o: NarrateOptions): Promise<{ pieces: Map<number, Piece>; language: string; unsure: number[] }> {
  const dir = await mkdtemp(join(tmpdir(), "cutroom-voice-"));
  try {
    const said = await engine.speak(takes, v, { dir, signal: o.signal, report: (f, stage) => o.report?.(f, stage) }), texts = new Map(takes.flat().map((l) => [l.n, l.text]));
    return { pieces: new Map(said.takes.flatMap((t) => divide(t, texts)).map((p) => [p.n, p])), language: said.language, unsure: said.unsure ?? [] };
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
  let texts = o.script ?? old?.lines.map((l) => l.text) ?? [], marks: Mark[] = o.script ? o.script.map((_, i) => o.marks?.[i] ?? {}) : old?.lines.map((l) => l.mark ?? {}) ?? [];
  /** With changes by number it is known which line each one was. */
  let was: number[] | undefined;
  if (o.lines) {
    const changes = new Map(Object.entries(o.lines).map(([k, t]) => [Number(k), readLine(t)]));
    const bad = [...changes.keys()].find((n) => !Number.isInteger(n) || n < 1 || n > texts.length);
    if (bad !== undefined) throw new Error(`There is no line ${bad}: the script has lines 1 to ${texts.length}. To add lines, give the whole script.`);
    const mute = Object.entries(o.lines).find(([k, t]) => t.trim() && !changes.get(Number(k))!.text);
    if (mute) throw new Error(`The new text of line ${mute[0]} has nothing to say. Text in [brackets] is a direction and is not spoken. To take the line out, give "".`);
    was = texts.flatMap((_, i) => (changes.get(i + 1)?.text === "" ? [] : [i]));
    // New words keep the pauses that were asked for around the line, unless they bring their own.
    marks = was.map((i) => { const m = changes.get(i + 1)?.mark; return m && Object.keys(m).length ? m : marks[i]!; });
    texts = was.map((i) => changes.get(i + 1)?.text ?? texts[i]!);
  }
  if (!texts.length) throw new Error("The script has no lines to say.");
  if (texts.length > MOST_LINES) throw new Error(`The script has ${texts.length} lines. Make at most ${MOST_LINES} at a time.`);
  /** The number the caller knows a line by. */
  const number = (i: number) => (was?.[i] ?? i) + 1;
  const silent = texts.findIndex((t) => !/[\p{L}\p{N}]/u.test(t));
  if (silent >= 0) throw new Error(`Line ${number(silent)} has nothing to say. Write it in words, or leave it out.`);
  const long = texts.findIndex((t) => t.length > LONGEST);
  if (long >= 0) throw new Error(`Line ${number(long)} has ${texts[long]!.length} characters. Break it into shorter lines, one for each picture.`);
  const previous = before ? await getTranscript(projectId, before.id) : undefined;
  const { engine, voice } = await chooseVoice(o.voice ?? old?.voice, texts), v: Voicing = { voice, speed: o.speed ?? old?.speed ?? 1, say: { ...old?.say, ...o.say } };
  if (old && engineOf(old.voice) !== engine) throw new Error(`This narration has a ${engineOf(old.voice).kind}. Each kind has its own terms for published videos, so they are kept in separate narrations. Leave out narration, and give the whole script, to make a new one.`);

  if (before && !previous) throw new Error(`The transcript of ${before.id} is missing, so it cannot be changed. Make a new narration.`);
  // Looked at before anything is voiced, so that a refusal costs nothing.
  const existing = before ? await samplesOf(await ownNarration(projectId, before.id), before.id) : undefined;

  // Sound that exists is used again, each piece for one line.
  const spare = [...(old?.voiced ?? [])], current = new Set(old?.lines.map((l) => l.phrase));
  spare.sort((a, b) => Number(current.has(b.phrase)) - Number(current.has(a.phrase)));
  /** Narrations made by older versions have little silence after a line. When a longer pause is asked for, the line is voiced again. */
  const room = (phrase: string) => { const x = previous?.phrases.find((y) => y.id === phrase); return x ? Math.min(...previous!.phrases.flatMap((y) => (y.start > x.start ? [y.start] : [])), before!.duration) - x.end : Infinity; };
  const have = texts.map((t, at) => { const asked = Math.max(marks[at]!.after ?? 0, marks[at + 1]?.before ?? 0), i = spare.findIndex((s) => s.key === keyOf(t, v, marks[at]!) && (!asked || room(s.phrase) >= asked)); return i < 0 ? undefined : spare.splice(i, 1)[0]!.phrase; });
  const todo = texts.flatMap((t, i) => (have[i] ? [] : [{ text: t, i }]));
  const takes = groups(texts, marks).filter((g) => g.some((i) => !have[i])).map((g) => g.map((i): Line => ({ text: texts[i]!, n: number(i), ...(have[i] && { known: true }) })));
  const made = todo.length ? await speak(takes, engine, v, o) : undefined, rests = new Map<string, number>();
  o.signal?.throwIfAborted();
  o.report?.(0.96, "Saving");

  const parts: Buffer[] = [existing ?? Buffer.alloc(0)], words: Word[] = [...previous?.words ?? []], phrases = [...previous?.phrases ?? []];
  let at = parts[0]!.length / BYTES, w = Math.max(-1, ...words.map((x) => Number(x.id.slice(1)))) + 1, p = Math.max(-1, ...phrases.map((x) => Number(x.id.slice(1)))) + 1;
  if (made) for (const { text, i } of todo) {
    const s = made.pieces.get(number(i)), gap = silence(ROOM), shift = at / RATE;
    if (!s) throw new Error(`Nothing was said for line ${number(i)}.`);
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
    if (s.rest !== undefined) rests.set(id, +s.rest.toFixed(3));
    parts.push(s.sound, gap);
    at += (s.sound.length + gap.length) / BYTES;
  }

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
    await updateProject(projectId, (x) => { getMedia(x, media!.id).attribution = engine.credit(v.voice); });
  }
  const { id } = media, transcript: Transcript = { mediaId: id, language: previous?.language ?? made?.language ?? "en", model: engine.model, words, phrases };
  if (made || replaced.length) media = await writeSpoken(projectId, id, before ? save : async () => {}, transcript);
  const voiced: State["voiced"] = [...(old?.voiced ?? []), ...todo.map((x) => { const phrase = have[x.i]!, rest = rests.get(phrase); return { key: keyOf(x.text, v, marks[x.i]!), phrase, ...(rest !== undefined && { rest }) }; })];
  const state: State = { ...v, lines: texts.map((text, i) => ({ text, phrase: have[i]!, ...(Object.keys(marks[i]!).length && { mark: marks[i]! }) })), voiced, became };
  await writeJson(stateFile(projectId, id), state);
  const pause = pausesOf(state, transcript);
  return {
    media, voice: v.voice, kind: engine.kind, ...(engine.tell && (made || !old) && { tell: engine.tell }), replaced, dropped: [...gone], past, unsure: made?.unsure ?? [],
    added: old ? now.flatMap((l, i) => (known.has(l.phrase) || replaced.some((r) => r.now === l.phrase) ? [] : [i + 1])) : [],
    lines: texts.map((text, i) => { const x = byId.get(have[i]!)!; return { text, phrase: x.id, start: x.start, end: x.end, pause: pause.get(x.id)!, fresh: todo.some((y) => y.i === i) }; }),
  };
}

/** The silence after each phrase. Older wordings, which edits may still play, get what sounds natural. */
function pausesOf(s: State, t: Transcript): Map<string, number> {
  const rest = new Map(s.voiced.map((x) => [x.phrase, x.rest])), at = new Map(s.lines.map((l, i) => [l.phrase, i]));
  return new Map(t.phrases.map((p) => { const i = at.get(p.id); return [p.id, i === undefined ? pauseAfter(p.text, {}, undefined, rest.get(p.id)) : pauseAfter(p.text, s.lines[i]!.mark ?? {}, s.lines[i + 1]?.mark, rest.get(p.id))]; }));
}
/** How long an edit rests after a word of a narration, by the id of the last word of each line. Empty for anything else. */
export async function getPauses(projectId: string, t: Transcript): Promise<Map<string, number>> {
  const file = stateFile(projectId, t.mediaId), s = existsSync(file) ? await readJson(file, State).catch(() => undefined) : undefined;
  if (!s) return new Map();
  const pauses = pausesOf(s, t);
  return new Map(t.phrases.map((p) => [p.wordIds.at(-1)!, pauses.get(p.id)!]));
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
