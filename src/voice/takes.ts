/** Matches the user's own recordings to a script: every attempt at each line, the best one, and lines nobody said. */
import { setImmediate } from "node:timers/promises";
import type { Transcript } from "../core/schema.ts";
import { ENDS_SENTENCE } from "../core/time.ts";
import type { Token } from "./words.ts";
import { find, pairUp, tokens, WALL } from "./words.ts";

export type Take = {
  mediaId: string; from: string; to: string; start: number; end: number; score: number; coverage: number;
  /** Words of the script that were not said, words said that are not in it, fillers, and the longest pause. */
  missing: string[]; extra: number; fillers: number; pause: number;
  /** The speaker does not stop where the line begins or ends, so a cut there is heard. */
  runsOn: boolean;
};
export type LineTakes = { line: number; text: string; /** Best first. */ takes: Take[]; state: "good" | "incomplete" | "missing" };
export type Matched = { lines: LineTakes[]; /** For each recording, how the script spells the words that were said. An empty text belongs to the word before it. */ spelling: Map<string, Record<string, string>> };

/** Below this share of a line it is not an attempt at the line. Below the second it is not all there. */
const ATTEMPT = 0.55, WHOLE = 0.85;

export function matchTakes(script: string[], recordings: Transcript[]): Matched {
  const work = matching(script, recordings);
  for (;;) { const r = work.next(); if (r.done) return r.value; }
}
/** The same, with pauses in which the server answers other calls. An hour of speech takes seconds. */
export async function matchTakesAside(script: string[], recordings: Transcript[]): Promise<Matched> {
  const work = matching(script, recordings);
  for (let from = performance.now(); ;) {
    const r = work.next();
    if (r.done) return r.value;
    if (performance.now() - from > 20) { await setImmediate(); from = performance.now(); }
  }
}
function* matching(script: string[], recordings: Transcript[]): Generator<void, Matched> {
  const lines = script.map((text) => { const words = text.split(" "); return { words, tokens: tokens(words) }; });
  const found: Take[][] = lines.map(() => []), spelling = new Map<string, Record<string, string>>();
  for (const [order, t] of recordings.entries()) {
    const words = t.words.filter((w) => !w.filler), heard = words.map((w) => w.text), said = tokens(heard);
    const time = (x: Token) => ({ start: words[x.words[0]!]!.start, end: words[x.words.at(-1)!]!.end });
    const pauses = said.map((x, j) => j ? time(x).start - time(said[j - 1]!).end : 0), price = Float64Array.from(pauses, (p) => p > 8 ? WALL : p > 3 ? 1.5 : p > 1 ? 0.3 : 0), taken = new Uint8Array(said.length);
    const spelled: Record<string, string> = {};
    spelling.set(t.mediaId, spelled);
    const look = (i: number) => find(lines[i]!.tokens, said, price, taken);
    const best: ReturnType<typeof look>[] = [], stale = new Set<number>();
    for (const i of lines.keys()) { best.push(look(i)); yield; }
    for (;;) {
      yield;
      // The clearest match first, so a short line does not claim part of a longer one that begins alike.
      let i = -1;
      best.forEach((m, k) => { if (m && !stale.has(k) && m.coverage >= ATTEMPT && (i < 0 || m.score - 1e-6 > best[i]!.score || Math.abs(m.score - best[i]!.score) < 1e-6 && m.coverage > best[i]!.coverage)) i = k; });
      // Words taken by other lines can only lower a score, so a line is looked for again only when its old score would still win.
      let again = -1;
      for (const k of stale) if ((i < 0 || best[k]!.score > best[i]!.score - 1e-5) && (again < 0 || best[k]!.score > best[again]!.score)) again = k;
      if (again >= 0) { best[again] = look(again); stale.delete(again); continue; }
      if (i < 0) break;
      const { pairs, coverage } = best[i]!, line = lines[i]!, hit = new Set(pairs.map(([a]) => a)), groups = pairUp(line.words, line.tokens, heard, said, pairs, (j) => !taken[j] && price[j] === 0);
      const paired = new Set(groups.flatMap((g) => g.said)), a = Math.min(...paired), b = Math.max(...paired);
      const first = said.findIndex((x) => x.words.includes(a)), last = said.findLastIndex((x) => x.words.includes(b));
      for (const g of groups) g.said.forEach((x, n) => { spelled[words[x]!.id] = n ? "" : g.script.map((s) => line.words[s]!).join(" "); });
      const written = new Set(groups.flatMap((g) => g.script)), missing = line.words.filter((_, n) => !written.has(n) && line.tokens.some((x, k) => x.words.includes(n) && !hit.has(k)));
      const from = words[a]!, to = words[b]!, extra = Array.from({ length: b - a + 1 }, (_, n) => a + n).filter((n) => !paired.has(n)).length;
      const fillers = t.words.filter((w) => w.filler && w.start >= from.start && w.end <= to.end).length, pause = Math.max(0, ...pauses.slice(first + 1, last + 1));
      const unclear = words.slice(a, b + 1).filter((w) => (w.confidence ?? 1) < 0.4).length, whole = missing.length ? coverage : 1;
      const joined = (x: number) => !!words[x] && !!words[x + 1] && words[x + 1]!.start - words[x]!.end < 0.5 && !ENDS_SENTENCE.test(words[x]!.text), runsOn = joined(a - 1) || joined(b);
      found[i]!.push({
        mediaId: t.mediaId, from: from.id, to: to.id, start: from.start, end: to.end, coverage: whole, missing, extra, fillers, pause, runsOn,
        // People repeat a line until it is right, so of equals the last one wins.
        score: 1 - 1.2 * (1 - whole) - 0.5 * extra / line.words.length - 0.05 * fillers - (pause > 0.7 ? 0.08 : 0) - (runsOn ? 0.1 : 0) - 0.2 * unclear / line.words.length + 0.04 * (order + from.start / (words.at(-1)!.end + 1)),
      });
      for (let j = first; j <= last; j++) taken[j] = 1;
      best.forEach((m, k) => { if (m && (k === i || m.pairs[0]![1] <= last && m.pairs.at(-1)![1] >= first)) stale.add(k); });
    }
  }
  return {
    spelling,
    lines: lines.map((l, i) => { const takes = found[i]!.sort((a, b) => b.score - a.score); return { line: i + 1, text: script[i]!, takes, state: !takes.length ? "missing" : takes[0]!.coverage < WHOLE ? "incomplete" : "good" }; }),
  };
}
