/** Stands before everything that turns an edit into sound, pictures or text: what the user asked to have bleeped is covered there, or nothing is made. */
import { isOutdated, refresh } from "../analyze/index.ts";
import { fits, footageUsed, readable, uncovered } from "../core/masks.ts";
import type { Media, Project, Timeline, Transcript } from "../core/schema.ts";
import { getProject, getTranscript } from "../core/store.ts";
import { getSpelling } from "../voice/index.ts";
import { maskSpans } from "./words.ts";
import type { MaskSound } from "./words.ts";

/** Seconds around what plays that count too: fades, and the handles of an editor's copies. */
const NEAR = 1.2;
const list = (xs: string[]) => [...new Set(xs)].slice(0, 6).map((x) => `"${x}"`).join(", ");

/** Throws, with what to do, unless every word that must not be heard or read is covered as the footage is now. Returns what could not be checked. */
export async function checkCovered(projectId: string, t: Timeline): Promise<string[]> {
  const { masks = [], hidden = [] } = t.audio, unknown: string[] = [];
  if (!masks.length && !hidden.length) return [];
  const project = await getProject(projectId), used = footageUsed(t), words = list([...hidden.map((h) => h.text), ...masks.flatMap((m) => m.text ?? [])]) || "the masked words";
  const stop = (why: string, todo: string): never => { throw new Error(`Stopped, because a bleeped word could be heard or read. ${why} ${todo}`); };
  for (const [id, parts] of used) {
    const media = project.media.find((m) => m.id === id);
    if (!media?.hasAudio) continue;
    const now = await refresh(projectId, id), mine = masks.filter((m) => m.mediaId === id), heard = parts.some((p) => p.heard), redo = `Import ${now.path} again with import_media, with replace_transcript: true`;
    if (isOutdated(projectId, id)) stop(`The file of ${id} changed after it was transcribed, so nobody knows where to find ${words} in it now.`, `${redo}, then mask the words again with revise_edit and render that version.`);
    const tr = await getTranscript(projectId, id);
    if (!tr) {
      if (mine.length) stop(`Words of ${id} are to be covered, but it has no transcript to find them in.`, "Import the file again with import_media, or take the mask off.");
      if (heard && !["music", "sfx"].includes(now.role)) stop(`${id} is heard in this edit and has no transcript, so it was not searched for ${words}.`, `Import ${now.path} with import_media and model "turbo", or set its volume to 0.`);
      if (heard) unknown.push(`${id} was not searched for ${words}: it has no transcript. Listen to it once.`);
      continue;
    }
    const again = `Mask ${words === "the masked words" ? "them" : words} again with revise_edit, by word or by the ids in read_transcript, and render that version.`, byId = new Map(tr.words.map((w) => [w.id, w]));
    const wrong = mine.filter((m) => !fits(t, m, byId.get(m.word)));
    if (wrong.length) stop(`The transcript of ${id} is not the one the mask was made with: ${wrong.slice(0, 3).map((m) => `${m.word} ${m.text === undefined ? "is another word now" : `was "${m.text}"`}`).join(", ")}.`, again);
    const spelling = await getSpelling(projectId, tr), plays = (i: number) => parts.some((p) => tr.words[i]!.end > p.start - NEAR && tr.words[i]!.start < p.end + NEAR), way = (w: string) => spelling.get(w);
    const open = uncovered(t, tr, way).filter((x) => x.use.some(plays));
    if (open.length) stop(`${id} has uses that are not covered: ${open.slice(0, 5).map((x) => `"${x.hidden.text}" at ${tr.words[x.use[0]!]!.id}`).join(", ")}.`, again);
    const seen = readable(t, tr, way).filter(plays);
    if (seen.length) stop(`Captions show it at ${seen.slice(0, 5).map((i) => `${id}:${tr.words[i]!.id}`).join(", ")}.`, again);
  }
  return unknown;
}

export type Cover = { start: number; end: number; sound: MaskSound };
/** Where words must not be heard, by media, in source time. */
export async function coverTimes(t: Timeline, media: (id: string) => Media | undefined, words: (id: string) => Promise<Transcript["words"] | undefined>, signal?: AbortSignal): Promise<Map<string, Cover[]>> {
  const out = new Map<string, Cover[]>(), used = footageUsed(t);
  for (const ms of Map.groupBy(t.audio.masks ?? [], (m) => `${m.sound} ${m.mediaId}`).values()) {
    const { mediaId, sound } = ms[0]!, m = media(mediaId);
    if (!m?.hasAudio || !used.has(mediaId)) continue;
    const said = await words(mediaId);
    // A word that must not be heard is never let through quietly.
    if (!said) throw new Error(`Words of "${mediaId}" are to be covered, but it has no transcript to find them in. Import the file again, or remove the mask.`);
    out.set(mediaId, [...out.get(mediaId) ?? [], ...(await maskSpans(m, said, ms.map((x) => x.word), signal ? { signal } : {})).map((s) => ({ start: s.start, end: s.end, sound }))]);
  }
  return out;
}
/** Two recordings of one moment hold the same word, whether or not the second one's transcript has it. Heard together, only one of them beeps. */
export function coverBoth(t: Timeline, covers: Map<string, Cover[]>, media: (id: string) => Media | undefined, words: (id: string) => Transcript["words"] | undefined): Map<string, Cover[]> {
  const out = new Map([...covers].map(([id, c]) => [id, [...c]]));
  for (const c of t.main) {
    const other = c.secondary?.mediaId;
    if (!other || other === c.mediaId || c.freeze) continue;
    const sides = [{ id: c.mediaId, from: c.in, volume: c.volume }, { id: other, from: c.secondary!.in ?? c.in, volume: c.secondary!.volume }];
    for (const [a, b] of [sides, sides.toReversed()] as [(typeof sides)[number], (typeof sides)[number]][]) for (const x of covers.get(a.id) ?? []) {
      const start = x.start - a.from + b.from, end = x.end - a.from + b.from;
      if (!media(b.id)?.hasAudio || x.end <= a.from || x.start >= a.from + c.out - c.in || end <= 0) continue;
      if (!b.volume && !words(b.id)?.some((w) => w.end > start && w.start < end)) continue;
      if (!out.get(b.id)?.some((y) => y.start <= start + 0.02 && y.end >= end - 0.02)) out.set(b.id, [...out.get(b.id) ?? [], { start: Math.max(0, start), end, sound: a.volume ? "mute" : x.sound }]);
    }
  }
  return out;
}
