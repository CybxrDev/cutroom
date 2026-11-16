import type { Timeline, Transcript } from "../core/schema.ts";
import { outputDuration, resolveAnchor } from "../core/time.ts";

export type Chapter = { at: number; title: string };
/** YouTube Help, "Video chapters" (answer 9884579): the first at 00:00, at least three in ascending order, each at least 10 seconds. */
export const CHAPTER_RULES = { min: 3, seconds: 10 };

export const clock = (s: number) => { const n = Math.floor(s + 1e-6), two = (v: number) => String(v).padStart(2, "0"), h = Math.floor(n / 3600); return `${h ? `${h}:` : ""}${two(Math.floor(n / 60) % 60)}:${two(n % 60)}`; };
const oneLine = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Where the edit itself starts a section: its chapter cards. */
export function sections(t: Timeline, transcripts: Map<string, Transcript>): Chapter[] {
  return t.overlays.flatMap((o) => {
    if (o.type !== "scene" || !/chapter/.test(o.scene)) return [];
    const at = resolveAnchor(t, o.at, transcripts), title = oneLine(o.props.title);
    return at === undefined || !title ? [] : [{ at, title }];
  }).sort((a, b) => a.at - b.at);
}

/**
 * Chapters in the form YouTube accepts, or none with the reason. Times are printed in whole seconds, so lengths are checked on those.
 * `given` chapters are the caller's; without them the edit's chapter cards are used.
 */
export function chapters(t: Timeline, transcripts: Map<string, Transcript>, given?: Chapter[]): { chapters: Chapter[]; notes: string[] } {
  const total = outputDuration(t), notes: string[] = [], floor = (s: number) => Math.floor(s + 1e-6);
  const wanted = (given ?? sections(t, transcripts)).map((c) => ({ at: floor(c.at), title: oneLine(c.title) })).filter((c) => c.title).sort((a, b) => a.at - b.at);
  const none = (why: string) => ({ chapters: [], notes: [...notes, why] });
  if (!wanted.length) return none("No chapters: the edit has no chapter cards. For a long video, give chapters with times and titles.");
  const late = wanted.find((c) => c.at < 0 || c.at >= total);
  if (late) return none(`No chapters: "${late.title}" starts at ${late.at}s, outside the video of ${total.toFixed(1)}s.`);
  // A short cold open belongs to the first chapter, since nothing under ten seconds may stand alone.
  if (wanted[0]!.at < CHAPTER_RULES.seconds) wanted[0]!.at = 0; else wanted.unshift({ at: 0, title: "Intro" });
  const kept: Chapter[] = [];
  for (const [i, c] of wanted.entries()) {
    const end = wanted.slice(i + 1).map((x) => x.at).find((x) => x - c.at >= CHAPTER_RULES.seconds) ?? floor(total);
    if (kept.length && c.at - kept.at(-1)!.at < CHAPTER_RULES.seconds || end - c.at < CHAPTER_RULES.seconds) { notes.push(`Chapter "${c.title}" at ${clock(c.at)} was left out: chapters must last at least ${CHAPTER_RULES.seconds} seconds.`); continue; }
    kept.push(c);
  }
  return kept.length < CHAPTER_RULES.min || kept[0]!.at !== 0 ? none(`No chapters: YouTube needs at least ${CHAPTER_RULES.min} of ${CHAPTER_RULES.seconds} seconds or more, and this edit has ${kept.length}.`) : { chapters: kept, notes };
}
export const chapterText = (c: Chapter[]) => c.map((x) => `${clock(x.at)} ${x.title}`).join("\n");
