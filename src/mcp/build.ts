/** Turns the caller's simple forms into a timeline, and applies revisions to one. Nothing here writes to disk. */
import { z } from "zod";
import { getAnalysis, isOutdated, refresh } from "../analyze/index.ts";
import type { Anchor, Clip, Hit, Media, Overlay, Project, Rect, Transcript, Word } from "../core/schema.ts";
import { Timeline } from "../core/schema.ts";
import { getMedia, getProject, getTranscript } from "../core/store.ts";
import { clipSpans, ENDS_SENTENCE, outputDuration, outputToSource, outputWords, resolveAnchor, wordUses } from "../core/time.ts";
import type { OutputWord, Span } from "../core/time.ts";
import { SFX } from "../render/sfx.ts";
import { listLibrary, loadFormat, loadScene, loadStyle, resolveProps } from "../scenes/library.ts";
import type { FormatInfo } from "../scenes/library.ts";
import { getPauses, getSpelling } from "../voice/index.ts";
import { ClipForm, MusicForm, OverlayForm, SetEdit, SfxForm } from "./forms.ts";
import { fromRepair, keepLook, repaired, repairOn, REPAIRS, setRepair, toRepair } from "./repair.ts";
import { findBeats, findScreen, maskText, snapCuts, userHits } from "../repair/index.ts";
import { fits, footageUsed, letters, readable, shownBy, tokens, uncovered, usesOf } from "../core/masks.ts";
import type { Written } from "../core/masks.ts";
import { weight } from "../analyze/text.ts";
import type { CaptionsForm, Operation } from "./forms.ts";
import { recordedTogether } from "./session.ts";
import { cut, oneLine, plural } from "./text.ts";

type When = number | string;
export type Context = { project: Project; transcripts: Map<string, Transcript>; /** Media whose file changed after it was transcribed. */ outdated?: string[]; /** How the user's script spells the words of a recording, by "media:word". */ spelling?: Map<string, string>; /** Seconds a narration rests after the last word of each of its lines, by "media:word". */ pauses?: Map<string, number>; /** Where new shots start in each recording with speech, in source seconds. */ shots?: Map<string, number[]> };
export async function loadContext(projectId: string): Promise<Context> {
  const transcripts = new Map<string, Transcript>();
  // A file that changed is noticed here. One that is missing or half written must not block reading the project.
  await Promise.all((await getProject(projectId)).media.map((m) => refresh(projectId, m.id).catch(() => undefined)));
  const project = await getProject(projectId);
  await Promise.all(project.media.filter((m) => m.kind !== "image").map(async (m) => { const t = await getTranscript(projectId, m.id).catch(() => undefined); if (t?.words.length) transcripts.set(m.id, t); }));
  const spelling = new Map((await Promise.all([...transcripts.values()].map(async (t) => [...await getSpelling(projectId, t)].map(([w, s]) => [`${t.mediaId}:${w}`, s] as const)))).flat());
  const pauses = new Map((await Promise.all([...transcripts.values()].map(async (t) => [...await getPauses(projectId, t)].map(([w, s]) => [`${t.mediaId}:${w}`, s] as const)))).flat());
  const shots = new Map(await Promise.all([...transcripts.keys()].map(async (id) => [id, (await getAnalysis(projectId, id).catch(() => undefined))?.shots ?? []] as const)));
  return { project, transcripts, spelling, pauses, shots, outdated: [...transcripts.keys()].filter((id) => isOutdated(projectId, id)) };
}

const PUNCH = 1.12, SHORTEST = 0.12;
/** Layer of a scene given as the picture of a clip: under titles and other graphics. */
const PICTURE = 0;
const round = (x: number) => Math.round(x * 1000) / 1000;
const fail = (message: string): never => { throw new Error(message); };
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** Speech in short formats is cut tighter than in long ones. */
const defaultPause = (f?: FormatInfo) => {
  // The format's own advice, when it names a length: "Remove pauses longer than about 0.3 seconds."
  const said = Number(/pauses longer than (?:about )?(\d+(?:\.\d+)?)/i.exec(f?.pacing.join(" ") ?? "")?.[1]);
  return said >= 0.1 && said <= 3 ? said : f && f.duration.max > 180 ? 0.7 : 0.35;
};
const isShort = (f?: FormatInfo) => !f || f.duration.max <= 180;
/** Seconds in any usual spelling: 12.5, "12.5", "12.5s", "1:02.5". */
export function asSeconds(v: When): number | undefined {
  if (typeof v === "number") return v;
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)s?$/.exec(v.trim());
  return m ? Number(m[1] ?? 0) * 60 + Number(m[2]) : undefined;
}

export type Words = { mediaId: string; words: Word[]; first: number; last: number };
/** Finds a phrase or word by id. The media may be named in the id ("m1:p12") or given as a hint. */
export function findWords(ctx: Context, ref: string, hint?: string): Words {
  const m = /^(?:([\w-]+):)?([pw]\d+)$/.exec(ref.trim());
  if (!m) return fail(`"${ref}" is not a phrase id (p12), a word id (w340) or a time in seconds.`);
  const known = [...ctx.transcripts.keys()], mediaId = m[1] ?? hint ?? (known.length === 1 ? known[0]! : fail(`Which media is "${ref}" in? Write it as "${known[0] ?? "m1"}:${ref}". Media with a transcript: ${known.join(", ") || "none"}.`));
  getMedia(ctx.project, mediaId);
  const t = ctx.transcripts.get(mediaId) ?? fail(`"${mediaId}" has no transcript, so "${ref}" cannot be found. Use seconds, or run import_media on it to transcribe it.`);
  const at = (id: string) => t.words.findIndex((w) => w.id === id), id = m[2]!;
  let first: number, last: number;
  if (id[0] === "p") {
    const p = t.phrases.find((x) => x.id === id) ?? fail(`"${mediaId}" has no phrase "${id}". Its phrases go from p0 to ${t.phrases.at(-1)?.id}.`);
    first = at(p.wordIds[0]!); last = at(p.wordIds.at(-1)!);
  } else first = last = at(id);
  if (first < 0) fail(`"${mediaId}" has no word "${id}". Its words go from w0 to ${t.words.at(-1)?.id}.`);
  return { mediaId, words: t.words, first, last };
}

/** A shot change is known to about half a frame. */
const NEAR_SHOT = 0.025;
/** How much of a word's edge may go so that no frame of another shot flashes by. The renderer's fades at cuts still let it be heard. */
const shave = (w: Word, most: number) => Math.min(most, (w.end - w.start) / 4);
/** Sound kept before and after a cut: a little, never into the neighbouring word, and never into another shot. */
const lead = (ws: Word[], i: number, shots: number[] = [], pad = 0.07) => {
  const w = ws[i]!, from = Math.max(0, w.start - Math.min(pad, Math.max(0, w.start - (ws[i - 1]?.end ?? 0)) / 2)), latest = w.start + shave(w, 0.012), shot = shots.findLast((s) => s <= latest);
  return shot === undefined ? from : Math.max(from, Math.min(latest, shot + NEAR_SHOT));
};
const trail = (ws: Word[], i: number, end: number, shots: number[] = [], pad = 0.1) => {
  const w = ws[i]!, to = Math.min(end, w.end + (ws[i + 1] ? Math.min(pad, Math.max(0, ws[i + 1]!.start - w.end) / 2) : pad)), earliest = w.end - shave(w, 0.03), shot = shots.find((s) => s >= earliest);
  return shot === undefined ? to : Math.min(to, Math.max(earliest, shot - NEAR_SHOT));
};

/** The end of a line, after which the edit goes elsewhere: a finished sentence keeps its breath, so that lines from different places do not run into each other. */
const finish = (ws: Word[], i: number, media: Media, shots: number[] | undefined, pad = 0.1, before = 0.07) => {
  const w = ws[i]!, room = (ws[i + 1]?.start ?? Infinity) - w.end;
  // The pauses of a narration are made with it. What the next line keeps in front of it is left alone, or it would be heard twice.
  if (media.kind === "audio" || !ENDS_SENTENCE.test(w.text) || room / 2 < pad) return trail(ws, i, media.duration, shots, pad);
  const long = Math.min(0.24, room - before), shot = shots?.find((s) => s >= w.end - shave(w, 0.03));
  return shot !== undefined && shot - NEAR_SHOT < w.end + long ? trail(ws, i, media.duration, shots, pad) : Math.min(media.duration, w.end + Math.max(pad, long));
};

/** Moves a cut that falls inside a word to the nearer side of it. */
function offWord(ctx: Context, media: Media, t: number, side: "in" | "out"): number {
  const ws = ctx.transcripts.get(media.id)?.words ?? [], shots = ctx.shots?.get(media.id), i = ws.findIndex((w) => t > w.start + 0.03 && t < w.end - 0.03);
  if (i < 0) return t;
  const early = t < (ws[i]!.start + ws[i]!.end) / 2;
  if (side === "in") return early ? lead(ws, i, shots) : ws[i + 1] ? lead(ws, i + 1, shots) : ws[i]!.end;
  return early ? (ws[i - 1] ? trail(ws, i - 1, media.duration, shots) : ws[i]!.start) : trail(ws, i, media.duration, shots);
}

/** A clip while it is being edited. `base` is the id it, or the clip it was cut from, had before the revision. */
type Item = { clip: Clip; base?: string; /** Base clips this one took the place of. */ replaces?: string[] };
/** Pieces of c3 are c3_1, c3_2. An underscore, because "c3-1" means one second before c3. */
const group = (id: string) => id.replace(/_\d+$/, "");
/** Seconds each way of coming into a clip takes. */
const LASTS: Record<string, number> = { flash: 0.2, whip: 0.3, blur: 0.4, move: 0.6 };
const comesIn = (type: Exclude<NonNullable<ClipForm["transition"]>, "none">) => ({ type, duration: LASTS[type] ?? 0.35 });
/** The presenter as a circle in the corner: a round inset with a light ring. */
export const inCorner = (l: Clip["layout"]) => l.type === "pip" && l.radius === 0.5 && !!l.border;
const twoPictures = (c: Clip) => c.layout.type === "split" || c.layout.type === "pip";
/** Where the caller may point at one use of footage that plays more than once: "c3:p5". */
const IN_CLIP = /^(c\d+(?:_\d+)?):(.+)$/;
type Spoken = { mediaId: string; word: string; clip?: string | undefined };
const pairOf = (speaker: string, other: string) => `${speaker} ${other}`;
/** The part of a clip that the caller calls "this clip": the speaker, also when it is an inset. */
export function voiceOf(c: Clip) {
  const flipped = inverted(c), start = flipped ? c.secondary!.in ?? c.in : c.in;
  return { mediaId: flipped ? c.secondary!.mediaId! : c.mediaId, in: start, out: start + c.out - c.in };
}
/** The file shown beside the speaker, or over a narration that has no picture, and where it plays. */
function besideOf(c: Clip) {
  if (!c.secondary?.mediaId || c.secondary.mediaId === c.mediaId) return undefined;
  return inverted(c) ? { mediaId: c.mediaId, in: c.in, out: c.out } : { mediaId: c.secondary.mediaId, in: c.secondary.in ?? c.in, out: (c.secondary.in ?? c.in) + c.out - c.in };
}
/** In a pip over another file the inset speaks, so the clip's own media is the timeline's secondary. */
const inverted = (c: Clip) => c.layout.type === "pip" && !!c.secondary?.mediaId && c.secondary.mediaId !== c.mediaId;
/** Layout "medium": how far a fitted picture is cropped in. In a vertical frame a wide picture becomes nearly square and fills two thirds of the height. */
const MEDIUM = 0.5;
/** Cropped around the face, so the framing can alternate at jump cuts. */
const followsFace = (l: Clip["layout"]) => (l.type === "fill" || l.type === "fit" && l.amount > 0) && l.focus === "auto";
const rect = (b?: number[]): Rect | undefined => b && { x: b[0]!, y: b[1]!, w: Math.min(b[2]!, 1 - b[0]!), h: Math.min(b[3]!, 1 - b[1]!) };
const box = (r?: Rect) => r && [r.x, r.y, r.w, r.h];

export class Editor {
  items: Item[] = [];
  notes: string[] = [];
  removed = { fillers: 0, pauses: 0, seconds: 0 };
  ctx: Context;
  t: Timeline;
  info: FormatInfo | undefined;
  pause: number;
  punch: boolean;
  private base?: { t: Timeline; words: OutputWord[]; spans: Span[] };
  /** How far each second recording is ahead of its speaker, for pairs that are kept in step. */
  private lags = new Map<string, number>();
  /** Clips that got a move by themselves, and full-screen cards, which would hide it. */
  private moved = new Set<string>();
  private cards = new Set<string>();
  /** Clips whose caller asked for a hard cut into them. */
  private cuts = new Set<string>();
  /** The style wants fitted footage on its own backdrop. */
  onStyle = false;

  constructor(ctx: Context, t: Timeline, info: FormatInfo | undefined, o: { max_pause?: number; punch_cuts?: boolean }, base?: Timeline) {
    this.ctx = ctx; this.info = info;
    if (base) t = base = this.known(base);
    this.t = structuredClone(t);
    this.pause = o.max_pause ?? defaultPause(info); this.punch = o.punch_cuts ?? isShort(info);
    if (base) {
      this.base = { t: base, words: outputWords(base, ctx.transcripts), spans: clipSpans(base) };
      this.items = base.main.map((clip) => ({ clip: structuredClone(clip), base: clip.id }));
      this.learnLags(base.main);
      this.checkMasks();
    }
  }
  private say(note: string) { if (!this.notes.includes(note)) this.notes.push(note); }
  /** The base with every word anchor naming its clip. Without the transcript nobody can tell where such an anchor is, so nothing is guessed. */
  private known(base: Timeline): Timeline {
    const t = structuredClone(base), spoken: { id: string; ref: Spoken }[] = [...t.overlays, ...t.audio.music, ...t.audio.sfx].flatMap((x) => [...("word" in x.at ? [{ id: x.id, ref: x.at }] : []), ...("until" in x && x.until ? [{ id: x.id, ref: x.until }] : [])]);
    const lost = spoken.filter((x) => !this.ctx.transcripts.has(x.ref.mediaId));
    if (lost.length) {
      const m = getMedia(this.ctx.project, lost[0]!.ref.mediaId);
      fail(`The transcript of ${m.id} is missing or cannot be read, and ${[...new Set(lost.map((x) => x.id))].join(", ")} ${lost.length > 1 ? "are" : "is"} placed on its words, so a new version would lose them. Transcribe it with import_media, path "${oneLine(m.path, 300)}", then revise.`);
    }
    for (const { ref } of spoken) { const uses = wordUses(t, ref.mediaId, ref.word, this.ctx.transcripts), use = uses.find((u) => u.clipId === ref.clip) ?? uses[0]; if (use) ref.clip = use.clipId; else delete ref.clip; }
    return t;
  }
  /** Two recordings are being kept in step when their distance stays the same across a jump in the speech. */
  private learnLags(clips: Clip[]) {
    const pairs = new Map<string, Clip[]>();
    for (const c of clips) { const b = besideOf(c); if (b && getMedia(this.ctx.project, b.mediaId).kind === "video") { const k = pairOf(voiceOf(c).mediaId, b.mediaId); pairs.set(k, [...pairs.get(k) ?? [], c]); } }
    for (const [k, cs] of pairs) {
      const lags = cs.map((c) => besideOf(c)!.in - voiceOf(c).in), jumps = cs.slice(1).some((c, i) => Math.abs(voiceOf(c).in - voiceOf(cs[i]!).out) > 0.05);
      if (jumps && lags.every((l) => Math.abs(l - lags[0]!) < 0.03)) this.lags.set(k, lags[0]!);
    }
  }
  /** How far the other file runs ahead of the speaker's, when both hold one session. */
  private lag(speaker: Media, other: Media): number | undefined {
    const known = this.lags.get(pairOf(speaker.id, other.id));
    return known ?? recordedTogether(this.ctx, speaker, other)?.lag;
  }

  // ---------- clips ----------

  /** Source ranges for a clip form. */
  private ranges(f: ClipForm, previous?: string): { media: Media; ranges: [number, number][]; spoken: boolean } {
    const range = typeof f.from === "string" && f.to === undefined ? /^((?:[\w]+:)?[pw]\d+)\s*-\s*((?:[\w]+:)?[pw]\d+)$/.exec(f.from.trim()) : null;
    if (range) f = { ...f, from: range[1]!, to: range[2]! };
    const from = f.from === undefined ? undefined : asSeconds(f.from), to = f.to === undefined ? undefined : asSeconds(f.to);
    const hint = f.media ?? previous ?? (this.ctx.project.media.filter((m) => m.kind === "video").length === 1 ? this.ctx.project.media.find((m) => m.kind === "video")!.id : undefined);
    if (f.from !== undefined && from === undefined) {
      // Words are looked for where there are words, not in the game that happens to be the only video.
      const spoken = f.media ?? [previous, hint].find((id) => id && this.ctx.transcripts.has(id)) ?? (this.ctx.transcripts.size ? undefined : hint);
      const a = findWords(this.ctx, String(f.from), spoken), media = getMedia(this.ctx.project, a.mediaId);
      let last = a.last, end: number | undefined;
      if (to !== undefined) { end = to; while (last + 1 < a.words.length && (a.words[last + 1]!.start + a.words[last + 1]!.end) / 2 < to) last++; }
      else if (f.to !== undefined) {
        const b = findWords(this.ctx, String(f.to), a.mediaId);
        if (b.mediaId !== a.mediaId) fail(`A clip comes from one file, but "${f.from}" is in ${a.mediaId} and "${f.to}" in ${b.mediaId}. Use two clips.`);
        last = b.last;
      }
      if (last < a.first || (end !== undefined && end <= a.words[a.first]!.start)) fail(`"${f.to}" comes before "${f.from}". Clips play forward; use two clips to change the order.`);
      return { media, spoken: true, ranges: this.runs(a.words, a.first, last, media, f.tighten ?? true) };
    }
    const id = hint ?? fail(`Say which media the clip is from. Media: ${this.ctx.project.media.map((m) => `${m.id} (${oneLine(m.name, 40)})`).join(", ")}.`), media = getMedia(this.ctx.project, id);
    let start = from ?? 0, end = to ?? (f.to === undefined ? (media.kind === "image" ? start + 3 : media.duration) : undefined);
    if (end === undefined) { const b = findWords(this.ctx, String(f.to), id); end = trail(b.words, b.last, media.duration, this.ctx.shots?.get(id)); }
    if (media.kind !== "image") {
      if (start >= media.duration) fail(`"${id}" is ${media.duration.toFixed(1)}s long, so a clip cannot start at ${start}s.`);
      start = offWord(this.ctx, media, start, "in"); end = offWord(this.ctx, media, Math.min(end, media.duration), "out");
    }
    if (end - start < 0.04) fail(`The clip from ${f.from ?? 0} to ${f.to} in ${id} is empty. "to" must be after "from".`);
    const ws = this.ctx.transcripts.get(id)?.words;
    if (f.tighten && ws) {
      const inside = ws.map((w, i) => ({ i, mid: (w.start + w.end) / 2 })).filter((w) => w.mid > start && w.mid < end);
      if (inside.length) return { media, spoken: true, ranges: this.runs(ws, inside[0]!.i, inside.at(-1)!.i, media, true) };
    }
    return { media, spoken: false, ranges: [[start, end]] };
  }
  /** Splits a stretch of words at fillers and long pauses. */
  private runs(ws: Word[], first: number, last: number, media: Media, tighten: boolean): [number, number][] {
    const end = media.duration, shots = this.ctx.shots?.get(media.id);
    /** A narration keeps its own pause after a line, less what the next clip keeps before its first word. */
    const rested = (i: number, before: number) => { const p = this.ctx.pauses?.get(`${media.id}:${ws[i]!.id}`); return p === undefined ? undefined : Math.min(end, Math.max(ws[i]!.end + 0.02, Math.min(ws[i]!.end + p, ws[i + 1]?.start ?? Infinity) - before)); };
    // What rests within a line of a narration was made that way. Between its lines lies more silence than any edit wants.
    const told = [...this.ctx.pauses?.keys() ?? []].some((k) => k.startsWith(`${media.id}:`));
    if (!tighten && !told) return [[lead(ws, first, shots), rested(last, 0.07) ?? finish(ws, last, media, shots)]];
    const out: [number, number][] = [], keepIn = Math.min(0.15, Math.max(0.06, this.pause * 0.2)), keepOut = Math.min(0.2, Math.max(0.08, this.pause * 0.3));
    let from = -1;
    const kept = [...Array(last - first + 1).keys()].map((i) => i + first).filter((i) => !tighten || !ws[i]!.filler);
    if (!kept.length) return [[lead(ws, first, shots), trail(ws, last, end, shots)]];
    this.removed.fillers += last - first + 1 - kept.length;
    kept.forEach((i, k) => {
      if (from < 0) from = i;
      const next = kept[k + 1], long = next !== undefined && (told ? rested(i, keepIn) !== undefined : ws[next]!.start - ws[i]!.end > this.pause);
      if (next === i + 1 && !long) return;
      const rest = rested(i, keepIn);
      out.push([lead(ws, from, shots, keepIn), rest !== undefined ? rest : next === undefined ? finish(ws, i, media, shots, keepOut, Math.max(0.07, keepIn)) : trail(ws, i, end, shots, keepOut)]);
      if (next === i + 1 && rest === undefined) this.removed.pauses++;
      if (next !== undefined && rest === undefined) this.removed.seconds += lead(ws, next, shots, keepIn) - out.at(-1)![1];
      from = -1;
    });
    return out;
  }

  /** Builds the pieces of one clip form, continuing from the clips before it. */
  private pieces(f: ClipForm, before: Item[], hint?: string): Clip[] {
    const previous = before.at(-1)?.clip;
    const { media, ranges, spoken } = this.ranges(f, hint ?? (previous && this.voice(previous).mediaId));
    const out: Clip[] = [], total = ranges.reduce((n, [a, b]) => n + b - a, 0);
    if (f.hits) checkHits(f.hits, media, ranges);
    let done = 0;
    for (const [a, b] of ranges) {
      const clip = this.look(f, media, a, b, [...before.map((x) => x.clip), ...out], ranges[0]![0]);
      const zoom = this.zoom(f.zoom, done / total, (done + b - a) / total);
      if (zoom) clip.zoom = zoom;
      else if (f.zoom === undefined && this.punch && spoken && media.kind !== "audio" && followsFace(clip.layout) && !["gameplay", "screen", "broll"].includes(media.role)) {
        // Alternating the framing makes a jump cut look intended.
        const prev = out.at(-1) ?? previous, near = prev?.zoom?.from === PUNCH && prev.zoom.to === PUNCH, same = prev?.mediaId === media.id && prev.layout.type === clip.layout.type && Math.abs(prev.out - clip.in) > 0.05;
        if (same && (prev.out - prev.in >= 0.9 ? !near : near)) clip.zoom = { from: PUNCH, to: PUNCH, ease: "smooth" };
      }
      if (!done && f.transition && f.transition !== "none") clip.transitionIn = comesIn(f.transition);
      out.push(clip);
      done += b - a;
    }
    return out;
  }
  private zoom(z: string | undefined, from: number, to: number): Clip["zoom"] {
    if (!z || z === "none") return undefined;
    const m = /^(\d(?:\.\d+)?)(?:\s*-\s*(\d(?:\.\d+)?))?$/.exec(z.trim());
    if (z === "snap") return from === 0 ? { from: 1, to: 1.2, ease: "snap" } : { from: 1.2, to: 1.2, ease: "smooth" };
    const [a, b] = z === "in" ? [1, 1.12] : z === "out" ? [1.12, 1] : z === "punch" ? [1.25, 1.25] : m ? [Number(m[1]), Number(m[2] ?? m[1])] : fail(`zoom "${z}" is not known. Use "in", "out", "punch", "snap", "none", or scales from 1 to 4 such as "1-1.4".`);
    if (Math.min(a, b) < 1 || Math.max(a, b) > 4) fail("Zoom scales go from 1 (whole picture) to 4.");
    // Split over the pieces of a tightened clip, so the move runs through its cuts.
    return { from: round(a + (b - a) * from), to: round(a + (b - a) * to), ease: from === 0 && to === 1 ? "smooth" : "linear" };
  }
  /** A clip with its layout. Fills in what makes each layout work: which picture speaks, and where the other one carries on. */
  private look(f: ClipForm, media: Media, a: number, b: number, before: Clip[], start: number, keep?: number): Clip {
    const clip = this.arrange(f, media, a, b, before, start, keep), sound = media.kind === "audio", r = toRepair(f, this.ctx.project);
    if (f.hits?.length) clip.hits = toHits(f.hits, clip);
    if (!r) return clip;
    const on = getMedia(this.ctx.project, repaired(clip, sound).mediaId);
    if (on.kind === "audio") fail("There is no picture in this clip to correct, steady or cut out. Give the footage in second.");
    if (on.kind === "image" && (r.steady || r.cut?.what === "person")) fail(`"${on.id}" is a still image: ${r.steady ? "there is nothing to steady" : "people are only cut out of video"}.`);
    if (r.cut && twoPictures(clip) && !besideOf(clip)) fail(`cutout does not work when both pictures come from "${on.id}".`);
    if (r.cut && clip.layout.type === "pip" && f.backdrop) fail("An inset that is cut out stands on the picture under it, so it takes no backdrop.");
    if (r.steady && ["gameplay", "screen"].includes(on.role)) this.say(`${on.id} is ${on.role === "screen" ? "a screen recording" : "gameplay"}. Steadying bends its picture; take steady out unless the camera itself shook.`);
    setRepair(clip, sound, r);
    return clip;
  }
  private arrange(f: ClipForm, media: Media, a: number, b: number, before: Clip[], start: number, keep?: number): Clip {
    const { width, height } = this.t.format, length = b - a, speed = f.speed ?? 1;
    if (f.game_volume !== undefined) {
      const { audioTracks: tracks, voiceTrack: voice } = media;
      if (!tracks || tracks.length < 2) fail(`"${media.id}" has one audio track, so its voice and game sound cannot be changed apart. Use volume, or cut around it.`);
      if (voice === undefined) fail(`Which track of "${media.id}" holds the voice is not known yet. Analyze it with import_media first.`);
    }
    // A narration from a sound file has no picture of its own: the second file fills the frame.
    const sound = media.kind === "audio", shown = sound ? f.second?.media === undefined ? undefined : getMedia(this.ctx.project, f.second.media) : media;
    const type = f.layout ?? (f.second && !sound ? "split" : shown?.role === "screen" && shown.width! / shown.height! > 1.2 * width / height ? "fit" : "fill");
    if (sound && (type === "split" || type === "pip" || type === "corner")) fail(`"${media.id}" is sound only, so "${type}" has just one picture to show. Leave out layout, or use "fill", "medium" or "fit", and give the footage in second.`);
    if (sound && f.second && !shown) fail(`"${media.id}" is sound only: second needs media, the footage to show over it.`);
    if (sound && f.second?.crop) fail("second.crop only works with layout split or pip. Over a narration, use focus or zoom.");
    const clip = { id: "new", mediaId: media.id, in: round(a), out: round(b), speed, volume: f.volume ?? 1,
      ...(f.game_volume !== undefined && { trackVolumes: Object.fromEntries(media.audioTracks!.filter((t) => t.index !== media.voiceTrack).map((t) => [String(t.index), f.game_volume!])) }) } as Clip;
    const wrong = ([["crop", "split", "pip", "corner"], ["box", "pip", "corner"], ["background", "fit", "medium"], ["ratio", "split"], ["focus", "fill", "medium", ...(f.amount ? ["fit"] : [])], ["amount", "fit", "medium"]] as const).find(([k, ...types]) => f[k] !== undefined && !(types as readonly string[]).includes(type));
    if (wrong) fail(`${wrong[0]} only works with layout ${wrong.slice(1).join(" or ")}, not "${type}".`);
    if (type === "fill") clip.layout = { type, focus: f.focus ? { x: f.focus[0]!, y: f.focus[1]! } : "auto" };
    const amount = f.amount ?? (type === "medium" ? MEDIUM : 0);
    if (type === "fit" || type === "medium") clip.layout = { type: "fit", background: f.background ?? (this.onStyle ? "style" : "blur"), amount, focus: f.focus && amount ? { x: f.focus[0]!, y: f.focus[1]! } : "auto" };
    if (type === "fill" || type === "fit" || type === "medium") {
      if (sound && f.second) {
        if (shown!.kind === "audio") fail(`"${shown!.id}" has no picture either, so it cannot be shown over "${media.id}".`);
        clip.secondary = { mediaId: shown!.id, in: round(shown!.kind === "video" ? keep ?? this.beside(f.second, media, shown!, a, length, before, start) : 0), volume: f.second.volume ?? (!shown!.hasAudio || shown!.role === "broll" || (this.ctx.transcripts.get(shown!.id)?.words.length ?? 0) > 20 ? 0 : 0.2) };
        return clip;
      }
      if (f.second) fail(`layout "${type}" shows one picture. Use "split" or "pip" with second.`);
      return clip;
    }
    const s = f.second ?? {}, other = getMedia(this.ctx.project, s.media ?? media.id), own = other.id === media.id;
    if (other.kind === "audio") fail(`"${other.id}" has no picture, so it cannot be the second picture.`);
    if (own && !f.crop && !s.crop) fail(`${type} needs a second picture: give second.media, or, when both pictures are inside "${media.id}", crop and second.crop.`);
    const crops = { crop: rect(f.crop), other: rect(s.crop) };
    // Quiet by default. When the other file holds the same speech, silent: two copies would echo.
    const volume = s.volume ?? (own || !other.hasAudio || (this.ctx.transcripts.get(other.id)?.words.length ?? 0) > 20 ? 0 : 0.2);
    if (own && (s.from !== undefined || s.sync !== undefined)) fail(`Both pictures are in "${media.id}", so they always play in step: leave out second.from and second.sync.`);
    const at = own ? a : other.kind !== "video" ? 0 : keep ?? this.beside(s, media, other, a, length, before, start);
    if (type === "split") {
      clip.layout = { type, ratio: f.ratio ?? 0.5, ...(crops.crop && { primaryCrop: crops.crop }), ...(crops.other && { secondaryCrop: crops.other }) };
      clip.secondary = { ...(!own && { mediaId: other.id, in: round(at) }), volume };
      return clip;
    }
    const tall = height > width, w = tall ? 0.42 : 0.26;
    const place = rect(f.box) ?? { x: tall ? 0.06 : 0.71, y: tall ? 0.13 : 0.62, w, h: Math.min(0.32, w * width / height * (tall ? 1 : 0.75)) };
    // Someone cut out stands on the lower edge: anywhere else their body would end in mid-air.
    if (type === "pip" && !f.box && f.cutout && f.cutout !== "none") { const w = tall ? 0.6 : 0.34, h = Math.min(0.5, w * width / height * (tall ? 1 : 0.85)); Object.assign(place, { x: tall ? 0.02 : 0.64, w, h, y: 1 - h }); }
    if (type === "corner" && !f.box) {
      // Out of the way of the captions and, in a tall picture, of the app's own buttons.
      const size = tall ? 0.34 * width : 0.3 * height, low = this.t.captions.enabled && !["top", "upper"].includes(this.t.captions.position);
      Object.assign(place, { w: size / width, h: size / height, x: tall ? 0.06 : 1 - size / width - 0.03, y: tall ? low ? 0.1 : 0.6 : 0.65 });
    }
    clip.layout = { type: "pip", rect: place, radius: type === "corner" ? 0.5 : 0.08, ...(type === "corner" && { border: 0.02 }), ...(crops.other && { primaryCrop: crops.other }), ...(crops.crop && { secondaryCrop: crops.crop }) };
    if (own) { clip.secondary = { volume: 0 }; return clip; }
    if (clip.trackVolumes) fail(`game_volume does not work for an inset over another file. Lower the game with second.volume.`);
    clip.secondary = { mediaId: media.id, in: clip.in, volume: clip.volume };
    return { ...clip, mediaId: other.id, in: round(at), out: round(at + length), volume };
  }
  /** Where the second recording plays. In step: always the same distance from the speech, so what is cut from one is cut from both. Otherwise it runs on through the cuts. */
  private beside(s: NonNullable<ClipForm["second"]>, media: Media, other: Media, a: number, length: number, before: Clip[], start: number): number {
    const lag = this.lag(media, other), { duration, id } = other, clock = (t: number) => `${t.toFixed(1)}s`;
    if (s.from !== undefined && s.from >= duration) fail(`"${id}" is ${clock(duration)} long, so second.from cannot be ${s.from}.`);
    const held = (at: number) => { if (at + length > duration + 0.05) this.say(`${id} ends at ${clock(duration)}, before the speech over it does, so its last frame is held for ${clock(at + length - duration)}.${length <= duration ? ` To avoid that, start it at ${clock(duration - length)} or earlier.` : ""}`); return at; };
    if (s.sync ?? lag !== undefined) {
      const shift = s.from !== undefined ? s.from - start : lag ?? 0, at = a + shift, guess = s.sync === undefined && s.from === undefined && !this.lags.has(pairOf(media.id, id)) && recordedTogether(this.ctx, media, other);
      if (guess) this.say(`${media.id} and ${id} ${guess.why}, so they are kept in step: every cut is made in both. If ${id} is ahead or behind, give second.from on the clip. If they do not belong together, set second.sync false.`);
      if (s.from !== undefined || s.sync || guess) this.lags.set(pairOf(media.id, id), shift);
      if (at < -0.05) this.say(`${id} starts ${clock(-at)} after the speech from ${clock(a)} in ${media.id}, so it is not in step there.`);
      return held(Math.min(Math.max(0, at), duration - 0.04));
    }
    if (s.from !== undefined && a === start) return held(s.from);
    const last = before.findLast((c) => besideOf(c)?.mediaId === id), at = last ? besideOf(last)!.out : 0;
    if (a !== start && s.sync === undefined && !["broll", "music", "sfx"].includes(other.role)) this.say(`${id} runs on through the cuts in ${media.id}. If they were recorded together, set second.sync true, so that every cut is made in both.`);
    if (length > duration) return held(0);
    if (at + length <= duration + 0.001) return at;
    this.say(`${id} is used up, so it starts again from 0 under the speech from ${clock(a)} in ${media.id}. Give second.from to choose another part.`);
    return 0;
  }
  voice(c: Clip) { return voiceOf(c); }
  private soundOnly(c: Clip) { return getMedia(this.ctx.project, c.mediaId).kind === "audio"; }
  /** The form that would give this clip its look, so a change can alter one part and keep the rest. */
  private lookOf(c: Clip): ClipForm {
    const l = c.layout, flip = inverted(c), form: ClipForm = { speed: c.speed, volume: flip ? c.secondary!.volume : c.volume, layout: l.type, ...fromRepair(repairOn(c, this.soundOnly(c))) };
    if (c.trackVolumes) form.game_volume = Object.values(c.trackVolumes)[0];
    if ((l.type === "fill" || l.type === "fit") && l.focus !== "auto") form.focus = [l.focus.x, l.focus.y];
    if (l.type === "fit") { if (l.amount) form.amount = l.amount; form.background = l.background === "style" ? "style" : "blur"; }
    if (inCorner(l)) form.layout = "corner";
    if (!twoPictures(c) && c.secondary?.mediaId) form.second = { media: c.secondary.mediaId, from: c.secondary.in ?? c.in, volume: c.secondary.volume };
    if (l.type === "split" || l.type === "pip") {
      const other = flip ? c.mediaId : c.secondary?.mediaId;
      const own = l.type === "pip" ? l.secondaryCrop : l.primaryCrop, theirs = l.type === "pip" ? l.primaryCrop : l.secondaryCrop;
      if (own) form.crop = box(own);
      form.second = { ...(other && { media: other, from: flip ? c.in : c.secondary?.in ?? 0 }), ...(theirs && { crop: box(theirs) }), volume: flip ? c.volume : c.secondary?.volume ?? 0 };
      if (l.type === "split") form.ratio = l.ratio; else form.box = box(l.rect);
    }
    return form;
  }

  /** Ids of removed things are not used again, so an id in a note or an answer never changes its meaning. */
  private nextGroup() { return Math.max(0, ...[...this.items.map((x) => x.clip), ...this.base?.t.main ?? []].map((c) => Number(/^c(\d+)/.exec(c.id)?.[1] ?? 0))) + 1; }
  /** Puts the clips of each form at an index and names them: c4, or c4-1, c4-2 when tightening split it. */
  insertClips(index: number, forms: ClipForm[], keep?: { id: string; replaces: string[]; look: ClipForm; media: string }) {
    forms.forEach((f, n) => {
      const look = keep && n && keep.look.second ? { ...keep.look, second: { ...keep.look.second, from: undefined } } : keep?.look;
      const { form, scene } = this.picture(look ? this.inherit(look, f) : f);
      let made: Clip[];
      try { made = this.pieces(form, this.items.slice(0, index), n ? undefined : keep?.media); }
      catch (e) { throw new Error(`Clip ${n + 1} of ${forms.length}: ${(e as Error).message}`); }
      // A correction made for one recording does not fit another.
      if (keep && !REPAIRS.some((k) => f[k] !== undefined)) for (const c of made) if (voiceOf(c).mediaId !== keep.media) setRepair(c, this.soundOnly(c), undefined);
      const id = keep && n === 0 ? keep.id : `c${this.nextGroup()}`;
      if (f.transition === "none") this.cuts.add(id);
      this.items.splice(index, 0, ...made.map((clip, i): Item => ({ clip: { ...clip, id: made.length > 1 ? `${id}_${i + 1}` : id }, ...(keep && n === 0 && { replaces: keep.replaces }) })));
      if (scene) { if (keep && !n) this.dropPicture(keep.replaces); this.scenes.push({ clip: id, ...scene }); }
      index += made.length;
    });
  }
  /** Scenes that are the picture of a clip, waiting to become overlays. */
  private scenes: { clip: string; scene: string; props?: Record<string, unknown> | undefined }[] = [];
  /** Takes the scene out of `second`: it is laid over the clip from its first to its last moment, and what is left of `second` is footage. */
  private picture(f: ClipForm) {
    if (!f.second?.scene) return f.second?.props ? fail("second.props belong to second.scene.") : { form: f, scene: undefined };
    const { scene, props, ...rest } = f.second, { second: _, ...form } = f;
    return { form: Object.keys(rest).length ? { ...form, second: rest } : form as ClipForm, scene: { scene, props } };
  }
  /** Removes the scene that was the picture of these clips. */
  private dropPicture(clips: string[]) { this.t.overlays = this.t.overlays.filter((o) => !(o.type === "scene" && o.layer === PICTURE && "clip" in o.at && clips.some((c) => group(c) === group((o.at as { clip: string }).clip)))); }
  /** A replacement keeps the speed and layout of what it replaces unless it says otherwise. */
  private inherit(look: ClipForm, f: ClipForm): ClipForm {
    if (f.layout || f.second || f.crop || f.focus || f.amount !== undefined) return { speed: look.speed, volume: look.volume, ...pick({ color: look.color, steady: look.steady, cutout: look.cutout, backdrop: look.backdrop }), ...f, ...(f.cutout === "none" && { backdrop: undefined }) };
    return { ...look, ...f, ...(f.cutout === "none" && { backdrop: undefined }) };
  }

  find(ref: string): number[] {
    const hit = (id?: string) => id !== undefined && (id === ref || group(id) === ref);
    const found = this.items.flatMap((x, i) => (hit(x.clip.id) || (!!x.base && hit(x.base)) ? [i] : []));
    // An exact piece id wins over its group.
    const exact = this.items.flatMap((x, i) => (x.clip.id === ref ? [i] : []));
    return exact.length ? exact : found;
  }
  private need(ref: string): number[] {
    const found = this.find(ref);
    return found.length ? found : fail(`There is no clip "${ref}". Clips now: ${[...new Set(this.items.map((x) => group(x.clip.id)))].join(", ")}.`);
  }
  private after(ref: string | undefined, op: string): number {
    if (!ref) return fail(`"${op}" needs after: a clip id, "start" or "end".`);
    return ref === "start" ? 0 : ref === "end" ? this.items.length : this.need(ref).at(-1)! + 1;
  }
  /** Shortens, or with other bounds lengthens, a clip in its own source time. Both pictures move together. */
  private bound(c: Clip, from: number, to: number): Clip {
    // A frozen picture stays the same picture; only how long it stands changes.
    if (c.freeze) return { ...c, out: round(c.in + to - from) };
    return { ...c, in: round(from), out: round(to), ...(c.secondary?.in !== undefined && { secondary: { ...c.secondary, in: Math.max(0, round(c.secondary.in + from - c.in)) } }) };
  }
  /** Takes a range of source time out of an item. */
  private carve(index: number, from: number, to: number): number {
    const item = this.items[index]!, { clip } = item, parts: Clip[] = [];
    if (to <= clip.in || from >= clip.out) return index + 1;
    if (from - clip.in >= SHORTEST) parts.push(this.bound(clip, clip.in, from));
    if (clip.out - to >= SHORTEST) { const { transitionIn: _, ...rest } = this.bound(clip, to, clip.out) as Clip; parts.push(parts.length ? rest as Clip : { ...rest, ...(clip.transitionIn && { transitionIn: clip.transitionIn }) } as Clip); }
    if (parts.length === 2) {
      // Numbers of pieces that were cut earlier stay unused too.
      const g = group(clip.id), piece = new RegExp(`^${g}_(\\d+)$`), n = Math.max(0, ...[...this.items.map((x) => x.clip), ...this.base?.t.main ?? []].map((c) => Number(piece.exec(c.id)?.[1] ?? 0)));
      if (clip.id === g) { parts[0]!.id = `${g}_${n + 1}`; parts[1]!.id = `${g}_${n + 2}`; } else parts[1]!.id = `${g}_${n + 1}`;
    }
    this.items.splice(index, 1, ...parts.map((c) => ({ ...item, clip: c })));
    return index + parts.length;
  }

  // ---------- operations ----------

  private times(op: Operation) {
    const base = this.base!;
    if (op.from === undefined) fail(`"cut" needs from, and usually to: phrase or word ids, or output seconds of the base version.`);
    const a = asSeconds(op.from!), b = op.to === undefined ? undefined : asSeconds(op.to);
    if (a !== undefined) {
      if (b === undefined || b <= a) fail(`"cut" in seconds needs to after from.`);
      return base.spans.flatMap((s) => {
        const from = Math.max(a, s.start), to = Math.min(b!, s.end);
        if (to - from < 0.02) return [];
        // Cut whole words: one that is mostly inside goes, one that is mostly outside stays.
        const ws = base.words.filter((w) => w.clipId === s.clip.id), mid = (w: OutputWord) => (w.start + w.end) / 2;
        const before = ws.findLast((w) => mid(w) < from), first = ws.find((w) => mid(w) >= from && mid(w) < to), last = ws.findLast((w) => mid(w) >= from && mid(w) < to), next = ws.find((w) => mid(w) >= to);
        const x = from <= s.start + 0.02 ? s.start : Math.max(before?.end ?? s.start, Math.min(from, first?.start ?? from)), y = to >= s.end - 0.02 ? s.end : Math.min(next?.start ?? s.end, Math.max(to, last?.end ?? to));
        return y - x < 0.02 ? [] : [{ id: s.clip.id, from: outputToSource(s, x), to: outputToSource(s, y) }];
      });
    }
    const start = this.point(String(op.from), base.t.main), stop = op.to === undefined ? undefined : this.point(String(op.to), base.t.main);
    const x = findWords(this.ctx, start.ref, start.media ?? this.speakerOf(start.ref)), y = stop ? findWords(this.ctx, stop.ref, x.mediaId) : x;
    if (y.mediaId !== x.mediaId) fail(`"${op.from}" is in ${x.mediaId} and "${op.to}" in ${y.mediaId}. Use one cut for each.`);
    if (y.last < x.first) fail(`"${op.to}" comes before "${op.from}" in the recording.`);
    const order = new Map(x.words.slice(x.first, y.last + 1).map((w, i) => [w.id, i])), runs: OutputWord[][] = [], seen = new Set<string>();
    let again = false, last = Infinity;
    for (const w of base.words) {
      const i = w.mediaId === x.mediaId ? order.get(w.id) : undefined;
      if (i === undefined) continue;
      if (i <= last) runs.push([]);
      runs.at(-1)!.push(w); last = i; again ||= seen.has(w.id); seen.add(w.id);
    }
    const clip = start.clip ?? stop?.clip, picked = clip ? runs.filter((r) => r.some((w) => w.clipId === clip || group(w.clipId) === clip)) : runs, gone = picked.flat();
    if (!gone.length) fail(`None of the words from ${op.from} to ${op.to ?? op.from} are in ${clip ?? "this edit"}.`);
    if (again && !clip) { const places = [...new Set(runs.map((r) => group(r[0]!.clipId)))]; fail(`${op.from}${op.to === undefined ? "" : ` to ${op.to}`} plays ${runs.length} times, in ${places.join(" and ")}. Say which one: from "${places[0]}:${start.ref}"${places[1] ? ` or "${places[1]}:${start.ref}"` : ""}, with one cut for each.`); }
    return base.spans.flatMap((s) => {
      const mine = gone.filter((w) => w.clipId === s.clip.id);
      if (!mine.length) return [];
      const ws = base.words.filter((w) => w.clipId === s.clip.id), i = ws.indexOf(mine[0]!), j = ws.indexOf(mine.at(-1)!);
      const before = ws[i - 1], next = ws[j + 1];
      return [{ id: s.clip.id,
        from: outputToSource(s, before ? Math.min(mine[0]!.start, before.end + Math.min(0.1, (mine[0]!.start - before.end) / 2)) : s.start),
        to: outputToSource(s, next ? Math.max(mine.at(-1)!.end, next.start - Math.min(0.07, (next.start - mine.at(-1)!.end) / 2)) : s.end) }];
    });
  }
  /** Splits "c3:p5" into the clip and the words. */
  private point(ref: string, clips: Clip[]): { ref: string; clip?: string; media?: string } {
    const m = IN_CLIP.exec(ref.trim());
    if (!m) return { ref };
    const c = clips.find((x) => x.id === m[1] || group(x.id) === m[1]) ?? fail(`There is no clip "${m[1]}". Clips: ${[...new Set(clips.map((x) => group(x.id)))].join(", ")}.`);
    return { ref: m[2]!, clip: m[1]!, media: voiceOf(c).mediaId };
  }
  /** The media that a bare word or phrase id must mean: the only voice of this edit that has such an id, or the only one that says it here. */
  private speakerOf(ref: string) {
    const only = this.onlyVoice(), id = /^[pw]\d+$/.exec(ref.trim())?.[0];
    if (only || !id) return only;
    const said = new Map([...new Set(this.items.map((x) => this.voice(x.clip).mediaId))].flatMap((m) => {
      const t = this.ctx.transcripts.get(m), found = id[0] === "p" ? t?.phrases.find((p) => p.id === id)?.wordIds : t?.words.some((w) => w.id === id) ? [id] : undefined;
      return found ? [[m, new Set(found)] as const] : [];
    }));
    if (said.size === 1) return [...said.keys()][0];
    const heard = new Set(this.now().words.filter((w) => said.get(w.mediaId)?.has(w.id)).map((w) => w.mediaId));
    return heard.size === 1 ? [...heard][0] : undefined;
  }
  private onlyVoice() { const v = new Set(this.items.map((x) => this.voice(x.clip).mediaId)); return v.size === 1 ? [...v][0] : undefined; }

  async apply(op: Operation) {
    const state = () => JSON.stringify([this.items.map((x) => x.clip), this.t, this.waiting.length, this.scenes]), before = state(), notes = this.notes.length;
    await this.perform(op);
    if (state() !== before) return;
    fail(this.notes.slice(notes).join(" ") || (op.op === "cut" ? "What plays there was already removed or replaced by an earlier operation in this list." : op.op === "move" ? "The clips are already in that place." : op.op === "replace" ? "The new clips are the same as the old ones." : "The edit already has these values, so this would change nothing."));
  }
  private async perform(op: Operation) {
    await this.looks([...op.clips ?? [], ...(op.op === "change" && op.set ? [op.set as ClipForm] : [])]);
    const ids = op.ids ?? [], { overlays, audio } = this.t;
    const needIds = () => { if (!ids.length) fail(`"${op.op}" needs ids.`); };
    const allowed: Record<Operation["op"], string[]> = { insert: ["after", "clips"], replace: ["ids", "clips"], remove: ["ids"], move: ["ids", "after"], trim: ["ids", "start", "end"], cut: ["from", "to"], change: ["ids", "set"], add: ["overlays", "music", "sfx"], set: ["set"], freeze: ["at", "seconds"], beat: ["ids"] };
    const extra = Object.keys(op).filter((k) => k !== "op" && op[k as keyof Operation] !== undefined && !allowed[op.op].includes(k));
    if (extra.length) fail(`"${op.op}" does not take ${extra.join(", ")}. It takes ${allowed[op.op].join(", ")}.`);
    const extras = [overlays, audio.music, audio.sfx] as { id: string }[][];
    switch (op.op) {
      case "insert": {
        if (!op.clips?.length) fail(`"insert" needs clips.`);
        this.insertClips(this.after(op.after, "insert"), op.clips!);
        return this.queue();
      }
      case "replace": {
        needIds();
        if (!op.clips?.length) fail(`"replace" needs clips. To only take clips out, use "remove".`);
        const at = ids.flatMap((id) => this.need(id)), first = Math.min(...at), old = this.items[first]!;
        const { second, ...look } = this.lookOf(old.clip), replaces = at.flatMap((i) => this.items[i]!.replaces ?? this.items[i]!.base ?? []), speaker = voiceOf(old.clip).mediaId;
        // Recordings in step find their own place; otherwise the new clip starts the second picture where the old one did.
        if (second?.media && this.lag(getMedia(this.ctx.project, speaker), getMedia(this.ctx.project, second.media)) !== undefined) delete second.from;
        this.items = this.items.filter((_, i) => !at.includes(i));
        // The name stays with the clip only when all of it was replaced: c3 must not mean both a new clip and the old pieces around it.
        const rest = this.items.some((x) => group(x.clip.id) === group(old.clip.id));
        this.insertClips(first, op.clips!, { id: rest ? `c${this.nextGroup()}` : group(old.clip.id), replaces, media: speaker, look: { ...look, ...(second && { second }) } });
        return this.queue();
      }
      case "remove": {
        needIds();
        for (const id of ids) {
          const list = extras.find((l) => l.some((x) => x.id === id));
          if (list) list.splice(list.findIndex((x) => x.id === id), 1);
          else { const at = this.needAny(id); this.items = this.items.filter((_, i) => !at.includes(i)); }
        }
        return;
      }
      case "move": {
        needIds();
        const at = [...new Set(ids.flatMap((id) => this.need(id)))], moving = at.map((i) => this.items[i]!);
        if (op.after && at.some((i) => this.find(op.after!).includes(i))) fail(`"${op.after}" is one of the clips being moved. Choose another clip for after.`);
        const mark: Item = { clip: { id: "" } as Clip };
        this.items.splice(this.after(op.after, "move"), 0, mark);
        this.items = this.items.filter((x) => !moving.includes(x));
        this.items.splice(this.items.indexOf(mark), 1, ...moving);
        return;
      }
      case "trim": {
        needIds();
        if (!op.start && !op.end) fail(`"trim" needs start or end: seconds to take off, negative to add back.`);
        for (const id of ids) { if (op.start) this.trim(id, op.start, "start"); if (op.end) this.trim(id, op.end, "end"); }
        return;
      }
      case "cut": {
        const cuts = this.times(op);
        if (!cuts.length) fail(`Nothing plays from ${op.from} to ${op.to}. The base version is ${outputDuration(this.base!.t).toFixed(1)}s long.`);
        for (const c of cuts) for (let i = 0; i < this.items.length;) i = this.items[i]!.base === c.id ? this.carve(i, c.from, c.to) : i + 1;
        return;
      }
      case "change": {
        needIds();
        if (!op.set || !Object.keys(op.set).length) fail(`"change" needs set, for example {"zoom": "in"} for a clip or {"seconds": 2} for an overlay.`);
        for (const id of ids) await this.change(id, op.set!);
        return;
      }
      case "add": {
        if (!op.overlays?.length && !op.music?.length && !op.sfx?.length) fail(`"add" needs overlays, music or sfx. To add clips, use "insert".`);
        return this.queue(op.overlays, op.music, op.sfx);
      }
      case "freeze": return this.freeze(op.at ?? fail(`"freeze" needs at: the word, clip or output second to stop on.`), op.seconds ?? 2);
      case "beat": return this.beat(ids);
      case "set": return this.settings(parse(SetEdit, op.set ?? {}, "set"));
    }
  }
  /** Takes the user's colour looks into the project, before anything refers to them. */
  async looks(forms: ClipForm[]) { for (const f of forms) if (f?.color && typeof f.color === "object") for (const w of await keepLook(this.ctx.project.id, f.color)) this.say(w); }
  /** Measures green screens, whose colour differs from recording to recording. Once per recording. */
  async settle() {
    const todo = Map.groupBy(this.items.filter(({ clip }) => { const r = repairOn(clip, this.soundOnly(clip)); return r?.cut?.what === "screen" && !r.cut.screen; }).map((x) => x.clip), (c) => repaired(c, this.soundOnly(c)).mediaId);
    for (const [id, clips] of todo) {
      const media = getMedia(this.ctx.project, id), at = clips.map((c) => repaired(c, this.soundOnly(c))), longest = at.reduce((a, b) => (b.out - b.in > a.out - a.in ? b : a));
      const s = await findScreen(media, media.path, { start: longest.in, end: Math.min(longest.out, media.kind === "image" ? Infinity : media.duration) });
      if (!s.screen) return fail(`${id}: ${s.why.join(" ")}`);
      if (s.sure !== "high") this.say(`The green or blue screen in ${id}: ${s.why.join(" ")}`);
      for (const c of clips) repairOn(c, this.soundOnly(c))!.cut!.screen = s.screen;
    }
  }
  /** The clips as they stand in the middle of a revision. */
  private now() { const t = { ...this.t, main: this.items.map((x) => x.clip) }; return { t, spans: clipSpans(t), words: outputWords(t, this.ctx.transcripts) }; }
  /** Stops the picture at a moment, silently, and then goes on from there. */
  private freeze(at: When, seconds: number) {
    const { spans, words } = this.now(), p = this.place(at, spans, words), t = Math.min(p.t, spans.at(-1)!.end - 0.001), i = spans.findIndex((s) => t < s.end), span = spans[i]!, item = this.items[i]!, { clip } = item;
    if (clip.freeze) fail("The picture stands still there already. Use trim on that clip to hold it longer.");
    if (this.soundOnly(clip)) fail("A narration cannot be stopped this way: its sound would stop too. Place the footage as second, and choose a moment to hold.");
    if (getMedia(this.ctx.project, clip.mediaId).kind === "image") fail("That is a still image already.");
    const v = voiceOf(clip), speaker = getMedia(this.ctx.project, v.mediaId), source = Math.min(clip.out, Math.max(clip.in, clip.in - v.in + offWord(this.ctx, speaker, v.in - clip.in + outputToSource(span, t), "in"))), done = (source - clip.in) / (clip.out - clip.in), z = clip.zoom, scale = z && round(z.from + (z.to - z.from) * (z.ease === "smooth" ? done * done * (3 - 2 * done) : done));
    const first = source - clip.in >= SHORTEST, second = clip.out - source >= SHORTEST, id = `c${this.nextGroup()}`;
    const { transitionIn, ...still } = clip, held: Clip = { ...still, id, in: round(source), out: round(source + seconds), speed: 1, freeze: true, ...(clip.secondary?.in !== undefined && { secondary: { ...clip.secondary, in: round(clip.secondary.in + source - clip.in) } }), ...(scale && { zoom: { from: scale, to: scale, ease: "linear" as const } }) };
    if (first && second) {
      const g = group(clip.id), piece = new RegExp(`^${g}_(\\d+)$`), n = Math.max(0, ...[...this.items.map((x) => x.clip), ...this.base?.t.main ?? []].map((c) => Number(piece.exec(c.id)?.[1] ?? 0)));
      const a = this.bound(clip, clip.in, source), { transitionIn: _, ...b } = this.bound(clip, source, clip.out);
      if (z && scale) { a.zoom = { from: z.from, to: scale, ease: z.from === scale ? z.ease : "linear" }; b.zoom = { from: scale, to: z.to, ease: "linear" }; }
      a.id = clip.id === g ? `${g}_${n + 1}` : clip.id;
      b.id = `${g}_${clip.id === g ? n + 2 : n + 1}`;
      this.items.splice(i, 1, { ...item, clip: a }, { clip: held }, { ...item, clip: b });
    } else {
      if (!first && transitionIn) { held.transitionIn = transitionIn; item.clip = still as Clip; }
      this.items.splice(first ? i + 1 : i, 0, { clip: held });
    }
    this.say(`${id} holds the picture for ${seconds}s. Put what it should show on it: overlays with at "${id}" and until "${id}". It is silent apart from music.`);
  }
  /** Items whose footage "beat" moved under them. */
  private slipped = new Set<Item>();
  /** Clips whose length "beat" may have changed. */
  private beaten = new Set<Item>();
  /** The highest piece number given in each clip by "beat". */
  private numbers = new Map<string, number>();
  /** Neighbouring pieces that "beat" made from one clip, taken together again, so that running it twice gives the same. */
  private units(): { first: number; items: Item[] }[] {
    const units: { first: number; items: Item[] }[] = [];
    this.items.forEach((x, i) => {
      const u = units.at(-1), a = u?.items.at(-1)!.clip, b = x.clip;
      if (u && a?.hits && b.hits && !a.freeze && !b.freeze && a.mediaId === b.mediaId && group(a.id) === group(b.id) && Math.abs(a.out - b.in) < 0.002 && alikeIn(a, b)) u.items.push(x); else units.push({ first: i, items: [x] });
    });
    return units;
  }
  /** Puts cuts between clips without speech, and marked hits inside them, on the beat of the music. */
  private async beat(ids: string[]) {
    const { t, spans, words } = this.now(), music = this.t.audio.music[0] ?? fail(`"beat" needs music in the edit. Add it first, in an operation before this one.`), media = getMedia(this.ctx.project, music.mediaId), wait = this.waiting.find((w) => w.item === music);
    const at = wait?.at !== undefined ? asSeconds(wait.at) === 0 ? 0 : this.place(wait.at, spans, words).t : resolveAnchor(t, music.at, this.ctx.transcripts) ?? 0, chosen = ids.length ? new Set(ids.flatMap((id) => this.need(id))) : undefined, spoken = new Set(words.map((w) => w.clipId));
    const beats = await findBeats(this.ctx.project.id, media), { fps } = this.t.format, marked = await userHits(this.ctx.project.id);
    const free = (c: Clip) => c.freeze || !spoken.has(c.id) && !this.soundOnly(c);
    const units = this.units().map((u) => {
      const a = u.items[0]!.clip, z = u.items.at(-1)!.clip, moving = !a.freeze && getMedia(this.ctx.project, a.mediaId).kind === "video", inside = (x: number) => x >= a.in - 1e-3 && x < z.out - 1e-3;
      // The user's own marks are read afresh each time, and win over an assistant's mark of the same moment.
      const mine = marked.filter((m) => m.mediaId === a.mediaId && inside(m.at)), given = [...u.items.flatMap(({ clip: c }) => (c.hits ?? []).filter((h) => h.at >= c.in - 1e-3 && h.at < c.out - 1e-3)), ...(a.hits ?? []).filter((h) => !inside(h.at))].filter((h) => !h.user);
      const hits: Hit[] = moving ? [...given.filter((h) => !mine.some((m) => Math.abs(m.at - h.at) < 0.1)), ...mine.map((m): Hit => { const same = given.find((h) => Math.abs(m.at - h.at) < 0.1), strong = m.strong || same?.strong; return { at: m.at, user: true, ...(strong && { strong }), ...(same?.ramp && { ramp: true }) }; })].sort((x, y) => x.at - y.at) : [];
      return { ...u, a, z, hits, here: hits.filter((h) => inside(h.at)), free: u.items.every((x, k) => (!chosen || chosen.has(u.first + k)) && free(x.clip)), speed: ownSpeed(a) };
    });
    // Marks that are gone leave nothing behind: the clip plays at its own speed again.
    for (const u of units) if (u.free && !u.hits.length && u.items.some((x) => ownSpeed(x.clip) !== x.clip.speed)) { this.fitPieces(u.items, u.z, [], u.speed, [{ in: u.a.in, out: u.z.out, speed: u.speed, main: false }]); u.a = u.z = u.items[0]!.clip; }
    const drops = beats.changes.filter((c) => c.kind === "drop");
    if (beats.steady === "no" && !drops.length && !(beats.accents.length && units.some((u) => u.free && u.here.length))) fail(`${media.id}: ${beats.note}`);
    if (!units.some((u) => u.free)) fail("Every clip here has speech, and words are not cut to fit music. Put b-roll on the beat instead, or give clips without speech.");
    const length = (c: Clip) => (c.out - c.in) / c.speed;
    const snapped = snapCuts(units.map(({ items, a, here, free, speed }) => {
      const other = a.secondary?.mediaId ? getMedia(this.ctx.project, a.secondary.mediaId) : undefined, own = getMedia(this.ctx.project, a.mediaId), left = (m: Media, from: number) => m.kind === "video" ? m.duration - from : Infinity, second = a.secondary?.in ?? a.in;
      const room = a.freeze ? Infinity : Math.min(left(own, a.in), other ? left(other, second) : Infinity);
      const out = (h: Hit) => { let n = 0; for (const { clip: c } of items) { if (h.at < c.out - 1e-3 || c === items.at(-1)!.clip) return n + Math.max(0, h.at - c.in) / c.speed; n += length(c); } return n; };
      return { length: items.reduce((n, x) => n + length(x.clip), 0), fixed: !free, max: room / a.speed, speed, from: other?.kind === "video" ? Math.max(0, a.in - second) : 0, to: a.in + room, split: items.some((x) => x.clip.zoom?.ease === "snap" && x.clip.zoom.from !== x.clip.zoom.to), hits: free ? here.map((h) => ({ at: h.at, out: out(h), strong: h.strong, ramp: h.ramp })) : [] };
    }), beats, { music: music.in - at, fps, starts: music.in, until: Math.min(media.duration, music.in + (music.duration ?? Infinity)) });
    let moved = 0;
    const on = { beat: 0, bar: 0, drop: 0, accent: 0, none: 0 }, landed: { id: string; name: string; t: number; on: string; off: number; strong?: boolean | undefined }[] = [], lost: string[] = [];
    this.items = units.flatMap((u, i) => {
      const s = snapped[i]!, { items, a, here } = u;
      if (!u.free) return items;
      on[s.on]++;
      const was = JSON.stringify(items.map((x) => [x.clip.in, length(x.clip)].map((n) => n.toFixed(3))));
      if (s.pieces) this.fitPieces(items, u.z, u.hits, u.speed, s.pieces.map((p) => ({ ...p, main: p.hit !== undefined && p.hit === mainHit(here, s.hits) })));
      else if (Math.abs(s.moved) > 1e-6) {
        // Only the end moves. Pieces of one clip share the change through the last of them.
        const last = items.at(-1)!, end = Math.max(1 / fps, s.length - items.slice(0, -1).reduce((n, x) => n + length(x.clip), 0));
        last.clip = { ...last.clip, out: Math.round((last.clip.in + end * last.clip.speed) * 1e6) / 1e6 };
        this.beaten.add(last);
      }
      if (JSON.stringify(items.map((x) => [x.clip.in, length(x.clip)].map((n) => n.toFixed(3)))) !== was) moved++;
      here.forEach((h, k) => { const x = s.hits[k], name = `${round(h.at)}s in ${group(a.id)}`; if (x) landed.push({ id: group(a.id), name, ...x, strong: h.strong }); else lost.push(name); });
      return items;
    });
    const count = (n: Record<string, number>, one: string) => (["drop", "bar", "beat", "accent"] as const).flatMap((k) => (n[k] ? [plural(n[k]!, k)] : [])).join(", ") || one;
    this.say(`Cuts set to ${media.id}${beats.bpm ? `, ${beats.bpm} beats a minute` : ""}: ${count(on, "none")}${on.none ? `, ${on.none} left where ${on.none > 1 ? "they were" : "it was"}, with no beat in reach` : ""}. ${plural(moved, "clip")} changed length or place.${beats.steady === "yes" ? "" : ` ${beats.note}`} Later changes of length move the cuts off the beat: run beat again last.`);
    if (landed.length) this.say(`Hits on the music, in output seconds: ${landed.slice(0, 30).map((h) => `${h.t.toFixed(2)} ${h.on} (${h.name})`).join(", ")}${landed.length > 30 ? ` and ${landed.length - 30} more` : ""}. Check them with check_frames.`);
    if (lost.length) this.say(`No beat in reach for the hit at ${lost.slice(0, 10).join(", ")}. Make the clip longer, or mark fewer hits in it.`);
    const speech = units.filter((u) => !u.free && u.here.length && u.items.some((x) => spoken.has(x.clip.id)));
    if (speech.length) this.say(`Hits in ${[...new Set(speech.map((u) => group(u.a.id)))].join(", ")} were left alone, because words are heard there. With volume 0 the clip can move.`);
    const big = landed.find((h) => h.strong && h.on !== "drop"), drop = big && drops.map((d) => round(d.t - big.t + at)).filter((x) => x >= 0).sort((x, y) => Math.abs(x - music.in) - Math.abs(y - music.in))[0];
    if (big && drop !== undefined && !landed.some((h) => h.on === "drop")) this.say(`The strong hit in ${big.id} is not on a drop. Set from of ${music.id} to ${drop}, then beat again, to put it there.`);
  }
  /** Plays the pieces in place of what `items` played before. Changes the list. */
  private fitPieces(items: Item[], z: Clip, hits: Hit[], speed: number, pieces: { in: number; out: number; speed: number; main: boolean }[]) {
    const old = [...items], a = old[0]!.clip, g = group(a.id), named = new RegExp(`^${g}_(\\d+)$`);
    // Two parts of one clip may both be cut here, so numbers given a moment ago count as well.
    let n = Math.max(this.numbers.get(g) ?? 0, ...[...this.items.map((x) => x.clip), ...this.base?.t.main ?? []].map((c) => Number(named.exec(c.id)?.[1] ?? 0)));
    const own = pieces.some((p) => p.speed !== speed), list = hits.map(({ speed: _, ...h }): Hit => h);
    const zoom = a.zoom && z.zoom && { from: a.zoom.from, to: z.zoom.to, ease: old.some((x) => x.clip.zoom?.ease === "snap") ? "snap" as const : old.length > 1 && a.zoom.from !== z.zoom.to ? "smooth" as const : a.zoom.ease };
    const total = pieces.reduce((m, p) => m + (p.out - p.in) / p.speed, 0), snap = zoom?.ease === "snap" ? Math.max(0, pieces.findIndex((p) => p.main)) : -1;
    const scale = (x: number) => round(zoom!.from + (zoom!.to - zoom!.from) * (zoom!.ease === "smooth" ? x * x * (3 - 2 * x) : x));
    let done = 0;
    items.length = 0;
    pieces.forEach((p, i) => {
      const from = old[Math.min(i, old.length - 1)]!, { transitionIn, zoom: _, pace: __, ...clip } = this.bound(a, p.in, p.out), begun = done / total;
      done += (p.out - p.in) / p.speed;
      const look = !zoom ? undefined : pieces.length === 1 ? zoom : snap >= 0 ? i === snap ? zoom : { from: i < snap ? zoom.from : zoom.to, to: i < snap ? zoom.from : zoom.to, ease: "smooth" as const } : { from: scale(begun), to: scale(done / total), ease: "linear" as const };
      const id = pieces.length === 1 ? a.id : i < old.length && old[i]!.clip.id !== g ? old[i]!.clip.id : `${g}_${++n}`;
      const item: Item = i < old.length ? from : { ...from };
      item.clip = { ...clip, id, in: p.in, out: p.out, speed: p.speed, hits: list, ...(own && { pace: speed }), ...(look && { zoom: look }), ...(!i && transitionIn && { transitionIn }) };
      items.push(item);
      this.slipped.add(item);
      this.beaten.add(item);
    });
    this.numbers.set(g, n);
  }
  /** How the user's script spells the words of a recording. */
  private script(mediaId: string): Written { return (id) => this.ctx.spelling?.get(`${mediaId}:${id}`); }
  /** Every place where a text is said, whether the recognizer, a caption fix or the script spells it that way. */
  private saidAt(text: string) { return [...this.ctx.transcripts.values()].flatMap((tr) => usesOf(tr.words, text, [shownBy(this.t, tr.mediaId), this.script(tr.mediaId)]).map((use) => ({ tr, use, keys: use.map((i) => `${tr.mediaId}:${tr.words[i]!.id}`) }))); }
  private isMasked(key: string) { return !!this.t.audio.masks?.some((m) => `${m.mediaId}:${m.word}` === key); }
  private coverWord({ mediaId, words }: Transcript, i: number, sound: "bleep" | "mute") {
    const w = words[i]!, key = `${mediaId}:${w.id}`, c = this.t.captions.corrections, masks = this.t.audio.masks ??= [], old = masks.find((m) => m.mediaId === mediaId && m.word === w.id);
    if (old) return void (old.sound = sound);
    if (c[key] !== "") c[key] = maskText(c[key] ?? w.text);
    masks.push({ mediaId, word: w.id, sound, text: w.text });
  }
  private uncoverWord(tr: Transcript, i: number) {
    const { audio, captions: { corrections: c } } = this.t, key = (k: number) => `${tr.mediaId}:${tr.words[k]!.id}`, reset = (k: number) => { const s = this.script(tr.mediaId)(tr.words[k]!.id); if (s === undefined) delete c[key(k)]; else c[key(k)] = s; };
    if (!this.isMasked(key(i))) return;
    audio.masks = audio.masks!.filter((m) => m.mediaId !== tr.mediaId || m.word !== tr.words[i]!.id);
    // A fix that wrote two words as one starred the word before as well.
    for (let k = i; k > 0 && c[key(k)] === "" && !this.isMasked(key(k - 1));) if (c[key(--k)]?.includes("*")) { reset(k); break; }
    reset(i);
  }
  /** Covers what the hidden texts still leave open, such as footage or a reworded line that came later. Returns the words it covered. */
  private cover(): string[] {
    const found: string[] = [], { corrections } = this.t.captions;
    if (!this.t.audio.masks && !this.t.audio.hidden) return found;
    for (const tr of this.ctx.transcripts.values()) {
      for (const { hidden, use } of uncovered(this.t, tr, this.script(tr.mediaId))) for (const i of use) { const key = `${tr.mediaId}:${tr.words[i]!.id}`; if (!this.isMasked(key)) { this.coverWord(tr, i, hidden.sound); found.push(key); } }
      for (const i of readable(this.t, tr, this.script(tr.mediaId))) { const key = `${tr.mediaId}:${tr.words[i]!.id}`; corrections[key] = maskText(corrections[key] ?? tr.words[i]!.text); }
    }
    return found;
  }
  /** Words that were masked in a transcript that has been replaced since. They must all be found again, or the user must say what became of them. */
  private unsure = new Map<string, string[]>();
  private checkMasks() {
    const { audio, captions: { corrections: c } } = this.t;
    for (const [id, ms] of Map.groupBy(audio.masks ?? [], (m) => m.mediaId)) {
      const tr = this.ctx.transcripts.get(id), byId = new Map(tr?.words.map((w) => [w.id, w]));
      if (!tr) continue;
      if (ms.every((m) => fits(this.t, m, byId.get(m.word)))) { for (const m of ms) m.text ??= byId.get(m.word)!.text; continue; }
      // One wrong word means that all ids of this recording are others now.
      this.unsure.set(id, ms.map((m) => m.text ?? "?"));
      audio.masks = audio.masks!.filter((m) => m.mediaId !== id);
      for (const h of audio.hidden ?? []) if (h.kept) h.kept = h.kept.filter((k) => !k.startsWith(`${id}:`));
      for (const [k, shown] of Object.entries(c)) if (k.startsWith(`${id}:`) && shown.includes("*")) { const s = this.ctx.spelling?.get(k); if (s === undefined) delete c[k]; else c[k] = s; }
    }
  }
  /** Words nobody should hear or read. By spelling every use, now and later. By id that use and every one added later, but not the others that are in the edit now. */
  private mask(f: { words: string[]; sound?: "bleep" | "mute" | "none" | undefined }) {
    const { audio } = this.t, off = f.sound === "none", sound = f.sound === "mute" ? "mute" : "bleep", done = new Set<string>(), asked = new Set<string>(), playing = new Set(this.now().words.map((w) => `${w.mediaId}:${w.id}`));
    /** Small words such as "it" are hidden where they were pointed at, not wherever they are said. */
    const telling = (text: string) => text.split(/\s+/).some((x) => tokens(x).length && weight(x.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "")) >= 1);
    const hide = (text: string, kept: string[] = []) => { const h = { text, sound, ...(kept.length && { kept }) } as const, list = audio.hidden ??= [], i = list.findIndex((x) => letters(x.text) === letters(text)); if (i < 0) list.push(h); else list[i] = h; };
    const open = (uses: { tr: Transcript; use: number[] }[]) => {
      for (const { tr, use } of uses) for (const i of use) this.uncoverWord(tr, i);
      audio.hidden = audio.hidden?.flatMap((h) => {
        const all = this.saidAt(h.text), free = all.filter((u) => u.keys.some((k) => done.has(k)));
        return !free.length ? [h] : all.some((u) => !free.includes(u) && u.keys.every((k) => this.isMasked(k))) ? [{ ...h, kept: [...new Set([...h.kept ?? [], ...free.flatMap((u) => u.keys)])] }] : [];
      });
    };
    for (const ref of f.words) {
      if (/^(?:[\w-]+:)?[pw]\d+$/.test(ref)) {
        const { mediaId, words, first, last } = findWords(this.ctx, ref, this.speakerOf(ref)), tr = this.ctx.transcripts.get(mediaId)!, use = words.slice(first, last + 1).map((_, k) => first + k);
        const text = use.map((i) => { const { id, text } = words[i]!, shown = this.t.captions.corrections[`${mediaId}:${id}`] ?? this.script(mediaId)(id) ?? text; return shown.includes("*") ? text : shown; }).filter(Boolean).join(" ");
        this.unsure.delete(mediaId);
        for (const i of use) done.add(`${mediaId}:${words[i]!.id}`);
        if (off) { open([{ tr, use }]); continue; }
        for (const i of use) this.coverWord(tr, i, sound);
        if (use.length <= 3) for (const k of tokens(text)) if (telling(k)) asked.add(k);
        const known = audio.hidden?.find((h) => letters(h.text) === letters(text));
        if (!letters(text) || !telling(text) || known && !known.kept) continue;
        const others = this.saidAt(text).filter((u) => u.keys.some((k) => playing.has(k)) && !u.keys.every((k) => this.isMasked(k)));
        hide(text, [...new Set([...known?.kept?.filter((k) => !done.has(k)) ?? [], ...others.flatMap((u) => u.keys)])]);
        continue;
      }
      const uses = this.saidAt(ref), want = letters(ref); let known = !!audio.hidden?.some((h) => letters(h.text) === want);
      for (const [id, texts] of this.unsure) { const rest = texts.filter((x) => !letters(x) || !want.includes(letters(x))); known ||= rest.length < texts.length; if (rest.length) this.unsure.set(id, rest); else this.unsure.delete(id); }
      if (!uses.length && !(off && known)) fail(`"${ref}" is not in the transcript. It may be written in another way there: read it, and mask by word id.`);
      for (const u of uses) for (const k of u.keys) done.add(k);
      if (off) { audio.hidden = audio.hidden?.filter((h) => letters(h.text) !== want); open(uses); continue; }
      for (const k of tokens(ref)) asked.add(k);
      hide(ref.trim());
      for (const { tr, use } of uses) for (const i of use) this.coverWord(tr, i, sound);
    }
    this.cover();
    if (!audio.masks?.length) delete audio.masks;
    if (!audio.hidden?.length) delete audio.hidden;
    if (off) return;
    const said = this.now().words, forms = (w: OutputWord) => [w.text, this.t.captions.corrections[`${w.mediaId}:${w.id}`], this.script(w.mediaId)(w.id)].flatMap((x) => x && !x.includes("*") ? tokens(x) : []);
    const more = said.filter((w) => !this.isMasked(`${w.mediaId}:${w.id}`) && forms(w).some((x) => [...asked].some((a) => x === a || a.length > 3 && x.includes(a))));
    if (more.length) this.say(`Also said and not masked: ${more.slice(0, 10).map((w) => `${w.id} "${w.text}"`).join(", ")}. To mask every use, give the word itself.`);
    this.say(`${plural(said.filter((w) => done.has(`${w.mediaId}:${w.id}`)).length, "word")} of this edit masked in sound and captions.${audio.hidden?.some((h) => !h.kept) ? ` ${audio.hidden.filter((h) => !h.kept).slice(0, 5).map((h) => `"${cut(oneLine(h.text), 60)}"`).join(", ")} will also be starred in titles, graphics and published text, and masked in footage added later.` : " Titles and other graphics that show the word are not changed."} Listen once before posting: only words the transcript has can be found.`);
  }
  private needAny(id: string) {
    const at = this.find(id), other = [...this.t.overlays, ...this.t.audio.music, ...this.t.audio.sfx].map((x) => x.id);
    return at.length ? at : fail(`There is no "${id}" in this edit. Clips: ${[...new Set(this.items.map((x) => group(x.clip.id)))].join(", ")}. Overlays, music and sfx: ${other.join(", ") || "none"}.`);
  }
  private trim(id: string, by: number, side: "start" | "end") {
    const at = this.need(id), length = () => this.items.reduce((n, x) => n + (x.clip.out - x.clip.in) / x.clip.speed, 0), before = length();
    let left = by;
    if (at.length === 1 && this.items[at[0]!]!.clip.freeze) {
      const item = this.items[at[0]!]!, { clip } = item;
      if (clip.out - clip.in - by < 0.1) fail(`"${id}" stands for ${(clip.out - clip.in).toFixed(1)}s. Use "remove" to take it out.`);
      item.clip = { ...clip, out: round(clip.out - by) };
      return;
    }
    for (const i of side === "start" ? at : at.toReversed()) {
      const item = this.items[i]!, { clip } = item, step = left * clip.speed, media = getMedia(this.ctx.project, clip.mediaId), v = this.voice(clip), speaker = getMedia(this.ctx.project, v.mediaId);
      if (step >= clip.out - clip.in - SHORTEST && at.length > 1) { left -= (clip.out - clip.in) / clip.speed; item.clip = { ...clip, id: "" }; if (left > 0.01) continue; break; }
      if (step >= clip.out - clip.in - SHORTEST) fail(`"${id}" is only ${((clip.out - clip.in) / clip.speed).toFixed(1)}s long. Use "remove" to take it out.`);
      const limit = media.kind === "image" ? Infinity : media.duration;
      // Neither picture can start before its file does, and the speaker cannot run past its own end.
      const second = clip.secondary?.mediaId && getMedia(this.ctx.project, clip.secondary.mediaId).kind === "video" ? clip.secondary.in ?? clip.in : clip.in;
      const from = side === "start" ? Math.max(0, clip.in - second, clip.in - v.in + offWord(this.ctx, speaker, Math.max(0, v.in + step), "in")) : clip.in;
      const to = side === "end" ? Math.max(clip.in + 0.01, Math.min(limit, clip.out - v.out + offWord(this.ctx, speaker, Math.min(speaker.kind === "image" ? Infinity : speaker.duration, v.out - step), "out"))) : clip.out;
      item.clip = this.bound(clip, from, to);
      if (item.clip.out - item.clip.in < 0.04) fail(`Trimming "${id}" by ${by}s leaves nothing of it. Use "remove".`);
      break;
    }
    this.items = this.items.filter((x) => x.clip.id);
    if (!this.items.length) fail("That would remove every clip.");
    const done = before - length();
    if (Math.abs(done) < 0.01) fail(by > 0 ? `Taking ${by}s off the ${side} of "${id}" ends inside a word, and words stay whole, so nothing would change. Trim more, or cut the word by its id.` : `There is no more footage to add at the ${side} of "${id}".`);
    if (by < 0 && done - by > 0.25) this.say(`Only ${(-done).toFixed(1)}s could be added at the ${side} of "${id}", not ${-by}s.`);
  }
  private async change(id: string, set: Record<string, unknown>) {
    const { overlays, audio } = this.t, o = overlays.find((x) => x.id === id), m = audio.music.find((x) => x.id === id), s = audio.sfx.find((x) => x.id === id);
    if (o) {
      const f = parse(OverlayForm.partial(), set, `overlay "${id}"`);
      if (f.seconds !== undefined && f.until !== undefined) fail("Give until or seconds, not both.");
      if ((f.scene && o.type !== "scene") || (f.media && o.type !== "media")) fail(`"${id}" is a ${o.type} overlay. Remove it and add another to change its kind.`);
      if (o.type === "scene") { if (f.scene) o.scene = f.scene; o.props = { ...o.props, ...f.props }; if (f.volume !== undefined) o.volume = f.volume; }
      else Object.assign(o, pick({ mediaId: f.media, in: f.from, rect: rect(f.box), fit: f.fit, motion: f.motion, enter: f.enter, exit: f.exit, volume: f.volume }));
      Object.assign(o, pick({ duration: f.seconds, layer: f.layer, behind: f.behind }));
      if (!o.behind) delete o.behind;
      if (f.seconds !== undefined) delete o.until;
      if (f.at !== undefined || f.until !== undefined) this.waiting.push({ overlay: o, at: f.at, until: f.until });
    } else if (m) {
      const f = parse(MusicForm.partial(), set, `music "${id}"`);
      Object.assign(m, pick({ mediaId: f.media, in: f.from, duration: f.seconds, volume: f.volume, duck: f.duck, fade: f.fade }));
      if (f.at !== undefined) this.waiting.push({ item: m, at: f.at });
    } else if (s) {
      const f = parse(SfxForm.partial(), set, `sfx "${id}"`);
      Object.assign(s, pick({ sound: f.sound, volume: f.volume }));
      if (f.at !== undefined) this.waiting.push({ item: s, at: f.at });
    } else {
      const given = parse(ClipForm, set, `clip "${id}"`), { form: f, scene } = this.picture(given), at = this.needAny(id);
      if (scene) {
        this.dropPicture(at.map((i) => this.items[i]!.base ?? this.items[i]!.clip.id));
        this.scenes.push({ clip: id, ...scene });
        await this.queue();
        if (!Object.keys(f).length) return;
      }
      if (f.media !== undefined || f.from !== undefined || f.to !== undefined || f.tighten !== undefined) fail(`"change" keeps what a clip shows. To use other footage, use "replace"; to shorten it, "trim" or "cut".`);
      const total = at.reduce((n, i) => n + this.items[i]!.clip.out - this.items[i]!.clip.in, 0);
      if (f.hits) checkHits(f.hits, getMedia(this.ctx.project, voiceOf(this.items[at[0]!]!.clip).mediaId), at.map((i) => { const v = voiceOf(this.items[i]!.clip); return [v.in, v.out]; }));
      let done = 0;
      for (const i of at) {
        const { clip } = this.items[i]!, v = voiceOf(clip), old = this.lookOf(clip), length = v.out - v.in, media = getMedia(this.ctx.project, v.mediaId), start = voiceOf(this.items[at[0]!]!.clip).in;
        const layout = f.layout ?? (f.second && !old.second ? undefined : old.layout);
        // What only the old layout knows is left behind; what both share, such as crops and volumes, moves along.
        for (const [k, ...fits] of [["focus", "fill", "medium", ...(f.layout ? [] : ["fit"])], ["amount", ...(f.layout ? [] : ["fit"])], ["ratio", "split"], ["background", "fit", "medium"], ["box", ...(f.layout && f.layout !== old.layout ? [] : ["pip", "corner"])], ["crop", "split", "pip", "corner"], ["second", "split", "pip", "corner", ...(media.kind === "audio" ? ["fill", "fit", "medium"] : [])]] as const) if (!(fits as readonly string[]).includes(layout ?? "split")) delete old[k];
        const same = !!old.second && (!f.second?.media || f.second.media === old.second.media), was = old.second?.from;
        if (f.cutout !== undefined && !f.box && f.cutout !== (old.cutout ?? "none")) delete old.box;
        if (!same) delete old.second; else delete old.second!.from;
        const second = old.second || f.second ? { ...old.second, ...f.second } : undefined, move = f.second?.from !== undefined || f.second?.sync !== undefined;
        // Asked to keep step without saying where: as they are at the start of the clip, unless their distance is known.
        if (same && f.second?.sync && f.second.from === undefined && second!.media && this.lag(media, getMedia(this.ctx.project, second!.media)) === undefined) this.lags.set(pairOf(media.id, second!.media), (was ?? 0) - start);
        const next = this.look({ ...old, ...f, ...(f.cutout === "none" && { backdrop: undefined }), layout, second }, media, v.in, v.out, this.items.slice(0, i).map((x) => x.clip), start, same && !move ? was : undefined);
        const zoom = f.zoom === undefined ? clip.zoom : this.zoom(f.zoom, done / total, (done + length) / total);
        const transition = f.transition === undefined ? clip.transitionIn : f.transition !== "none" && i === at[0] ? comesIn(f.transition) : undefined;
        if (f.transition === "none") this.cuts.add(clip.id);
        // Marks stay on the footage. A new speed is the clip's own from now on.
        const pace = ownSpeed(clip), bare = (h: Hit): Hit => { const { speed: _, ramp, ...rest } = h; return { ...rest, ...(ramp && !(f.speed !== undefined && id !== group(id) && pace !== clip.speed) && { ramp }) }; };
        if (!f.hits && clip.hits) next.hits = clip.hits.map(bare);
        if (f.speed === undefined && pace !== clip.speed) { if (f.hits && !f.hits.length) next.speed = pace; else next.pace = pace; }
        this.items[i]!.clip = { ...next, id: clip.id, ...(clip.freeze && { freeze: true, speed: 1 }), ...(zoom && { zoom }), ...(transition && { transitionIn: transition }) };
        done += length;
      }
    }
  }
  async settings(f: z.infer<typeof SetEdit>) {
    if (f.style) {
      const [was, now] = [await loadStyle(this.t.style).catch(() => undefined), await loadStyle(f.style)], c = this.t.captions, usual = { ...this.info?.captions, ...was?.captions };
      // The captions come along, unless somebody chose others.
      if (this.info && c.preset === usual.preset && c.position === usual.position && c.maxWords === usual.maxWords) { const { preset, position, maxWords } = { ...this.info.captions, ...now.captions }; Object.assign(c, { preset, position, maxWords }); }
      this.t.style = f.style; this.onStyle = now.backdrop.everywhere;
    }
    // A frame rate that was chosen stays when only the shape of the picture changes.
    const was = this.info ?? (this.t.format.id ? await loadFormat(this.t.format.id).catch(() => undefined) : undefined), own = was && this.t.format.fps !== was.fps ? this.t.format.fps : undefined;
    if (f.format) { this.info = await loadFormat(f.format); this.t.format = { id: f.format, width: this.info.width, height: this.info.height, fps: own ?? this.info.fps }; }
    if (f.fps) this.t.format.fps = f.fps;
    if (f.captions) await this.captions(f.captions);
    if (f.mask) this.mask(f.mask);
    if (f.denoise !== undefined) this.t.audio.denoise = f.denoise;
    if (f.loudness !== undefined) this.t.audio.targetLufs = f.loudness;
  }
  async captions(f: CaptionsForm) {
    const c = this.t.captions;
    if (f.preset && /^(none|off)$/i.test(f.preset)) f = { ...f, enabled: false, preset: undefined };
    if (f.preset && !(await loadScene(f.preset).catch(() => undefined))?.props.words) {
      const presets: string[] = [];
      for (const id of await listLibrary("scenes")) if ((await loadScene(id).catch(() => undefined))?.props.words) presets.push(id);
      fail(`"${f.preset}" is not a caption preset. Presets: ${presets.join(", ")}. To turn captions off: enabled: false.`);
    }
    Object.assign(c, pick({ enabled: f.enabled, preset: f.preset, position: f.position, maxWords: f.max_words, hideFillers: f.hide_fillers }));
    const qualify = (ref: string) => { const w = findWords(this.ctx, ref, this.speakerOf(ref)); return w.words.slice(w.first, w.last + 1).map((x) => `${w.mediaId}:${x.id}`); };
    for (const [key, tone] of Object.entries(f.colors ?? {})) for (const k of /^(?:[\w-]+:)?[pw]\d+$/.test(key) ? qualify(key) : key.split(/\s+/)) (c.tones ??= {})[k] = tone;
    if (f.emphasize) c.emphasize = f.emphasize.flatMap((e) => (/^(?:[\w-]+:)?[pw]\d+$/.test(e) ? qualify(e) : e.split(/\s+/)));
    for (const [key, text] of Object.entries(f.fix ?? {})) {
      if (/^(?:[\w-]+:)?w\d+$/.test(key)) { c.corrections[qualify(key)[0]!] = text; continue; }
      const parts = key.split(/\s+/).map(plain).filter(Boolean);
      let hits = 0;
      for (const id of new Set(this.items.map((x) => this.voice(x.clip).mediaId))) {
        const ws = this.ctx.transcripts.get(id)?.words ?? [];
        ws.forEach((_, i) => {
          if (!parts.length || !parts.every((p, k) => plain(ws[i + k]?.text ?? "") === p)) return;
          hits++;
          // The first word takes the whole correction, and the others disappear.
          parts.forEach((_, k) => { c.corrections[`${id}:${ws[i + k]!.id}`] = k ? "" : text + (/[.,?!]+$/.exec(ws[i + parts.length - 1]!.text)?.[0] ?? ""); });
        });
      }
      if (!hits) this.notes.push(`"${key}" was not found in the transcript, so that caption fix changed nothing.`);
    }
  }

  // ---------- graphics and sound ----------

  /** Anchors are resolved last, once the clips are final. */
  private waiting: { overlay?: Overlay; item?: { id: string; at: Anchor }; at?: When | undefined; until?: When | undefined }[] = [];
  private nextId(prefix: string) { return `${prefix}${Math.max(0, ...[this.t, ...(this.base ? [this.base.t] : [])].flatMap((t) => [...t.overlays, ...t.audio.music, ...t.audio.sfx]).map((x) => Number(new RegExp(`^${prefix}(\\d+)$`).exec(x.id)?.[1] ?? 0))) + 1}`; }
  async queue(overlays: OverlayForm[] = [], music: MusicForm[] = [], sfx: SfxForm[] = []) {
    overlays = [...this.scenes.splice(0).map(({ clip, scene, props }) => ({ scene, props, at: clip, until: clip, layer: PICTURE })), ...overlays];
    const none: Anchor = { t: 0 }, { project } = this.ctx;
    for (const [n, f] of overlays.entries()) {
      const where = `Overlay ${n + 1} of ${overlays.length}`;
      if (!!f.scene === !!f.media) fail(`${where}: give either scene or media.`);
      if (f.until !== undefined && f.seconds !== undefined) fail(`${where}: give until or seconds, not both.`);
      let o: Overlay;
      if (f.scene) {
        const wrong = (["from", "box", "fit", "motion", "enter", "exit"] as const).filter((k) => f[k] !== undefined);
        if (wrong.length) fail(`${where}: ${wrong.join(", ")} only work with media. A scene is placed through its props.`);
        const scene = await loadScene(f.scene);
        // With nothing behind it the scene is the whole picture, so it belongs in the middle and not above a face.
        if (f.layer === PICTURE && scene.props.position?.options?.includes("middle") && f.props?.position === undefined && this.need(String(f.at)).every((i) => { const { clip } = this.items[i]!; return !clip.secondary && getMedia(project, clip.mediaId).kind === "audio"; })) f.props = { ...f.props, position: "middle" };
        resolveProps(scene, f.props ?? {});
        if (scene.backdrop || this.onStyle && scene.tags.includes("full-screen")) this.cards.add(this.nextId("o"));
        o = { id: this.nextId("o"), type: "scene", scene: f.scene, props: f.props ?? {}, at: none, duration: f.seconds ?? scene.duration, layer: f.layer ?? 1, ...(f.volume !== undefined && { volume: f.volume }) };
      } else {
        const m = getMedia(project, f.media!), from = f.from ?? 0;
        if (m.kind === "audio") fail(`${where}: "${m.id}" is sound only. Use music or sfx.`);
        if (f.props) fail(`${where}: props only work with a scene.`);
        if (m.kind === "video" && from >= m.duration) fail(`${where}: "${m.id}" is ${m.duration.toFixed(1)}s long, so it cannot start at ${from}s.`);
        o = { id: this.nextId("o"), type: "media", mediaId: m.id, at: none, in: from, duration: f.seconds ?? (m.kind === "video" ? Math.min(3, m.duration - from) : 2.5), layer: f.layer ?? 0,
          ...(f.box && { rect: rect(f.box) }), fit: f.fit ?? "cover", volume: f.volume ?? 0, motion: f.motion ?? (m.kind === "image" && !f.box ? "push-in" : "none"), enter: f.enter ?? (f.box ? "pop" : "cut"), exit: f.exit ?? "cut" };
      }
      if (f.behind) o.behind = true;
      this.t.overlays.push(o);
      this.waiting.push({ overlay: o, at: f.at, until: f.until });
    }
    for (const f of music) {
      const m = getMedia(project, f.media);
      if (!m.hasAudio) fail(`"${m.id}" has no sound to use as music.`);
      const item = { id: this.nextId("a"), mediaId: m.id, at: none, in: f.from ?? 0, ...(f.seconds && { duration: f.seconds }), volume: f.volume ?? 0.25, duck: f.duck ?? true, fade: f.fade ?? 1 };
      this.t.audio.music.push(item);
      this.waiting.push({ item, at: f.at ?? 0 });
    }
    for (const f of sfx) {
      if (!SFX.includes(f.sound) && !project.media.some((m) => m.id === f.sound && m.hasAudio)) fail(`There is no sound "${f.sound}". Use ${SFX.join(", ")}, or the id of imported audio.`);
      const item = { id: this.nextId("s"), sound: f.sound, at: none, volume: f.volume ?? 0.6 };
      this.t.audio.sfx.push(item);
      this.waiting.push({ item, at: f.at });
    }
  }

  /** The clip and offset playing at an output time. Seconds become this, so later cuts carry the graphic along. */
  private moment(spans: Span[], t: number): { clip: string; offset: number } {
    const s = spans.find((x) => t < x.end) ?? fail(`${t}s is after the end: the edit is ${spans.at(-1)!.end.toFixed(1)}s long.`);
    return { clip: s.clip.id, offset: round(t - s.start) };
  }
  /** Where a moment of a base clip went. Undefined when nothing took its place. */
  private carry(at: { clip: string; offset: number }): Anchor | undefined {
    const { spans } = this.base!, old = spans.find((s) => s.clip.id === at.clip);
    if (!old) return undefined;
    const lengths = (xs: Item[]) => xs.reduce((n, x) => n + (x.clip.out - x.clip.in) / x.clip.speed, 0);
    const taken = this.items.filter((x) => x.replaces?.includes(at.clip));
    if (taken.length) {
      const from = Math.min(...spans.filter((s) => taken[0]!.replaces!.includes(s.clip.id)).map((s) => s.start));
      return { clip: taken[0]!.clip.id, offset: round(Math.min(old.start - from + at.offset, Math.max(0, lengths(taken) - 0.5))) };
    }
    const now = this.items.filter((x) => x.base === at.clip), one = now[0];
    // What came in with the clip still does when "beat" lets the clip start elsewhere in its footage.
    if (one && this.slipped.has(one) && Math.abs(at.offset) < 0.02) return { clip: one.clip.id, offset: at.offset };
    if (!one) {
      // This piece was cut, but the rest of its clip is still there: move to the next piece, or to the end of the one before.
      const rest = this.items.filter((x) => x.base && group(x.base) === group(at.clip)), next = rest.find((x) => x.clip.in >= old.clip.in), before = rest.at(-1);
      return next ? { clip: next.clip.id, offset: 0 } : before && { clip: before.clip.id, offset: round(Math.max(0, lengths([before]) - 0.5)) };
    }
    if (now.length === 1 && (at.offset < 0 || one.clip.in === old.clip.in && one.clip.out === old.clip.out && one.clip.speed === old.clip.speed)) return { clip: one.clip.id, offset: at.offset };
    const source = old.clip.in + at.offset * old.clip.speed, hit = now.find((x) => source <= x.clip.out) ?? now.at(-1)!;
    return { clip: hit.clip.id, offset: round(Math.min(Math.max(0, source - hit.clip.in), hit.clip.out - hit.clip.in) / hit.clip.speed) };
  }
  /** `from`: the output time an end must come after. `spoken`: the word it was placed on, which later revisions follow. */
  private place(v: When, spans: Span[], words: OutputWord[], from?: number): { at: Anchor; t: number; spoken?: OutputWord | undefined; places?: string[] } {
    const n = asSeconds(v), end = from !== undefined;
    if (n !== undefined) {
      const a = this.moment(this.base?.spans ?? spans, end ? Math.min(n, (this.base?.spans ?? spans).at(-1)!.end - 0.001) : n), at = this.base ? this.carry(a) ?? fail(`The moment at ${n}s was removed by this revision. Anchor to a phrase or clip that stays.`) : a;
      return { at, t: spans.find((s) => s.clip.id === (at as { clip: string }).clip)!.start + (at as { offset: number }).offset };
    }
    const m = /^(.+?)\s*([+-]\s*\d+(?:\.\d+)?)?$/.exec(String(v).trim())!, offset = m[2] ? Number(m[2].replace(/\s/g, "")) : 0, { ref, clip, media } = this.point(m[1]!, this.items.map((x) => x.clip));
    if (/^c\d+(_\d+)?$/.test(ref)) {
      const at = this.need(ref), a = spans[at[0]!]!, b = spans[at.at(-1)!]!;
      return end ? { at: { clip: b.clip.id, offset }, t: b.end + offset, spoken: words.findLast((w) => w.clipId === b.clip.id) } : { at: { clip: a.clip.id, offset }, t: a.start + offset };
    }
    const w = findWords(this.ctx, ref, media ?? this.speakerOf(ref)), ids = new Set(w.words.slice(w.first, w.last + 1).map((x) => x.id)), wanted = (x: OutputWord) => x.mediaId === w.mediaId && ids.has(x.id);
    const said = words.flatMap((x, i) => (wanted(x) && (!clip || x.clipId === clip || group(x.clipId) === clip) ? [i] : []));
    if (!said.length) fail(`"${ref}" is not spoken in ${clip ?? "this edit"}, so nothing can be placed on it.`);
    let i = end ? said.find((k) => words[k]!.end > from + 0.01) ?? said[0]! : said[0]!;
    // Footage used twice is two places: an end belongs to the first unbroken run of its words.
    if (end) while (words[i + 1] && wanted(words[i + 1]!) && words[i + 1]!.sourceStart > words[i]!.sourceStart) i++;
    const hit = words[i]!, first = words[said[0]!]!.id, places = clip ? [] : [...new Set(said.filter((k) => words[k]!.id === first).map((k) => group(words[k]!.clipId)))];
    return { at: { mediaId: w.mediaId, word: hit.id, offset, clip: hit.clipId }, t: (end ? hit.end : hit.start) + offset, spoken: hit, places };
  }
  /** Finds words in the finished clips: in the clip they were tied to, in what became of it, or in new footage when that clip is gone. Never in another use that was there before. */
  private follow(words: OutputWord[]) {
    const uses = Map.groupBy(words, (w) => `${w.mediaId}:${w.id}`), items = new Map(this.items.map((x) => [x.clip.id, x])), kept = new Set(this.items.map((x) => x.base));
    return ({ mediaId, word, clip }: Spoken): OutputWord | undefined => {
      if (!clip) return undefined;
      const rank = (w: OutputWord) => { const x = items.get(w.clipId)!; return x.base === clip ? 0 : x.replaces?.includes(clip) ? 1 : x.base && group(x.base) === group(clip) ? 2 : !x.base && !kept.has(clip) ? 3 : 9; };
      const best = (uses.get(`${mediaId}:${word}`) ?? []).map((w) => ({ w, r: rank(w) })).sort((a, b) => a.r - b.r)[0];
      return best && best.r < 9 ? best.w : undefined;
    };
  }
  /** Overlays that last through a word end with it again, however the cut changed around them. */
  private stretch(o: Overlay, start: number, now: ReturnType<Editor["follow"]>, all: OutputWord[], moved: boolean) {
    const { t, words } = this.base!, was = t.overlays.find((x) => x.id === o.id), until = o.until!;
    const from = was && resolveAnchor(t, was.at, this.ctx.transcripts), old = words.findIndex((w) => w.id === until.word && w.mediaId === until.mediaId && w.clipId === until.clip);
    if (!was || from === undefined || old < 0) return;
    // What the caller asked for beyond the word itself, such as "p5+0.5" or the end of a clip.
    const tail = was.duration - (words[old]!.end - from);
    let end: OutputWord | undefined, i = old;
    for (; i >= 0 && !end && words[i]!.end > from; i--) { const w = words[i]!, hit = now({ mediaId: w.mediaId, word: w.id, clip: w.clipId }); if (hit && hit.end > start) end = hit; }
    // It lasted to the end of a clip that was replaced: it lasts to the end of the new one.
    if (!end && until.clip && words[old + 1]?.clipId !== until.clip) { const mine = new Set(this.items.filter((x) => x.replaces?.includes(until.clip!)).map((x) => x.clip.id)); end = all.findLast((w) => mine.has(w.clipId) && w.end > start); }
    if (!end) {
      if (moved) fail(`it now starts after ${until.word}, the word it should end on. Give until or seconds as well.`);
      delete o.until;
      return void this.say(`${o.id} should last until ${until.word}, which no longer follows it. It keeps its ${o.duration.toFixed(1)}s: check it.`);
    }
    o.until = { mediaId: end.mediaId, word: end.id, clip: end.clipId };
    // The picture of a whole clip stays until the clip ends, also when the silence after its last word has changed.
    const shown = this.base!.spans.find((s) => s.clip.id === until.clip), whole = shown && Math.abs(from + was.duration - shown.end) < 0.05 && all[all.indexOf(end) + 1]?.clipId !== end.clipId ? clipSpans(this.t).find((s) => s.clip.id === end.clipId) : undefined;
    const duration = round(Math.max(0.1, whole ? whole.end - start : end.end - start + tail));
    if (duration - o.duration > 1) this.say(`${o.id} now lasts ${duration.toFixed(1)}s instead of ${o.duration.toFixed(1)}s, to end on ${end.id} as before.`);
    if (Math.abs(duration - o.duration) > 0.002) o.duration = duration;
  }

  /** A picture that lasted to the end of a clip still does after "beat" gave the clip another length. */
  private keepEnd(o: Overlay, spans: Span[]) {
    const { t, spans: before } = this.base!, was = t.overlays.find((x) => x.id === o.id);
    if (!was || o.until || "t" in o.at || was.duration !== o.duration || this.waiting.some((w) => w.overlay === o)) return;
    const from = resolveAnchor(t, was.at, this.ctx.transcripts), i = from === undefined ? -1 : before.findIndex((s) => Math.abs(from + was.duration - s.end) < 0.05), e = before[i]?.clip;
    if (!e) return;
    const g = group(e.id), last = this.items.findLast((x) => x.base && group(x.base) === g), whole = !before.slice(i + 1).some((s) => group(s.clip.id) === g);
    const mine = whole ? last : this.items.findLast((x) => x.base === e.id), start = resolveAnchor(this.t, o.at, this.ctx.transcripts);
    // A piece from the middle that took in the rest of its clip is no measure any more.
    if (!mine || start === undefined || !this.beaten.has(mine) || !whole && mine === last) return;
    const duration = round(spans.find((s) => s.clip === mine.clip)!.end - start);
    if (duration >= 0.1) o.duration = duration;
  }

  /** Checks and assembles the timeline. */
  /** Between the presenter in full and the same one in the corner the picture moves, unless a cut was asked for. Pairs an edit had already stay as they are. */
  private presenter() {
    const had = new Set(this.base?.t.main.slice(1).map((c, i) => `${this.base!.t.main[i]!.id} ${c.id} ${this.base!.t.main[i]!.layout.type} ${c.layout.type}`)), full = (c: Clip) => c.layout.type === "fill" && !c.secondary;
    this.items.slice(1).forEach((x, i) => {
      const a = this.items[i]!.clip, b = x.clip;
      if (b.transitionIn || this.cuts.has(b.id) || this.cuts.has(group(b.id)) || had.has(`${a.id} ${b.id} ${a.layout.type} ${b.layout.type}`) || voiceOf(a).mediaId !== voiceOf(b).mediaId) return;
      if (full(a) && inCorner(b.layout) || inCorner(a.layout) && full(b)) this.moved.add(b.id), b.transitionIn = { type: "move", duration: round(Math.min(LASTS.move!, (a.out - a.in) / a.speed / 2, (b.out - b.in) / b.speed / 2)) };
    });
  }
  finish(): Timeline {
    if (!this.items.length) fail("The edit has no clips left.");
    this.presenter();
    this.t.main = this.items.map((x) => x.clip);
    const { ctx, t } = this, spans = clipSpans(t), words = outputWords(t, ctx.transcripts), total = spans.at(-1)!.end;
    const lists = [["overlay", t.overlays], ["music", t.audio.music], ["sound", t.audio.sfx]] as [string, { id: string; at: Anchor }[]][];
    const now = this.follow(words);
    if (this.base) for (const [kind, list] of lists) for (const x of [...list]) {
      if (this.waiting.some((w) => (w.overlay ?? w.item) === x && w.at !== undefined) || "t" in x.at) continue;
      if ("word" in x.at) {
        // Not in the base either: it stays as it is, and the review says that it cannot be seen.
        if (!x.at.clip) continue;
        const use = now(x.at);
        if (use) { x.at.clip = use.clipId; continue; }
        const { clip } = x.at, was = resolveAnchor(this.base.t, x.at, ctx.transcripts), at = was === undefined ? undefined : this.carry({ clip, offset: was - this.base.spans.find((s) => s.clip.id === clip)!.start });
        if (at) { x.at = at; this.notes.push(`${x.id} was tied to a word that is gone. It now sits at the same place in its clip: check it.`); continue; }
      } else { const at = this.carry(x.at); if (at) { x.at = at; continue; } }
      list.splice(list.indexOf(x), 1);
      this.notes.push(`Removed ${kind} ${x.id}: the footage it was placed on is no longer in the edit.`);
    }
    for (const w of this.waiting) {
      const x = w.overlay ?? w.item!;
      if (!lists.some(([, l]) => l.includes(x))) continue;
      const music = !w.overlay && "mediaId" in x;
      try {
        if (w.at !== undefined && music && asSeconds(w.at) === 0) x.at = { t: 0 };
        else if (w.at !== undefined) {
          const p = this.place(w.at, spans, words);
          x.at = p.at;
          if (p.places && p.places.length > 1) this.say(`${w.at} plays in ${p.places.join(" and ")}. ${x.id} is on the first; for another, write "${p.places[1]}:${String(w.at).replace(/^c\w+:/, "")}".`);
        }
        const o = w.overlay;
        if (o && w.until !== undefined) {
          const start = resolveAnchor(t, x.at, ctx.transcripts) ?? fail("its place is not in the edit any more. Give at as well."), end = this.place(w.until, spans, words, start);
          if (end.t - start < 0.1) fail(`until (${w.until}) comes before at.`);
          o.duration = round(end.t - start);
          if (end.spoken) o.until = { mediaId: end.spoken.mediaId, word: end.spoken.id, clip: end.spoken.clipId }; else delete o.until;
        } else if (o?.until && this.base) this.stretch(o, resolveAnchor(t, o.at, ctx.transcripts)!, now, words, true);
      } catch (e) { throw new Error(`${x.id} (${w.overlay ? w.overlay.type === "scene" ? w.overlay.scene : w.overlay.mediaId : music ? "music" : "sfx"}): ${(e as Error).message}`); }
    }
    for (const s of spans) if (this.moved.has(s.clip.id) && t.overlays.some((o) => { const at = this.cards.has(o.id) ? resolveAnchor(t, o.at, ctx.transcripts) : undefined; return at !== undefined && at < s.start + 0.5 && at + o.duration > s.start; })) delete s.clip.transitionIn;
    if (this.base) for (const o of t.overlays) if (o.until && !this.waiting.some((w) => w.overlay === o)) { const start = resolveAnchor(t, o.at, ctx.transcripts); if (start !== undefined) this.stretch(o, start, now, words, false); }
    if (this.base && this.beaten.size) for (const o of t.overlays) this.keepEnd(o, spans);
    for (const o of t.overlays) if (o.type === "media") {
      const m = getMedia(ctx.project, o.mediaId), start = resolveAnchor(t, o.at, ctx.transcripts) ?? 0;
      if (start + o.duration > total) o.duration = round(Math.max(0.1, total - start));
      if (m.kind === "video" && o.in + o.duration > m.duration + 0.05) this.notes.push(`${o.id} is longer than what is left of ${m.id}, so it repeats from the start.`);
    }
    const clash = (clips: Clip[]) => { const seen = new Set<string>(), all = new Set(clips.map((c) => c.id)); return clips.find((c) => (c.id !== group(c.id) && all.has(group(c.id))) || seen.size === seen.add(c.id).size)?.id; }, twice = clash(t.main);
    if (twice && !(this.base && clash(this.base.t.main))) fail(`Two clips would share the name ${group(twice)}. This is a fault in Cutroom: tell the user, and try the change in another way.`);
    // The script's own spelling, unless someone chose another for this edit. A revision leaves words alone that the edit had already.
    const had = new Set(this.base?.words.map((w) => `${w.mediaId}:${w.id}`));
    for (const w of words) { const key = `${w.mediaId}:${w.id}`, s = ctx.spelling?.get(key); if (s !== undefined && !had.has(key)) t.captions.corrections[key] ??= s; }
    const added = new Set(this.cover()), fresh = words.filter((w) => added.has(`${w.mediaId}:${w.id}`));
    if (fresh.length) this.say(`Masked as well, because the word is hidden in this edit: ${fresh.slice(0, 10).map((w) => `${w.id} "${w.text}"`).join(", ")}.`);
    for (const [id, texts] of this.unsure) {
      if (!footageUsed(t).has(id)) continue;
      const now = (t.audio.masks ?? []).filter((m) => m.mediaId === id), lost = [...Map.groupBy(texts, letters)].filter(([k, xs]) => now.filter((m) => letters(m.text ?? "") === k).length < xs.length).map(([, xs]) => `"${xs[0]}"`);
      if (lost.length) fail(`${id} was transcribed again since words in it were masked, and ${lost.slice(0, 5).join(", ")} cannot be found as often as before, so it could be heard. Read its transcript, then mask those words as they are written there or by id: {"op":"set","set":{"mask":{"words":[...]}}}. If they are not said any more, mask them with sound "none".`);
    }
    const made = parse(Timeline, t, "edit") as Timeline;
    if (this.base && JSON.stringify(made) === JSON.stringify(parse(Timeline, this.base.t, "edit"))) fail("Together the operations leave the edit exactly as it was.");
    return made;
  }
  get tightened() {
    const { fillers, pauses, seconds } = this.removed;
    return fillers || pauses ? `Tightened: ${[fillers && plural(fillers, "filler"), pauses && plural(pauses, "long pause")].filter(Boolean).join(" and ")} cut, ${seconds.toFixed(1)}s.` : "";
  }
}
/** Marks are written in the time of the clip's own file, and kept in the time of the picture that fills the frame. */
const toHits = (hits: NonNullable<ClipForm["hits"]>, c: Clip): Hit[] => hits.map((h): Hit => ({ at: round(h.at - voiceOf(c).in + c.in), ...(h.strong && { strong: true }), ...(h.ramp && { ramp: true }) })).filter((h) => h.at >= 0).sort((a, b) => a.at - b.at);
function checkHits(hits: NonNullable<ClipForm["hits"]>, media: Media, ranges: [number, number][]) {
  if (media.kind !== "video" && hits.length) fail(`"${media.id}" has no moving picture, so there is no hit to mark in it.`);
  const out = hits.find((h) => !ranges.some(([a, b]) => h.at >= a - 1e-3 && h.at < b));
  if (out) fail(`The hit at ${out.at}s is not in this clip, which shows ${ranges.map(([a, b]) => `${a.toFixed(2)}-${b.toFixed(2)}s`).join(", ")} of ${media.id}. hits are source seconds of that file.`);
}
/** The landed hit that a snap zoom goes on: the first strong one, or else the first. */
const mainHit = (hits: Hit[], landed: unknown[]) => { const on = hits.flatMap((h, i) => (landed[i] ? [{ h, i }] : [])); return (on.find((x) => x.h.strong) ?? on[0])?.i; };
/** The speed a clip was given, also while "beat" plays its pieces at others. */
const ownSpeed = (c: Clip) => c.pace ?? c.hits?.find((h) => h.speed)?.speed ?? c.speed;
/** Whether two pieces may be planned as one, because nobody changed one of them by itself. */
function alikeIn(a: Clip, b: Clip): boolean {
  const look = ({ id: _i, in: _a, out: _b, speed: _s, pace: _p, hits: _h, zoom: _z, transitionIn: _t, secondary, ...c }: Clip) => JSON.stringify([ownSpeed({ ...c, speed: _s, pace: _p, hits: _h } as Clip), secondary && { ...secondary, in: 0 }, Object.entries(c).sort(([x], [y]) => x < y ? -1 : 1)]);
  return !b.transitionIn && !a.zoom === !b.zoom && (!a.zoom || Math.abs(a.zoom.to - b.zoom!.from) < 0.02) && look(a) === look(b);
}
const pick = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(value);
  return r.success ? r.data : fail(`${what}: ${r.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")}`);
}
