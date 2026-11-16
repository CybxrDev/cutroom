/** Compares a written script with what was said. Both are turned into tokens that look the same however a word was spelled: "10k", "10,000" and "ten thousand". */
import { same, weight } from "../analyze/text.ts";

export type Token = { key: string; /** Indexes of the words it comes from. */ words: number[] };
/** Without what every object has, such as "constructor", which people do say. */
const table = <T>(entries: Record<string, T>): Record<string, T> => Object.assign(Object.create(null), entries);
const SMALL = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = ["", "", ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ")];
const SCALE = table({ hundred: 100, k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9 });
/** Usual mishearings of words that scripts about games are full of. */
const SOUNDS_LIKE = table({ gooey: "gui", gooeys: "guis", versus: "vs", okay: "ok", doctor: "dr", mister: "mr", etcetera: "etc" });
const UNIT = new Set("dollar dollars euro euros pound pounds percent".split(" "));
const number = (s: string) => /^\d[\d,]*(\.\d*)?$|^\.\d+$/.test(s) ? String(Number(s.replace(/,/g, ""))) : s;
const isNumber = (s?: string) => s !== undefined && /^\d+(\.\d+)?$/.test(s);

export function tokens(words: string[]): Token[] {
  const out: (Token & { /** As written, while more digits may follow. */ raw?: string; tens?: boolean })[] = [];
  const add = (key: string, i: number, extra: object = {}) => { if (key) out.push({ key, words: [i], ...extra }); };
  words.forEach((word, i) => {
    const last = out.at(-1), joins = last?.words.at(-1) === i - 1 ? last : undefined;
    let t = word.toLowerCase().replace(/’/g, "'").replace(/[$€£%]/g, "").replace(/^(\d{1,2}):(\d\d)\b/, "$1.$2").replace(/:$/, "").replace(/^:(?=\d)/, ".");
    // Speech recognition writes "10 ,000" and "2 .0" as two words.
    const more = /^[.,]\d+/.exec(t);
    if (more && joins?.raw !== undefined) {
      joins.raw += more[0]; joins.key = number(joins.raw); joins.words.push(i);
      t = t.slice(more[0].length).replace(/^[^\p{L}]+/u, "");
      if (t) add(t.replace(/[^\p{L}\p{N}]+/gu, ""), i);
      return;
    }
    t = t.replace(/^[^\p{L}\p{N}#.]+|[^\p{L}\p{N}+]+$/gu, "").replace(/^\.(?!\d)/, "");
    const v = /^v\.?(\d[\d.]*)$/.exec(t), tip = /^#(\d+)$/.exec(t), unit = /^(\d[\d.,]*)([a-z]+)$/.exec(t);
    if (v) { if (joins?.key !== "version") add("version", i); return add(number(v[1]!), i, { raw: v[1] }); }
    if (tip) { add("number", i); return add(tip[1]!, i); }
    if (unit && !/^(st|nd|rd|th)$/.test(unit[2]!)) {
      if (SCALE[unit[2]!]) return add(String(+(Number(number(unit[1]!)) * SCALE[unit[2]!]!).toPrecision(12)), i);
      add(number(unit[1]!), i); return add(unit[2]!, i);
    }
    if (/^[\d.,]*\d$/.test(t)) return add(number(t), i, { raw: t });
    const bare = t.replace(/[^\p{L}\p{N}]+/gu, ""), plain = SOUNDS_LIKE[bare] ?? bare, small = SMALL.indexOf(plain), tens = TENS.indexOf(plain || "-");
    if (joins && isNumber(joins.key) && SCALE[plain] && plain.length > 1) { joins.key = String(+(Number(joins.key) * SCALE[plain]!).toPrecision(12)); joins.words.push(i); delete joins.raw; return; }
    if (joins && isNumber(joins.key) && UNIT.has(plain)) { joins.words.push(i); return; }
    if (small > 0 && small < 10 && joins?.tens) { joins.key = String(Number(joins.key) + small); joins.words.push(i); joins.tens = false; return; }
    if (small >= 0) return add(String(small), i);
    if (tens > 1) return add(String(tens * 10), i, { tens: true });
    add(plain, i);
  });
  return out.map(({ key, words: ws }) => ({ key, words: ws }));
}

export const alike = (a: string, b: string) => a === b || !/\d/.test(a + b) && same(a, b);
export const worth = (key: string) => /\d/.test(key) ? 1 : Math.max(0.4, weight(key));
export const total = (line: Token[]) => line.reduce((n, t) => n + worth(t.key), 0);

type Vocabulary = { ids: Int32Array; keys: string[]; letters: Int32Array; /** For each script word, where in the recording it is said. */ places: Map<string, Int32Array> };
const vocabularies = new WeakMap<Token[], Vocabulary>();
/** One bit for each letter that occurs. */
const lettersOf = (s: string) => { let bits = 0; for (let i = 0; i < s.length; i++) bits |= 1 << (s.charCodeAt(i) & 31); return bits; };
const ones = (n: number) => { let c = 0; for (; n; n &= n - 1) c++; return c; };
/** Comparing spellings is slow, so each script word is compared once with each different word of the recording. */
function vocabulary(said: Token[]): Vocabulary {
  let v = vocabularies.get(said);
  if (!v) { const at = new Map<string, number>(), ids = Int32Array.from(said, (t) => { let i = at.get(t.key); if (i === undefined) at.set(t.key, i = at.size); return i; }), keys = [...at.keys()]; v = { ids, keys, letters: Int32Array.from(keys, lettersOf), places: new Map() }; vocabularies.set(said, v); }
  return v;
}
function placesOf(key: string, v: Vocabulary): Int32Array {
  let found = v.places.get(key);
  if (!found) {
    // What `same` allows, settled for nearly every pair without comparing letter by letter: two letters may differ, in short words one, and each changes two bits at most.
    const mine = lettersOf(key), n = key.length, hit = new Uint8Array(v.keys.length), out: number[] = [];
    v.keys.forEach((k, i) => {
      const long = Math.max(n, k.length), short = Math.min(n, k.length);
      if (long - short > 2 || short < 6 && k !== key && !k.startsWith(key) && !key.startsWith(k) || ones(mine ^ v.letters[i]!) > (long >= 9 ? 4 : 2)) return;
      hit[i] = Number(alike(key, k));
    });
    v.ids.forEach((id, j) => { if (hit[id]) out.push(j); });
    v.places.set(key, found = Int32Array.from(out));
  }
  return found;
}

export type Match = { /** Pairs of token indexes: script, said. */ pairs: [number, number][]; score: number; coverage: number };
/** The stretch of speech that says this line best. `price[j]` is what it costs to go on from said token j-1 to j: a long pause, or a barrier. `taken` marks said tokens that belong to another line already. */
export function find(line: Token[], said: Token[], price: ArrayLike<number>, taken?: Uint8Array): Match | undefined {
  const n = line.length, m = said.length, w = line.map((t) => worth(t.key)), v = vocabulary(said), end = m + 1;
  let above = new Float64Array(m + 1), row = new Float64Array(m + 1), bestI = 0, bestJ = 0, best = 0;
  // Nearly all cells are 0. `live` lists the others of the row above, in order; only they and the places where the word is said can lead to more.
  let live = new Int32Array(m + 1), next = new Int32Array(m + 1), lives = 0;
  // 0 start, 1 match, 2 script word left out, 3 extra word said, 4 match that starts afresh
  const from = new Uint8Array((n + 1) * (m + 1));
  for (let i = 1; i <= n; i++) {
    const skip = 0.6 * w[i - 1]!, places = placesOf(line[i - 1]!.key, v);
    let count = 0, a = 0, b = 0;
    for (let j = 0; ;) {
      while (a < lives && live[a]! <= j) a++;
      while (b < places.length && places[b]! < j) b++;
      j = j && row[j]! > 0 && j < m ? j + 1 : Math.min(a < lives ? live[a]! : end, b < places.length ? places[b]! + 1 : end);
      if (j === end) break;
      const cost = price[j - 1]!, before = above[j - 1]! - cost, hit = places[b] === j - 1 && !taken?.[j - 1] ? Math.max(0, before) + w[i - 1]! : 0, out = above[j]! - skip, extra = row[j - 1]! - 0.3 - cost;
      const top = Math.max(0, hit, out, extra);
      if (top <= 0) continue;
      row[j] = top; next[count++] = j;
      from[i * (m + 1) + j] = top === hit ? before > 0 ? 1 : 4 : top === out ? 2 : 3;
      if (top > best + 1e-9) { best = top; bestI = i; bestJ = j; }
    }
    for (let k = 0; k < lives; k++) above[live[k]!] = 0;
    [above, row, live, next, lives] = [row, above, next, live, count];
  }
  if (!best) return undefined;
  const pairs: [number, number][] = [];
  for (let i = bestI, j = bestJ, k; i > 0 && j > 0 && (k = from[i * (m + 1) + j]!);) { if (k === 1 || k === 4) { pairs.push([i - 1, j - 1]); if (k === 4) break; i--; j--; } else if (k === 2) i--; else j--; }
  return { pairs: pairs.reverse(), score: best, coverage: pairs.reduce((s, [i]) => s + w[i]!, 0) / (total(line) || 1) };
}
export const WALL = 1000;

const letters = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** Share of letters two spellings have in common, in order. */
function likeness(a: string, b: string): number {
  if (!a || !b) return 0;
  let row = new Uint16Array(b.length + 1);
  for (const c of a) { const next = new Uint16Array(b.length + 1); for (let j = 1; j <= b.length; j++) next[j] = c === b[j - 1] ? row[j - 1]! + 1 : Math.max(row[j]!, next[j - 1]!); row = next; }
  return 2 * row[b.length]! / (a.length + b.length);
}

/**
 * Which written words each said word stands for. Where the two differ but are plainly the same thing ("cut rum" for "Cutroom", "10 ,000" for "10k"), they are paired as a group.
 * Where the speaker said something else, nothing is paired: captions must show what is heard. `free(j)` tells whether said token j runs on from the one before it and is not used yet.
 */
export function pairUp(script: string[], line: Token[], heard: string[], said: Token[], pairs: [number, number][], free: (j: number) => boolean = () => true): { script: number[]; said: number[] }[] {
  const groups: { script: number[]; said: number[] }[] = [], span = (xs: Token[]) => [...new Set(xs.flatMap((t) => t.words))];
  if (!pairs.length) return groups;
  // A misheard first or last word is next to the words that matched.
  let i = 0, j = pairs[0]![1];
  while (j > 0 && pairs[0]![1] - j < pairs[0]![0] && free(j) && free(j - 1)) j--;
  const between = (toI: number, toJ: number) => {
    const a = span(line.slice(i, toI)), b = span(said.slice(j, toJ));
    if (!a.length || !b.length || a.length > 6 || b.length > 6) return;
    if (likeness(a.map((x) => letters(script[x]!)).join(""), b.map((x) => letters(heard[x]!)).join("")) < 0.6) return;
    if (a.length === b.length) a.forEach((x, k) => groups.push({ script: [x], said: [b[k]!] })); else groups.push({ script: a, said: b });
  };
  for (const [x, y] of pairs) { between(x, y); groups.push({ script: line[x]!.words, said: said[y]!.words }); i = x + 1; j = y + 1; }
  let end = j;
  while (end < said.length && end - j < line.length - i && free(end)) end++;
  between(line.length, end);
  // Groups that share a word, such as both halves of "v2.0", are one.
  const out: typeof groups = [];
  for (const g of groups) {
    const last = out.at(-1);
    if (last && (g.script.some((x) => last.script.includes(x)) || g.said.some((x) => last.said.includes(x)))) { last.script = [...new Set([...last.script, ...g.script])]; last.said = [...new Set([...last.said, ...g.said])]; }
    else out.push({ script: [...g.script], said: [...g.said] });
  }
  return out;
}
