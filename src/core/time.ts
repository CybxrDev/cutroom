import type { Anchor, Clip, Timeline, Transcript, Word } from "./schema.ts";

/** The end of a sentence, in any script that has signs for it. */
export const ENDS_SENTENCE = /[.!?…。！？｡।॥؟۔]["'”’)\]」』]*$/u;

export type Span = { clip: Clip; index: number; start: number; end: number; startFrame: number; endFrame: number };
/** Where each main clip lands in the output, snapped to whole frames so audio and video cannot drift. Transitions never change timing. */
export function clipSpans(t: Timeline): Span[] {
  const { fps } = t.format;
  let exact = 0;
  return t.main.map((clip, index) => {
    const startFrame = Math.round(exact * fps);
    exact += (clip.out - clip.in) / clip.speed;
    const endFrame = Math.max(startFrame + 1, Math.round(exact * fps));
    return { clip, index, startFrame, endFrame, start: startFrame / fps, end: endFrame / fps };
  });
}
export const outputDuration = (t: Timeline) => clipSpans(t).at(-1)?.end ?? 0;
export const sourceToOutput = (s: Span, source: number) => s.start + (source - s.clip.in) / s.clip.speed;
export const outputToSource = (s: Span, out: number) => s.clip.in + (out - s.start) * s.clip.speed;

export type OutputWord = Word & { mediaId: string; clipId: string; sourceStart: number };
type Index = { byId: Map<string, Word>; mids: Float64Array; sorted: boolean };
const indexes = new WeakMap<Word[], Index>();
/** Transcripts are never changed in place, so each is indexed once. */
function indexOf(words: Word[]): Index {
  let x = indexes.get(words);
  if (!x) {
    const mids = Float64Array.from(words, (w) => (w.start + w.end) / 2);
    indexes.set(words, x = { byId: new Map(words.map((w) => [w.id, w])), mids, sorted: mids.every((m, i) => i === 0 || m >= mids[i - 1]!) });
  }
  return x;
}
function wordsBetween(words: Word[], from: number, to: number): Word[] {
  const { mids, sorted } = indexOf(words);
  if (!sorted) return words.filter((_, i) => mids[i]! >= from && mids[i]! < to);
  const first = (t: number) => { let a = 0, b = mids.length; while (a < b) { const m = (a + b) >> 1; if (mids[m]! < t) a = m + 1; else b = m; } return a; };
  return words.slice(first(from), first(to));
}
/** The one source whose speech carries a clip: the louder of its two, preferring one that has words. Muted sources never count. */
function speech(clip: Clip, transcripts: Map<string, Transcript>) {
  if (clip.freeze) return undefined;
  const two = clip.layout.type === "split" || clip.layout.type === "pip" ? clip.secondary : undefined;
  return [
    { mediaId: clip.mediaId, volume: clip.volume, shift: 0 },
    ...(two?.mediaId && two.mediaId !== clip.mediaId ? [{ mediaId: two.mediaId, volume: two.volume, shift: (two.in ?? clip.in) - clip.in }] : []),
  ].map((s) => ({ ...s, words: transcripts.get(s.mediaId)?.words ?? [] }))
    .filter((s) => s.volume > 0 && s.words.length)
    .sort((a, b) => b.volume - a.volume)[0];
}
/** Media ids whose transcripts this edit needs, including separate facecams. */
export const spokenMedia = (t: Timeline) => [...new Set(t.main.flatMap((c) => [c.mediaId, ...(c.secondary?.mediaId ? [c.secondary.mediaId] : [])]))];
/** Audible words that survive the cut, in output time. A word belongs to a clip when its midpoint is inside. */
export function outputWords(t: Timeline, transcripts: Map<string, Transcript>): OutputWord[] {
  return clipSpans(t).flatMap((s) => {
    const from = speech(s.clip, transcripts);
    if (!from) return [];
    return wordsBetween(from.words, s.clip.in + from.shift, s.clip.out + from.shift).map((w) => ({
      ...w, mediaId: from.mediaId, clipId: s.clip.id, sourceStart: w.start,
      start: Math.max(s.start, sourceToOutput(s, w.start - from.shift)), end: Math.min(s.end, sourceToOutput(s, w.end - from.shift)),
    }));
  });
}
/** Every use of one word in the edit, in output order. */
export function wordUses(t: Timeline, mediaId: string, word: string, transcripts: Map<string, Transcript>): { clipId: string; start: number; end: number }[] {
  const w = transcripts.get(mediaId) && indexOf(transcripts.get(mediaId)!.words).byId.get(word);
  if (!w) return [];
  return clipSpans(t).flatMap((s) => {
    if (s.clip.mediaId !== mediaId && s.clip.secondary?.mediaId !== mediaId) return [];
    const from = speech(s.clip, transcripts), mid = (w.start + w.end) / 2 - (from?.shift ?? 0);
    if (from?.mediaId !== mediaId || mid < s.clip.in || mid >= s.clip.out) return [];
    return [{ clipId: s.clip.id, start: Math.max(s.start, sourceToOutput(s, w.start - from.shift)), end: Math.min(s.end, sourceToOutput(s, w.end - from.shift)) }];
  });
}
/** Output time for an anchor, or undefined when its clip or word is no longer in the edit. */
export function resolveAnchor(t: Timeline, at: Anchor, transcripts: Map<string, Transcript>): number | undefined {
  if ("t" in at) return at.t;
  if ("word" in at) {
    const uses = wordUses(t, at.mediaId, at.word, transcripts), use = uses.find((u) => u.clipId === at.clip) ?? uses[0];
    return use && Math.max(0, use.start + at.offset);
  }
  const s = clipSpans(t).find((x) => x.clip.id === at.clip);
  return s && Math.max(0, s.start + at.offset);
}
