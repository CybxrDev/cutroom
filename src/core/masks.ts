/** Words nobody should hear or read: finding them however they are spelled, and telling whether an edit still covers them all. */
import type { Timeline, Transcript, Word } from "./schema.ts";

type Hidden = NonNullable<Timeline["audio"]["hidden"]>;
/** How a word is written in some place, by word id. "" when an earlier word shows its text. */
export type Written = (id: string) => string | undefined;

const spaced = (s: string) => s.normalize("NFKC").toLowerCase().replace(/['’‘ʼ`]/g, "");
/** The words in a text as they are compared: "God-damn, it's" is god, damn, its. */
export const tokens = (s: string) => spaced(s).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
export const letters = (s: string) => tokens(s).join("");

/** The word as captions show it: the first letter, then stars; punctuation stays. */
export function maskText(text: string): string {
  const m = /^([^\p{L}\p{N}]*)([\p{L}\p{N}])(.*?)([^\p{L}\p{N}]*)$/su.exec(text.trim());
  return m ? `${m[1]}${m[2]}${"*".repeat(Math.min(6, Math.max(2, [...m[3]!].length)))}${m[4]}` : "***";
}

/** Runs of pieces that together spell `text`, whole words only, wherever the spaces are: "god damn" is "goddamn" and "god-damn". */
function runs(pieces: string[], text: string): [number, number][] {
  const want = letters(text), out: [number, number][] = [];
  if (want) pieces.forEach((p, i) => {
    if (!want.startsWith(p)) return;
    let have = p, j = i;
    while (have.length < want.length && j + 1 < pieces.length) have += pieces[++j];
    if (have === want) out.push([i, j]);
  });
  return out;
}

/** The words that are shown as one: the one that shows the text, and those after it that show nothing. As [first, last]. */
function unitOf(words: Word[], i: number, written: Written): [number, number] {
  let a = i, b = i;
  while (a > 0 && written(words[a]!.id) === "") a--;
  if (written(words[a]!.id) === undefined) a = i;
  while (b + 1 < words.length && written(words[a]!.id) && written(words[b + 1]!.id) === "") b++;
  return [a, b];
}
/** Every use of a text among the words, as indexes: as the recognizer heard it, and as each of the other ways of writing shows it. */
export function usesOf(words: Word[], text: string, ways: Written[] = []): number[][] {
  const found = new Map<string, number[]>();
  for (const written of [undefined, ...ways]) {
    const pieces: string[] = [], at: number[][] = [];
    for (let i = 0; i < words.length;) {
      const [, last] = written ? unitOf(words, i, written) : [i, i], mine = Array.from({ length: last - i + 1 }, (_, k) => i + k);
      for (const t of tokens(written?.(words[i]!.id) ?? words[i]!.text)) { pieces.push(t); at.push(mine); }
      i = last + 1;
    }
    for (const [a, b] of runs(pieces, text)) { const use = [...new Set(at.slice(a, b + 1).flat())]; found.set(use.join(), use); }
  }
  return [...found.values()].sort((a, b) => a[0]! - b[0]!);
}

const WEB = /(\bhttps?:\/\/\S+|\bwww\.\S+)/i;
/** A text that Cutroom writes or draws, without the words that are hidden everywhere. Web addresses stay, or they would lead nowhere. */
export function hideIn(text: string, hidden: Hidden | undefined): string {
  const all = hidden?.filter((h) => !h.kept?.length) ?? [];
  if (!all.length) return text;
  return text.split(WEB).map((part, n) => {
    if (n % 2) return part;
    const found = [...part.matchAll(/[\p{L}\p{M}\p{N}'’‘ʼ`]+/gu)].flatMap((m) => { const p = letters(m[0]); return p ? [{ p, from: m.index, to: m.index + m[0].length }] : []; }), cover = new Set<number>();
    for (const h of all) for (const [a, b] of runs(found.map((x) => x.p), h.text)) for (let i = a; i <= b; i++) cover.add(i);
    let out = "", at = 0;
    found.forEach((x, i) => { if (cover.has(i)) { out += part.slice(at, x.from) + maskText(part.slice(x.from, x.to)); at = x.to; } });
    return out + part.slice(at);
  }).join("");
}
const deep = (v: unknown, hidden: Hidden): unknown => typeof v === "string" ? hideIn(v, hidden) : Array.isArray(v) ? v.map((x) => deep(x, hidden)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, hidden)])) : v;
/** The same for what a graphic is given to show. Names of files, colours and choices are not text. */
export const hideInProps = (props: Record<string, unknown>, specs: Record<string, { type: string }>, hidden: Hidden | undefined) =>
  hidden?.length ? Object.fromEntries(Object.entries(props).map(([k, v]) => [k, ["text", "list", "any"].includes(specs[k]?.type ?? "") ? deep(v, hidden) : v])) : props;

export const shownBy = (t: Timeline, mediaId: string): Written => (id) => t.captions.corrections[`${mediaId}:${id}`];
/** Words whose captions would let a covered word be read. A caption fix can show the covered word on the word before it. */
export function readable(t: Timeline, tr: Transcript, spelling: Written = () => undefined): number[] {
  const { words, mediaId } = tr, fixed = shownBy(t, mediaId), masked = new Set((t.audio.masks ?? []).filter((m) => m.mediaId === mediaId).map((m) => m.word)), out = new Set<number>();
  const shows = (i: number) => fixed(words[i]!.id) ?? words[i]!.text;
  if (!masked.size) return [];
  words.forEach((w, i) => {
    if (!masked.has(w.id)) return;
    for (const way of [undefined, fixed, spelling]) {
      const j = way ? unitOf(words, i, way)[0] : i, shown = shows(j);
      if (!shown.includes("*") && (letters(shown).includes(letters(w.text)) || way === spelling && j !== i && letters(shown) === letters(spelling(words[j]!.id) ?? ""))) out.add(j);
    }
  });
  for (const h of t.audio.hidden ?? []) for (const use of usesOf(words, h.text, [fixed])) if (use.some((i) => masked.has(words[i]!.id))) for (const i of use) if (shows(i) && !shows(i).includes("*")) out.add(i);
  return [...out].filter((i) => letters(shows(i)));
}

/** True while the word at a mask's id is the word that was to be covered. Masks from before the spelling was kept are judged by their caption. */
export function fits(t: Timeline, m: NonNullable<Timeline["audio"]["masks"]>[number], w: Word | undefined): boolean {
  if (!w) return false;
  if (m.text !== undefined) return letters(m.text) === letters(w.text);
  const shown = t.captions.corrections[`${m.mediaId}:${m.word}`], first = shown?.includes("*") ? letters(shown)[0] : undefined;
  return !first || first === letters(w.text)[0];
}
/** Uses of the hidden words that are neither covered nor left on purpose, as word indexes. */
export function uncovered(t: Timeline, tr: Transcript, spelling: Written = () => undefined): { hidden: Hidden[number]; use: number[] }[] {
  const { words, mediaId } = tr, masked = new Set((t.audio.masks ?? []).filter((m) => m.mediaId === mediaId).map((m) => m.word));
  return (t.audio.hidden ?? []).flatMap((h) => usesOf(words, h.text, [shownBy(t, mediaId), spelling]).filter((use) => !use.some((i) => h.kept?.includes(`${mediaId}:${words[i]!.id}`)) && use.some((i) => !masked.has(words[i]!.id))).map((use) => ({ hidden: h, use })));
}

/** Which part of each file an edit reads, in source time. `heard`: with its sound on. */
export function footageUsed(t: Timeline): Map<string, { start: number; end: number; heard: boolean }[]> {
  const out = new Map<string, { start: number; end: number; heard: boolean }[]>(), add = (id: string, start: number, end: number, heard: boolean) => { out.set(id, [...out.get(id) ?? [], { start, end, heard }]); };
  for (const c of t.main) {
    add(c.mediaId, c.in, c.freeze ? c.in : c.out, c.volume > 0 && !c.freeze);
    if (c.secondary) { const from = c.secondary.in ?? c.in; add(c.secondary.mediaId ?? c.mediaId, from, from + (c.freeze ? 0 : c.out - c.in), c.secondary.volume > 0 && !c.freeze); }
  }
  // What is laid over the edit starts again when it ends, so any part of it can play.
  for (const o of t.overlays) if (o.type === "media") add(o.mediaId, 0, Infinity, o.volume > 0);
  for (const m of t.audio.music) add(m.mediaId, 0, Infinity, m.volume > 0);
  for (const s of t.audio.sfx) add(s.sound, 0, Infinity, s.volume > 0);
  return out;
}
