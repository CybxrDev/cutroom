/** Tells whether two files are recordings of the same session, such as a camera and a screen recorder started together. */
import type { Media, Transcript } from "../core/schema.ts";

type Known = { transcripts: Map<string, Transcript> };
/** lag: how far `other` is ahead, so that the same moment is at t in `speaker` and at t + lag in `other`. */
export type Session = { lag: number; why: string };

/** Three words in a row, said only once, with the time of the first. */
function marks(t: Transcript): Map<string, number> {
  const ws = t.words.map((w) => w.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")), at = new Map<string, number>(), often = new Set<string>();
  for (let i = 0; i + 2 < ws.length; i++) { const k = ws.slice(i, i + 3).join(" "); if (at.has(k)) often.add(k); at.set(k, t.words[i]!.start); }
  for (const k of often) at.delete(k);
  return at;
}
const known = new WeakMap<Transcript, WeakMap<Transcript, Session | null>>();
/** The same words at a constant distance: both microphones heard the same speech. */
function heardTogether(a: Transcript, b: Transcript): Session | undefined {
  let mine = known.get(a);
  if (!mine) known.set(a, mine = new WeakMap());
  const had = mine.get(b);
  if (had !== undefined) return had ?? undefined;
  const x = marks(a), gaps = [...marks(b)].flatMap(([k, t]) => (x.has(k) ? [t - x.get(k)!] : [])).sort((p, q) => p - q), lag = gaps[gaps.length >> 1];
  const found = lag !== undefined && gaps.length >= 5 && gaps.filter((g) => Math.abs(g - lag) < 0.25).length >= 0.6 * gaps.length ? { lag: Math.abs(lag) < 0.03 ? 0 : Math.round(lag * 1000) / 1000, why: "hold the same speech" } : null;
  mine.set(b, found);
  return found ?? undefined;
}
export function recordedTogether(ctx: Known, speaker: Media, other: Media): Session | undefined {
  if (speaker.id === other.id || speaker.kind === "image" || other.kind !== "video" || ["broll", "music", "sfx"].includes(other.role)) return undefined;
  const a = ctx.transcripts.get(speaker.id), b = ctx.transcripts.get(other.id), heard = a && b && heardTogether(a, b);
  if (heard) return heard;
  // Two recorders started and stopped by hand: nearly the same length, which unrelated files rarely have.
  const long = Math.max(speaker.duration, other.duration);
  return long >= 20 && Math.abs(speaker.duration - other.duration) <= Math.min(5, Math.max(0.5, 0.02 * long)) ? { lag: 0, why: "are about equally long" } : undefined;
}
