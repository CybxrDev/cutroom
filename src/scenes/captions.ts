import type { Timeline, Transcript } from "../core/schema.ts";
import { outputDuration, outputWords } from "../core/time.ts";

/** Times are seconds from the start of the page. */
export type CaptionWord = { text: string; start: number; end: number; emphasis: boolean };
export type CaptionPage = { start: number; end: number; words: CaptionWord[] };

const PAUSE = 0.6, LINGER = 0.35, MAX_CHARS = 26;
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Groups the spoken words that survive the cut into short on-screen pages. */
export function captionPages(t: Timeline, transcripts: Map<string, Transcript>): CaptionPage[] {
  const c = t.captions;
  if (!c.enabled) return [];
  const emphasized = new Set(c.emphasize.flatMap((e) => [e, plain(e)]).filter(Boolean));
  const words = outputWords(t, transcripts)
    .filter((w) => !(c.hideFillers && w.filler))
    .map((w) => { const key = `${w.mediaId}:${w.id}`; const text = (c.corrections[key] ?? w.text).trim(); return { text, start: w.start, end: w.end, emphasis: emphasized.has(key) || emphasized.has(plain(text)) }; })
    .filter((w) => w.text);
  const groups: (typeof words)[] = [];
  for (const w of words) {
    const g = groups.at(-1), last = g?.at(-1);
    const fits = g && last && g.length < c.maxWords && !(g.length > 1 && /[,;:]$/.test(last.text)) && w.start - last.end < PAUSE && !/[.!?…]["')\]]?$/.test(last.text) && [...g, w].reduce((n, x) => n + x.text.length + 1, 0) <= MAX_CHARS;
    if (fits) g.push(w); else groups.push([w]);
  }
  const { fps } = t.format, total = outputDuration(t), snap = (x: number) => Math.round(x * fps) / fps;
  return groups.map((g, i) => {
    const start = snap(g[0]!.start);
    const end = Math.max(start + 1 / fps, snap(Math.min(groups[i + 1]?.[0]!.start ?? total, g.at(-1)!.end + LINGER, total)));
    // On whole frames, so a highlight is never more than half a frame off; rounded so float noise does not defeat the cache.
    const at = (x: number) => Math.round(Math.max(0, snap(x) - start) * 10_000) / 10_000;
    return { start, end, words: g.map((w) => ({ ...w, start: at(w.start), end: at(w.end) })) };
  });
}
