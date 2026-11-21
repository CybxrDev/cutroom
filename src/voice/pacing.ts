/** How a script is spoken: which lines go together in one take, and how long the voice rests after each. */
import type { Mark } from "./script.ts";
import { endsSentence } from "./sound.ts";

/** Lines in one take. More of them would carry the tone further, but a voice model gets careless with long texts. */
const MOST = 4, LETTERS = 220;

/** Groups neighbouring lines, by index. A line marked alone stands apart, and a pause that was asked for begins a new group. */
export function groups(texts: string[], marks: Mark[]): number[][] {
  const runs: number[][] = [[]];
  texts.forEach((_, i) => { const a = marks[i - 1], b = marks[i]; if (i && (a?.alone || b?.alone || a?.after !== undefined || b?.before !== undefined)) runs.push([]); runs.at(-1)!.push(i); });
  return runs.flatMap((run) => {
    const size = (x: number[]) => x.reduce((n, i) => n + texts[i]!.length + 1, 0);
    // Shared out evenly, so that no line is left over by itself.
    for (let k = Math.ceil(run.length / MOST); ; k++) {
      const parts = Array.from({ length: k }, (_, j) => run.slice(Math.round(j * run.length / k), Math.round((j + 1) * run.length / k))).filter((x) => x.length);
      if (k >= run.length || parts.every((x) => x.length === 1 || x.length <= MOST && size(x) <= LETTERS)) return parts;
    }
  });
}

/** Seconds of silence. `REST` is the least and most of what a voice does by itself between two sentences; the others stand where it had no chance to. */
const REST = [0.3, 0.6] as const, NEXT = 0.45, BEFORE_ALONE = 0.7, AFTER_ALONE = 0.55, WITHIN = 0.06;
/** The silence after a line: what the writer asked for, or else what sounds natural there. */
export function pauseAfter(text: string, mark: Mark, next: Mark | undefined, rest: number | undefined): number {
  const asked = Math.max(mark.after ?? -1, next?.before ?? -1);
  if (asked >= 0) return asked;
  if (next?.alone) return BEFORE_ALONE;
  if (mark.alone) return AFTER_ALONE;
  // A line that is half a sentence runs on into the next one.
  if (!endsSentence(text)) return Math.min(REST[0], Math.max(WITHIN, rest ?? WITHIN * 2));
  return Math.min(REST[1], Math.max(REST[0], rest ?? NEXT));
}
