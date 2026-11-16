/** Finds out which line of a script a line of its next version was. */
import { alike, tokens, worth } from "./words.ts";

type Line = { text: string; phrase: string };
/** Lines with less in common than this are different lines. */
const LIKE = 0.35, SAME = 1000;

/**
 * Pairs of indexes, old and new, in order. Lines with the same phrase stayed. Between them, lines are paired by the words they share; what then stands
 * alone in the same place, one old line and one new, is taken for a line that was written anew. All others have no partner.
 */
export function pairLines(then: Line[], now: Line[]): [number, number][] {
  const before = new Set(then.map((l) => l.phrase)), after = new Set(now.map((l) => l.phrase)), n = then.length, m = now.length;
  const read = (l: Line) => tokens(l.text.split(" ")).map((t) => t.key), said = now.map((l) => (before.has(l.phrase) ? [] : read(l))), known = new Set(said.flat()), spelled = new Map<string, string>();
  const spell = (k: string) => { let s = spelled.get(k); if (s === undefined) spelled.set(k, s = known.has(k) ? k : [...known].find((x) => alike(k, x)) ?? k); return s; };
  const was = then.map((l) => (after.has(l.phrase) ? [] : read(l).map(spell))), size = (keys: string[]) => keys.reduce((s, k) => s + worth(k), 0), sizes = said.map(size);
  const likeness = (i: number, j: number) => {
    if (then[i]!.phrase === now[j]!.phrase) return SAME;
    const a = was[i]!, b = said[j]!;
    if (!a.length || !b.length) return 0;
    let row = new Float64Array(b.length + 1);
    for (const k of a) { const next = new Float64Array(b.length + 1); for (let x = 1; x <= b.length; x++) next[x] = Math.max(row[x]!, next[x - 1]!, k === b[x - 1] ? row[x - 1]! + worth(k) : 0); row = next; }
    const like = 2 * row[b.length]! / (size(a) + sizes[j]!);
    return like >= LIKE ? like : 0;
  };
  const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1)), like = then.map((_, i) => Float64Array.from(now, (_, j) => likeness(i, j)));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, like[i]![j]! && like[i]![j]! + best[i + 1]![j + 1]!);
  const pairs: [number, number][] = [];
  let i = 0, j = 0, a = 0, b = 0;
  /** What is left between two pairs. */
  const between = (toI: number, toJ: number) => { if (toI - a === 1 && toJ - b === 1 && !after.has(then[a]!.phrase) && !before.has(now[b]!.phrase)) pairs.push([a, b]); };
  while (i < n && j < m) {
    const l = like[i]![j]!;
    if (l && best[i]![j] === l + best[i + 1]![j + 1]!) { between(i, j); pairs.push([i, j]); a = ++i; b = ++j; }
    else if (best[i]![j] === best[i + 1]![j]!) i++; else j++;
  }
  between(n, m);
  return pairs;
}
