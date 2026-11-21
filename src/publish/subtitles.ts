import type { Timeline, Transcript } from "../core/schema.ts";
import { ENDS_SENTENCE, outputDuration, outputWords } from "../core/time.ts";

export type Cue = { start: number; end: number; lines: string[] };
type Spoken = { text: string; start: number; end: number };
type Rules = { chars: number; lines: number; speed: number; glue: string; english: boolean };

/** Seconds. A cue stays at least MIN, at most MAX, and never more than LINGER after its last word. */
const MIN = 1, MAX = 7, LINGER = 1.2, PAUSE = 1.2;
/** Written without spaces between words, and read more slowly per character. */
const UNSPACED = /^(zh|ja|th|lo|my|km|yue)\b/i;
const list = (s: string) => new Set(s.split(" "));
/** Words that belong to what follows, so a line does not end on them. */
const LEADS = list("a an the of to in on at by for from with into onto as and or but nor so than if that which who whose when where while because although my your his her its our their this these those is are was were be been am i you he she we they it have has had do does did will would can could should may might must not very more most no every each any some mr. mrs. ms. dr. st. gonna");
/** Words a new line reads well from. */
const OPENS = list("and but or so because that which who when where while if in on at by for from with to into after before until about through over under as than like although then");
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}.']+/gu, "");
const SENTENCE = ENDS_SENTENCE, CLAUSE = /[,;:–—、，；：]["'”’)\]]*$/;
const ABBREVIATION = /^(mr|mrs|ms|dr|st|vs|no|jr|sr)\.$/i;
const ends = (s: string) => SENTENCE.test(s) && !ABBREVIATION.test(s);

/** How badly a line or cue would end between words a and b. 0 is a sentence end. */
function badness(a: Spoken, b: Spoken, r: Rules): number {
  if (ends(a.text)) return 0;
  const gap = b.start - a.end, last = plain(a.text), next = plain(b.text);
  if (CLAUSE.test(a.text)) return 0.6;
  if (r.english && LEADS.has(last)) return 5;
  // Two capitals in a row are usually one name.
  if (/^\p{Lu}/u.test(a.text) && /^\p{Lu}/u.test(b.text) && last !== "i" || /^\d/.test(b.text) && /^\p{Lu}/u.test(a.text)) return 4;
  if (gap >= 0.35) return 0.7;
  return r.english && OPENS.has(next) ? 1.3 : r.english ? 2.8 : 1.5;
}
const size = (words: Spoken[], r: Rules) => words.reduce((n, w) => n + w.text.length, 0) + r.glue.length * (words.length - 1);
/** One or two lines, broken where it reads best and about even; undefined when the words do not fit. */
function wrap(words: Spoken[], r: Rules): { lines: string[]; cost: number } | undefined {
  const line = (w: Spoken[]) => w.map((x) => x.text).join(r.glue), all = size(words, r);
  if (all <= r.chars || words.length === 1) return { lines: [line(words)], cost: 0 };
  let best: { lines: string[]; cost: number } | undefined;
  if (r.lines > 1) for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i), b = words.slice(i), x = size(a, r), y = size(b, r);
    if (x > r.chars || y > r.chars) continue;
    const cost = badness(a.at(-1)!, b[0]!, r) * 0.6 + Math.abs(x - y) / r.chars * 1.6;
    if (!best || cost < best.cost) best = { lines: [line(a), line(b)], cost };
  }
  return best;
}

/** Words that are heard, with the caption corrections, whether or not captions are drawn. A track the editor muted is not heard. */
export function spokenWords(t: Timeline, transcripts: Map<string, Transcript>, voiceTracks: Map<string, number | undefined> = new Map()): (Spoken & { mediaId: string; clipId: string })[] {
  const muted = new Set(t.main.filter((c) => { const v = voiceTracks.get(c.mediaId); return v !== undefined && c.trackVolumes?.[v] === 0; }).map((c) => `${c.id} ${c.mediaId}`));
  return outputWords(t, transcripts)
    .filter((w) => !(t.captions.hideFillers && w.filler) && !muted.has(`${w.clipId} ${w.mediaId}`))
    .map((w) => ({ text: (t.captions.corrections[`${w.mediaId}:${w.id}`] ?? w.text).replace(/\s+/g, " ").trim(), start: w.start, end: w.end, mediaId: w.mediaId, clipId: w.clipId }))
    .filter((w) => w.text);
}

/** Subtitles for reading: whole phrases in one or two lines. Unlike captions on the picture, they are not cut into a few words. */
export function subtitleCues(t: Timeline, transcripts: Map<string, Transcript>, voiceTracks?: Map<string, number | undefined>): Cue[] {
  const words = spokenWords(t, transcripts, voiceTracks), total = outputDuration(t), gap = 2 / t.format.fps, tall = t.format.height > t.format.width;
  if (!words.length) return [];
  const language = transcripts.get(words[0]!.mediaId)?.language ?? "", unspaced = UNSPACED.test(language);
  const r: Rules = unspaced ? { chars: tall ? 13 : 16, lines: 2, speed: 9, glue: "", english: false } : { chars: tall ? 32 : 42, lines: 2, speed: 17, glue: " ", english: /^en/i.test(language) };
  const groups: { from: number; to: number; lines: string[] }[] = [];
  for (let from = 0; from < words.length;) {
    let to = from + 1;
    while (to < words.length && words[to]!.start - words[to - 1]!.end < PAUSE) to++;
    // best[k]: the cheapest way to divide words[from, from + k).
    const best: { cost: number; back: number; lines: string[] }[] = [{ cost: 0, back: 0, lines: [] }];
    for (let k = 1; k <= to - from; k++) {
      best[k] = { cost: Infinity, back: k - 1, lines: [] };
      for (let j = k - 1; j >= 0; j--) {
        const some = words.slice(from + j, from + k), first = some[0]!, last = some.at(-1)!, shape = wrap(some, r);
        if (!shape || some.length > 1 && last.end - first.start > MAX) break;
        const next = words[from + k], chars = size(some, r), room = Math.min((next?.start ?? total) - gap, last.end + LINGER) - first.start;
        let cost = 1.5 + shape.cost + (next && from + k < to ? badness(last, next, r) : 0) + (shape.lines.length - 1) * 0.3;
        if (room < MIN) cost += (MIN - room) * 6;
        if (chars / room > r.speed) cost += (chars / room - r.speed) * 0.5;
        if (chars < r.chars * 0.3 && !ends(last.text)) cost += 2;
        for (let i = 1; i < some.length; i++) { if (ends(some[i - 1]!.text)) cost += 2.2; cost += Math.max(0, some[i]!.start - some[i - 1]!.end - 0.4) * 3; }
        if (best[j]!.cost + cost < best[k]!.cost) best[k] = { cost: best[j]!.cost + cost, back: j, lines: shape.lines };
      }
    }
    const found: typeof groups = [];
    for (let k = to - from; k > 0; k = best[k]!.back) found.unshift({ from: from + best[k]!.back, to: from + k, lines: best[k]!.lines });
    groups.push(...found);
    from = to;
  }
  const ms = (s: number) => Math.round(s * 1000) / 1000;
  return groups.map((g, i) => {
    const start = words[g.from]!.start, spoken = Math.max(...words.slice(g.from, g.to).map((w) => w.end)), next = groups[i + 1] && words[groups[i + 1]!.from]!.start;
    const chars = g.lines.join(r.glue).length, wanted = Math.min(Math.max(spoken + 0.2, start + MIN, start + chars / r.speed), spoken + LINGER, start + Math.max(MAX, spoken - start));
    // Words can touch, and then the next cue starts right as this one ends.
    const end = Math.min(wanted, total, next === undefined ? Infinity : Math.max(start + 0.05, next - gap));
    return { start: ms(start), end: ms(next === undefined ? end : Math.min(end, next)), lines: g.lines };
  }).filter((c) => c.end > c.start);
}

const stamp = (s: number, mark: string) => { const n = Math.round(s * 1000), two = (v: number) => String(v).padStart(2, "0"); return `${two(Math.floor(n / 3_600_000))}:${two(Math.floor(n / 60_000) % 60)}:${two(Math.floor(n / 1000) % 60)}${mark}${String(n % 1000).padStart(3, "0")}`; };
// An arrow inside the text would be read as a timing line.
const safe = (l: string) => l.replace(/-->/g, "→");
export const toSrt = (cues: Cue[]) => cues.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${c.lines.map(safe).join("\n")}\n`).join("\n");
export const toVtt = (cues: Cue[]) => `WEBVTT\n\n${cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${c.lines.map((l) => safe(l).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")).join("\n")}\n`).join("\n")}`;
