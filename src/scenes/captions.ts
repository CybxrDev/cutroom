import type { Timeline, Transcript } from "../core/schema.ts";
import { ENDS_SENTENCE, outputDuration, outputWords } from "../core/time.ts";
import type { OutputWord } from "../core/time.ts";

/** Times are seconds from the start of the page. */
export type CaptionWord = { text: string; start: number; end: number; emphasis: boolean; tone?: Tone };
/** What a word stands for, which a style may show in colour. */
export type Tone = "good" | "bad" | "name";
export type CaptionPage = { start: number; end: number; words: CaptionWord[] };

const PAUSE = 0.6, LINGER = 0.35, MAX_CHARS = 26;
const list = (s: string) => new Set(s.split(" "));
const BAD = list("lost lose losing loses loss gone dead died dies die kill killed kills broke broken breaks crash crashed crashes bug bugs hacked hack hacker hackers banned ban fail failed fails failure wrong worst deleted delete error errors scam scammed stolen stole steal fired quit problem problems danger dangerous warning disaster impossible hate hated terrible trouble accident accidentally down shut illegal ruined destroyed cheat cheater cheaters cheating lag lie lied fake never");
const GOOD = list("win wins won winning money cash rich profit profits earned earn earns paid million millions billion billions sold success viral free grew growth record love loved works worked fixed safe");
const MONEY = list("dollars dollar bucks euros euro pounds robux coins percent million billion players users downloads views sales followers subscribers people times");
const LOSING = list("lost lose losing loses cost costs stole stolen wasted deleted dropped spent");
const NOT_NAMES = list("i i'm i'll i've i'd ok okay monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december mr mrs god");
/** Looks at one word with its neighbours. Numbers count when they are an amount of something. */
function toneOf(words: { text: string }[], i: number, english: boolean): Tone | undefined {
  const text = words[i]!.text, w = text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, ""), before = words[i - 1]?.text, after = words[i + 1]?.text.toLowerCase().replace(/[^\p{L}]+/gu, "") ?? "";
  if (/\d/.test(text) && (/[$€£%]/.test(text) || /\d[,.]?\d{3}|\d[kKmM]\b/.test(text) || MONEY.has(after)) || MONEY.has(w) && before && /\d/.test(before)) return words.slice(Math.max(0, i - 4), i).some((x) => LOSING.has(plain(x.text))) ? "bad" : "good";
  if (!english) return undefined;
  if (BAD.has(w)) return "bad";
  if (GOOD.has(w)) return "good";
  return before && !/[.!?…:]["')\]]?$/.test(before) && /^["'(]?\p{Lu}/u.test(text) && w.length > 1 && !NOT_NAMES.has(w.replace("’", "'")) ? "name" : undefined;
}
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export type Speech = { text: string; start: number; end: number };
/** What is said while a scene is up, spelled as the captions spell it, on whole milliseconds from its start. `words` are those of the whole edit. */
export function speechDuring(t: Timeline, words: OutputWord[], startFrame: number, endFrame: number): Speech[] {
  const from = startFrame / t.format.fps, to = endFrame / t.format.fps, at = (s: number) => Math.round((s - from) * 1000) / 1000;
  return words.filter((w) => w.end > from && w.start < to).map((w) => ({ text: (t.captions.corrections[`${w.mediaId}:${w.id}`] ?? w.text).trim(), start: Math.max(0, at(w.start)), end: at(w.end) }));
}
/** Groups the spoken words that survive the cut into short on-screen pages. */
export function captionPages(t: Timeline, transcripts: Map<string, Transcript>, meaning = false): CaptionPage[] {
  const c = t.captions;
  if (!c.enabled) return [];
  const emphasized = new Set(c.emphasize.flatMap((e) => [e, plain(e)]).filter(Boolean));
  const words = outputWords(t, transcripts)
    .filter((w) => !(c.hideFillers && w.filler))
    .map((w) => { const key = `${w.mediaId}:${w.id}`; const text = (c.corrections[key] ?? w.text).trim(); return { text, start: w.start, end: w.end, emphasis: emphasized.has(key) || emphasized.has(plain(text)), key, english: /^en/i.test(transcripts.get(w.mediaId)?.language ?? ""), tone: undefined as Tone | undefined }; })
    .filter((w) => w.text);
  const tones = Object.entries(c.tones ?? {}).map(([k, tone]) => [/^[\w-]+:w\d+$/.test(k) ? k : plain(k), tone] as const), given = new Map(tones);
  words.forEach((w, i) => {
    const own = given.get(w.key) ?? given.get(plain(w.text)), tone = own ?? (meaning ? toneOf(words, i, w.english) : undefined);
    if (tone && tone !== "none") w.tone = tone;
  });
  const groups: (typeof words)[] = [];
  for (const w of words) {
    const g = groups.at(-1), last = g?.at(-1);
    const fits = g && last && g.length < c.maxWords && !(g.length > 1 && /[,;:]$/.test(last.text)) && w.start - last.end < PAUSE && !ENDS_SENTENCE.test(last.text) && [...g, w].reduce((n, x) => n + x.text.length + 1, 0) <= MAX_CHARS;
    if (fits) g.push(w); else groups.push([w]);
  }
  const { fps } = t.format, total = outputDuration(t), snap = (x: number) => Math.round(x * fps) / fps;
  return groups.map((g, i) => {
    const start = snap(g[0]!.start);
    const end = Math.max(start + 1 / fps, snap(Math.min(groups[i + 1]?.[0]!.start ?? total, g.at(-1)!.end + LINGER, total)));
    // On whole frames, so a highlight is never more than half a frame off; rounded so float noise does not defeat the cache.
    const at = (x: number) => Math.round(Math.max(0, snap(x) - start) * 10_000) / 10_000;
    return { start, end, words: g.map((w) => ({ text: w.text, start: at(w.start), end: at(w.end), emphasis: w.emphasis, ...(w.tone && { tone: w.tone }) })) };
  });
}
