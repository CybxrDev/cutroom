/** Work on spoken sound that is the same for every voice: finding silence, dividing a take into its lines, and hearing when words are said. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { worker } from "../analyze/index.ts";
import { ffmpeg } from "../core/ffmpeg.ts";
import { ENDS_SENTENCE } from "../core/time.ts";
import { BYTES, RATE } from "./engine.ts";
import type { EngineContext, Line, Spoken, Times, Voiced } from "./engine.ts";
import { ABBREVIATION } from "./script.ts";
import { find, pairUp, tokens } from "./words.ts";

/** Samples in one step of 5ms, and silence left before and after a voice, in seconds. */
const HOP = RATE / 200, BEFORE = 0.06, AFTER = 0.09;
const samples = (b: Buffer) => new Int16Array(new Uint8Array(b).buffer, 0, b.length >> 1);
const at = (seconds: number) => Math.round(seconds * RATE) * BYTES;
export const silence = (seconds: number) => Buffer.alloc(at(seconds));

type Loudness = { db: Float64Array; /** Below this it is silence. */ floor: number; /** Below this, at the end of a sentence, it is only breath. */ faint: number };
/** Loudness in dB of each step of 5ms, over 15ms. */
function loudness(b: Buffer): Loudness {
  const x = samples(b), n = Math.floor(x.length / HOP), power = new Float64Array(n), db = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = i * HOP; k < (i + 1) * HOP; k++) s += (x[k]! / 32768) ** 2; power[i] = s / HOP; }
  for (let i = 0; i < n; i++) db[i] = 10 * Math.log10((power[Math.max(0, i - 1)]! + power[i]! + power[Math.min(n - 1, i + 1)]!) / 3 + 1e-10);
  const sorted = [...db].sort((a, c) => a - c);
  const full = sorted[Math.floor(n * 0.95)] ?? 0;
  return { db, floor: Math.max(full - 38, -55), faint: full - 28 };
}
/** Ramps both ends, so that a cut makes no click. */
function faded(b: Buffer, seconds = 0.004): Buffer {
  const out = Buffer.from(b), n = Math.min(Math.round(seconds * RATE), out.length >> 2);
  for (let i = 0; i < n; i++) for (const k of [i * BYTES, out.length - (i + 1) * BYTES]) out.writeInt16LE(Math.round(out.readInt16LE(k) * i / n), k);
  return out;
}
/** Takes the silence off both ends, all but a little. Empty when there is no voice in it. */
export function trimmed(b: Buffer): { sound: Buffer; cut: number } {
  const { db, floor } = loudness(b), loud = [...db.keys()].filter((i) => db[i]! > floor && db[i]! > -60);
  if (!loud.length) return { sound: Buffer.alloc(0), cut: 0 };
  const from = Math.max(0, loud[0]! * HOP / RATE - BEFORE), to = Math.min(b.length / BYTES / RATE, (loud.at(-1)! + 1) * HOP / RATE + AFTER);
  return { sound: faded(b.subarray(at(from), at(to)), 0.008), cut: from };
}
/** Where the voice rests between two words that end and start about here: the longest silence, or without one the quietest moment. */
function rest(l: Loudness, a: [number, number], b: [number, number]): [number, number] {
  const step = HOP / RATE, from = Math.max(Math.ceil((a[0] + a[1]) / 2 / step), Math.floor((a[1] - 0.25) / step)), to = Math.min(Math.floor((b[0] + b[1]) / 2 / step), Math.ceil((b[0] + 0.25) / step), l.db.length);
  let best: [number, number] = [0, 0], low = from;
  for (let i = from, run = from; i <= to; i++) { if (i < to && l.db[i]! < l.db[low]!) low = i; if (i < to && l.db[i]! <= l.floor) continue; if (i - run > best[1] - best[0]) best = [run, i]; run = i + 1; }
  if (best[1] - best[0] >= 6) return [best[0] * step, best[1] * step];
  const quietest = to > from ? (low + 0.5) * step : (a[1] + b[0]) / 2;
  return [quietest, quietest];
}

/** Where a word is over for the ear. Some voices breathe out for half a second after a sentence, which would make every pause that much longer. */
function heardUntil(l: Loudness, w: [number, number]): number {
  const step = HOP / RATE, from = Math.ceil((w[0] + w[1]) / 2 / step - 1e-6);
  let i = Math.min(l.db.length, Math.ceil(w[1] / step - 1e-6));
  while (i > from && l.db[i - 1]! <= l.faint) i--;
  return Math.min(w[1], i * step + 0.06);
}

/** Whether the voice should come to rest after this text. */
export const endsSentence = (text: string) => ENDS_SENTENCE.test(text) && !ABBREVIATION.test(text);
/** The least silence between two sentences of one line. Some voices rush through with 0.05s, which is heard as "clearly AI". */
const BREATH = 0.22;

export type Piece = { n: number; sound: Buffer; words: Times; /** How long the voice itself rested before the next line of the take. */ rest?: number };
/** Cuts a take into its lines, in the middle of the silence between them, and lets short sentences within a line breathe. */
export function divide(take: Spoken, texts: Map<number, string>): Piece[] {
  const l = loudness(take.sound), long = take.sound.length / BYTES / RATE, all = take.lines.map((x) => ({ n: x.n, words: x.words.map((w): [number, number] | null => w && [...w]) }));
  /** Moves the edges of two neighbouring words onto the silence between them. */
  const between = (a: [number, number], b: [number, number]): [number, number] => { const r = rest(l, a, b); if (r[1] > r[0] || a[1] > b[0]) { a[1] = Math.max(a[0] + 0.02, r[0]); b[0] = Math.min(b[1] - 0.02, r[1]); } return r; };
  /** The same at the end of a sentence, with the silence that is heard as such. */
  const resting = (a: [number, number], b: [number, number]) => { const [from, to] = between(a, b); a[1] = heardUntil(l, a); return { cut: (from + to) / 2, silent: Math.max(0, to - Math.min(from, a[1])) }; };
  let from = 0;
  return all.map((line, k): Piece => {
    const spoken = line.words.filter((w) => w !== null), last = spoken.at(-1), next = all[k + 1]?.words.find((w) => w !== null), gap = last && next ? resting(last, next) : undefined;
    if (last && !gap) last[1] = heardUntil(l, last);
    const to = gap ? gap.cut : long, parts: Buffer[] = [], text = texts.get(line.n)?.split(" ") ?? [];
    let start = from, added = 0, shift = -from, before: { w: [number, number]; i: number } | undefined;
    const words: Times = line.words.map((w, i) => {
      if (!w) return null;
      if (before && endsSentence(text.slice(before.i, i).join(" "))) {
        const { cut, silent } = resting(before.w, w), more = BREATH - silent;
        if (more > 0.01) { parts.push(faded(take.sound.subarray(at(start), at(cut))), silence(more)); start = cut; added = more; }
      }
      before = { w, i };
      const s = shift += added; added = 0;
      return [w[0] + s, w[1] + s];
    });
    parts.push(faded(take.sound.subarray(at(start), at(to))));
    from = to;
    return { n: line.n, sound: Buffer.concat(parts), words, ...(gap && { rest: gap.silent }) };
  });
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
/** Below this share of its words heard again, a line may have been said wrongly. */
const HEARD = 0.7;
/** For voices that do not tell when they say each word: the sound is listened to like a recording, and the script laid over it. */
export async function listen(takes: Line[][], sounds: Buffer[], c: EngineContext): Promise<Voiced> {
  const trims = sounds.map((s) => trimmed(s).sound), mute = trims.findIndex((s) => s.length < at(0.15) + at(0.02));
  if (mute >= 0) throw new Error(`The voice made no sound for line ${takes[mute]![0]!.n}. Change its words, or choose another voice.`);
  const raw = join(c.dir, "all.s16"), pcm = join(c.dir, "all16.s16"), heardFile = join(c.dir, "sound.json"), starts: number[] = [];
  let long = 0;
  for (const s of trims) { starts.push(long); long += s.length / BYTES / RATE + 1; }
  await writeFile(raw, Buffer.concat(trims.flatMap((s) => [s, silence(1)])));
  await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", raw, "-ar", "16000", "-f", "s16le", pcm]);
  await writeFile(heardFile, JSON.stringify(await worker("audio", [pcm], { signal: c.signal })));
  const { words: heard, language } = await worker<{ language: string; words: { text: string; start: number; end: number }[] }>("transcribe", [pcm, heardFile, "mlx-community/whisper-large-v3-turbo"], { signal: c.signal, onProgress: (f) => c.report(0.6 + 0.35 * f, "Finding when each word is said") });
  const unsure: number[] = [];
  return {
    language, unsure, takes: takes.map((lines, k) => {
      const sound = trims[k]!, end = sound.length / BYTES / RATE, start = starts[k]!, near = heard.filter((w) => w.start >= start - 0.2 && w.start < start + end + 0.2).map((w) => ({ text: w.text, start: w.start - start, end: w.end - start }));
      const words = lines.flatMap((x) => x.text.split(" ")), times = laid(words, near, BEFORE, end - AFTER), said = tokens(near.map((w) => w.text));
      let i = 0;
      const out: Spoken = { sound, lines: lines.map((x) => {
        const own = x.text.split(" "), want = tokens(own), m = find(want, said, new Float64Array(said.length));
        if (!x.known && (m?.coverage ?? 0) < HEARD) unsure.push(x.n);
        return { n: x.n, words: own.map((w) => { const t = times[i++]!; return /[\p{L}\p{N}]/u.test(w) ? t : null; }) };
      }) };
      // The voice itself is known to begin and end here.
      const first = out.lines.flatMap((x) => x.words).find((w) => w !== null), last = out.lines.flatMap((x) => x.words).findLast((w) => w !== null);
      if (first) first[0] = Math.min(BEFORE, first[1] - 0.02);
      if (last) last[1] = Math.max(end - AFTER, last[0] + 0.02);
      return out;
    }),
  };
}
