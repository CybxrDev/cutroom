/** How much there is to work with, before any choice is made. */
import type { Transcript } from "../core/schema.ts";
import { sec } from "./text.ts";

/** Pauses longer than this are cut in short formats. */
const PAUSE = 0.3;
/** Seconds of speech once each repeated line is said once, without fillers and long pauses. The most an edit can hold without repeating itself. */
export function uniqueSpeech(t: Transcript): number {
  const byId = new Map(t.words.map((w) => [w.id, w])), lines = new Map<string, number>();
  for (const p of t.phrases) {
    const ws = p.wordIds.flatMap((id) => { const w = byId.get(id); return w && !w.filler ? [w] : []; }), key = p.takeGroup ? `take ${p.takeGroup}` : p.id;
    const length = ws.reduce((n, w, i) => n + w.end - w.start + (i ? Math.min(PAUSE, Math.max(0, w.start - ws[i - 1]!.end)) : 0), 0);
    lines.set(key, Math.max(lines.get(key) ?? 0, length));
  }
  return [...lines.values()].reduce((a, b) => a + b, 0);
}
/** Says it for one transcript, and against a wished length for all of them together. */
export function enough(t: Transcript, all: Iterable<Transcript>, target?: number): string {
  const list = [...all], here = uniqueSpeech(t), total = list.reduce((n, x) => n + uniqueSpeech(x), 0);
  const said = `At most ${sec(here)}s of speech here once repeats, fillers and long pauses are out${list.length > 1 ? `, ${sec(total)}s in all recordings` : ""}.`;
  if (target === undefined) return said;
  return `${said} ${total < target ? `That cannot fill ${sec(target)}s without repeating something. Tell the user now: offer a shorter video, or ask for more footage, or fill with footage that needs no speech.` : total < target * 1.4 ? `That is barely enough for ${sec(target)}s: nearly every line would have to be used.` : `Enough to choose from for ${sec(target)}s.`}`;
}
