import type { Phrase, Word } from "../core/schema.ts";

export type RawWord = { text: string; start: number; end: number; confidence?: number };

const FILLER = /^(u+[hm]+|u+hm+|e+r+m*|a+h+|h+m+|m{2,}|m+h+m+|ä+h*m*|eu+h+)$/;
/** Doubled function words are stutters. "that", "had" and "no" double legitimately. */
const STUTTER = new Set("i a the to and we so is it of in my you he she they but if".split(" "));
const STOP = new Set(("a an the and or but so if then than that this these those there here it its it's i i'm i'll i've i'd you you're you'll you've he she we we're we'll we've they they're "
  + "me him her us them my your his our their is am are was were be been being do does did don't doesn't didn't have has had will would can could should shall may might must "
  + "to of in on at by for with from as into about up out over just really very like well okay ok now not no yes yeah all some any one what which who how when where why because "
  + "gonna going go get got let let's lets also actually basically kind sort thing things know mean think want said say right much more most").split(" "));
/** Openers that change freely between attempts. */
const OPENER = new Set("so okay ok and but well now alright right yeah yes no like hey hi guys anyway actually again sorry wait".split(" "));
/** A line ending here was abandoned, even when the recognizer closed it with a full stop. */
const DANGLING = new Set("a an the and or but so if of to for with from my your our their his her its i we they is are was were because gonna like".split(" "));
const DIGITS: Record<string, string> = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };

const bare = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}'-]+/gu, "").replace(/^['-]+|['-]+$/g, "");
const endsSentence = (s: string) => /[.?!。？！…]["')\]]*$/.test(s);
const brokenOff = (s: string) => /(-|–|—|\.\.\.|…)["')\]]*$/.test(s);

export function markFillers(raw: RawWord[]): Word[] {
  return raw.map((w, i) => {
    const t = bare(w.text), prev = raw[i - 1], next = raw[i + 1];
    const alone = (!prev || /[,.?!-]$/.test(prev.text)) && /,$/.test(w.text);
    const you = t === "you" && next && /^know,$/i.test(next.text) && prev && /,$/.test(prev.text);
    const know = t === "know" && /,$/.test(w.text) && prev && bare(prev.text) === "you" && /,$/.test(raw[i - 2]?.text ?? "");
    const stutter = next && STUTTER.has(t) && bare(next.text) === t && next.start - w.end < 0.6 && !endsSentence(w.text);
    const filler = FILLER.test(t) || (t === "like" && alone && !!prev) || you || know || stutter;
    return { id: `w${i}`, ...w, ...(filler && { filler: true }) };
  });
}

const PAUSE = 0.5, LONGEST = 40;
/** Lines of speech: split at pauses, sentence ends and where the speaker restarts mid-sentence. */
export function toPhrases(words: Word[]): Phrase[] {
  const lines: Word[][] = [];
  let line: Word[] = [];
  words.forEach((w, i) => {
    line.push(w);
    const next = words[i + 1], gap = next ? next.start - w.end : Infinity;
    // "Dr. Smith" and "vs. the" are not sentence ends, a trailing "..." only with a pause.
    const sentence = endsSentence(w.text) && !/^(mr|mrs|ms|dr|vs|st|etc|e\.g|i\.e)\.$/i.test(w.text) && (gap > 0.2 || /^[^\p{Ll}]/u.test(next?.text ?? ""));
    if (gap >= PAUSE || sentence) { lines.push(line); line = []; }
  });
  return lines.flatMap(splitRestarts).flatMap(splitLong).map((ws, i) => ({
    id: `p${i}`, start: ws[0]!.start, end: ws.at(-1)!.end, text: ws.map((w) => w.text).join(" "), wordIds: ws.map((w) => w.id),
  }));
}
function splitLong(line: Word[]): Word[][] {
  if (line.length <= LONGEST) return [line];
  let at = 0, widest = -1;
  for (let i = 8; i < line.length - 8; i++) {
    const gap = line[i]!.start - line[i - 1]!.end + (/,$/.test(line[i - 1]!.text) ? 0.15 : 0);
    if (gap > widest) { widest = gap; at = i; }
  }
  return [...splitLong(line.slice(0, at)), ...splitLong(line.slice(at))];
}
/** "I want to I want to show you" becomes two attempts. Needs an immediate repeat or a break, so "the more you X, the more you Y" stays whole. */
function splitRestarts(line: Word[]): Word[][] {
  const kept = line.filter((w) => !w.filler), t = kept.map((w) => bare(w.text));
  for (let j = 2; j < t.length - 1; j++) {
    const before = kept[j - 1]!, broke = brokenOff(before.text) || kept[j]!.start - before.end >= 0.3;
    for (let i = j - 1; i >= Math.max(0, j - 14); i--) {
      let n = 0;
      while (i + n < j && j + n < t.length && t[i + n] === t[j + n]) n++;
      const between = j - i - n;
      if ((between === 0 && n >= 2 && !(n === 2 && t[i] === t[i + 1])) || (broke && n >= 2 && between <= 8 && (n >= 3 || !t.slice(i, i + n).every((x) => STOP.has(x))))) {
        const at = line.indexOf(kept[j]!);
        return [line.slice(0, at), ...splitRestarts(line.slice(at))];
      }
    }
  }
  return [line];
}

// ---------- takes ----------

type Line = { words: string[]; whole: boolean; start: number; end: number };
export const weight = (w: string) => (STOP.has(w) ? 0.25 : 1);
const total = (ws: string[]) => ws.reduce((s, w) => s + weight(w), 0);
const content = (ws: string[]) => ws.filter((w) => !STOP.has(w)).length;

/** Speech recognition spells the same word differently between takes. */
export function same(a: string, b: string): boolean {
  if (a === b) return true;
  const long = Math.max(a.length, b.length), short = Math.min(a.length, b.length);
  if (short < 4 || long - short > 2) return false;
  if (long - short <= 2 && (a.startsWith(b) || b.startsWith(a)) && /^(s|d|ed|es|'s|ly)$/.test((a.length > b.length ? a : b).slice(short))) return true;
  if (short < 6) return false;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1]! + 1, row[j]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]! <= (long >= 9 ? 2 : 1);
}
/** Heaviest common subsequence: words both lines say in the same order. */
function common(a: string[], b: string[]): string[] {
  const s = Array.from({ length: a.length + 1 }, () => new Float64Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    s[i]![j] = Math.max(s[i + 1]![j]!, s[i]![j + 1]!, same(a[i]!, b[j]!) ? weight(a[i]!) + s[i + 1]![j + 1]! : 0);
  const out: string[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (same(a[i]!, b[j]!) && s[i]![j]! === weight(a[i]!) + s[i + 1]![j + 1]!) { out.push(a[i]!); i++; j++; }
    else if (s[i + 1]![j]! >= s[i]![j + 1]!) i++; else j++;
  }
  return out;
}
/** Is a an abandoned beginning of b? The last word may be cut off or changed. */
function falseStart(a: Line, b: Line): boolean {
  const n = a.words.length;
  if (n < 2 || n >= b.words.length) return false;
  let hit = 0;
  while (hit < n && same(a.words[hit]!, b.words[hit]!)) hit++;
  const last = a.words[n - 1]!, cut = hit === n - 1 && last.length >= 2 && b.words[hit]!.startsWith(last);
  const matched = a.words.slice(0, hit);
  if (hit === n || cut) return a.whole ? content(matched) >= 2 : n >= 3 || content(matched) >= 1;
  return !a.whole && hit === n - 1 && hit >= 3 && content(matched) >= 1;
}
function similarity(a: Line, b: Line) {
  const shared = common(a.words, b.words), m = total(shared), wa = total(a.words), wb = total(b.words);
  return { both: (2 * m) / (wa + wb || 1), part: m / (Math.min(wa, wb) || 1), content: content(shared), words: shared.length };
}

/** Gives repeated attempts at a line the same takeGroup. Works on wording and order only, so paraphrases with new words are missed. */
export function groupTakes(phrases: Phrase[], words: Word[]): Phrase[] {
  const byId = new Map(words.map((w) => [w.id, w]));
  const lines = phrases.map((p): Line => {
    const spoken = p.wordIds.map((id) => byId.get(id)!).filter((w) => !w.filler);
    const all = spoken.map((w) => bare(w.text)).filter(Boolean).map((t) => DIGITS[t] ?? t);
    let from = 0;
    while (from < all.length - 2 && OPENER.has(all[from]!)) from++;
    const last = spoken.at(-1);
    return { words: all.slice(from), start: p.start, end: p.end, whole: !!last && endsSentence(last.text) && !brokenOff(last.text) && !DANGLING.has(bare(last.text)) };
  });
  const root = lines.map((_, i) => i);
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
  const join = (i: number, j: number) => { const a = find(i), b = find(j); root[Math.max(a, b)] = Math.min(a, b); };
  // Only pairs sharing two content words are worth comparing; an index finds them without trying every pair.
  const uses = new Map<string, Set<number>>();
  lines.forEach((l, i) => { for (const w of l.words) if (!STOP.has(w)) uses.set(w, (uses.get(w) ?? new Set()).add(i)); });
  const alike = new Map<string, Set<number>>();
  for (const w of uses.keys()) { const at = new Set<number>(); for (const [v, ls] of uses) if (same(w, v)) for (const i of ls) at.add(i); alike.set(w, at); }
  const nearly: [number, number][] = [];
  for (let j = 1; j < lines.length; j++) {
    const shared = new Uint8Array(j);
    for (const w of new Set(lines[j]!.words)) for (const i of alike.get(w) ?? []) if (i < j) shared[i]!++;
    for (let i = j - 1; i >= 0; i--) {
      const a = lines[i]!, b = lines[j]!, apart = b.start - a.end;
      if (apart > 900) break;
      if (j - i <= 5 && apart < 45 && falseStart(a, b)) { join(i, j); continue; }
      if (shared[i]! < 2) continue;
      const s = similarity(a, b), far = apart > 180 ? 0.1 : 0;
      if (s.content < 2 || s.words < 3) continue;
      if (s.both >= 0.7 + far || (s.part >= 0.85 + far && s.content >= 3)) join(i, j);
      // Reworded retakes: many topic words in the same order is not a coincidence.
      else if (s.content >= 5 && s.both >= 0.45 + far) join(i, j);
      else if (s.both >= 0.5 && apart < 180) nearly.push([i, j]);
    }
  }
  // A looser match counts when the neighbouring line was clearly repeated too.
  for (const [i, j] of nearly) if ([-1, 1].some((d) => lines[i + d] && lines[j + d] && i + d !== j && find(i + d) === find(j + d))) join(i, j);
  const members = new Map<number, number>();
  lines.forEach((_, i) => members.set(find(i), (members.get(find(i)) ?? 0) + 1));
  const names = new Map<number, string>();
  return phrases.map((p, i) => {
    const r = find(i);
    if (members.get(r)! < 2) return p;
    if (!names.has(r)) names.set(r, `t${names.size + 1}`);
    return { ...p, takeGroup: names.get(r)! };
  });
}
