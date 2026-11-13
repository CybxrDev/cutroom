import type { Anchor, Clip, Timeline, Transcript, Word } from "./schema.ts";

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
/** The one source whose speech carries a clip: the louder of its two, preferring one that has words. Muted sources never count. */
function speech(clip: Clip, transcripts: Map<string, Transcript>) {
  const two = clip.layout.type === "split" || clip.layout.type === "pip" ? clip.secondary : undefined;
  return [
    { mediaId: clip.mediaId, volume: clip.volume, shift: 0 },
    ...(two?.mediaId && two.mediaId !== clip.mediaId ? [{ mediaId: two.mediaId, volume: two.volume, shift: (two.in ?? clip.in) - clip.in }] : []),
  ].map((s) => ({ ...s, words: transcripts.get(s.mediaId)?.words ?? [] }))
    .filter((s) => s.volume > 0 && s.words.length)
    .sort((a, b) => b.volume - a.volume)[0];
}
/** Audible words that survive the cut, in output time. A word belongs to a clip when its midpoint is inside. */
export function outputWords(t: Timeline, transcripts: Map<string, Transcript>): OutputWord[] {
  return clipSpans(t).flatMap((s) => {
    const from = speech(s.clip, transcripts);
    if (!from) return [];
    return from.words
      .filter((w) => { const mid = (w.start + w.end) / 2 - from.shift; return mid >= s.clip.in && mid < s.clip.out; })
      .map((w) => ({
        ...w, mediaId: from.mediaId, clipId: s.clip.id, sourceStart: w.start,
        start: Math.max(s.start, sourceToOutput(s, w.start - from.shift)), end: Math.min(s.end, sourceToOutput(s, w.end - from.shift)),
      }));
  });
}
/** Output time for an anchor, or undefined when its clip or word is no longer in the edit. */
export function resolveAnchor(t: Timeline, at: Anchor, transcripts: Map<string, Transcript>): number | undefined {
  if ("t" in at) return at.t;
  if ("clip" in at) {
    const s = clipSpans(t).find((x) => x.clip.id === at.clip);
    return s && Math.max(0, s.start + at.offset);
  }
  const w = outputWords(t, transcripts).find((x) => x.mediaId === at.mediaId && x.id === at.word);
  return w && Math.max(0, w.start + at.offset);
}
