/** Turns the caller's simple forms into a timeline, and applies revisions to one. Nothing here writes to disk. */
import { z } from "zod";
import type { Anchor, Clip, Media, Overlay, Project, Rect, Transcript, Word } from "../core/schema.ts";
import { Timeline } from "../core/schema.ts";
import { getMedia, getProject, getTranscript } from "../core/store.ts";
import { clipSpans, outputDuration, outputToSource, outputWords, resolveAnchor } from "../core/time.ts";
import type { OutputWord, Span } from "../core/time.ts";
import { SFX } from "../render/sfx.ts";
import { listLibrary, loadFormat, loadScene, loadStyle, resolveProps } from "../scenes/library.ts";
import type { FormatInfo } from "../scenes/library.ts";
import { ClipForm, MusicForm, OverlayForm, SetEdit, SfxForm } from "./forms.ts";
import type { CaptionsForm, Operation } from "./forms.ts";
import { plural } from "./text.ts";

type When = number | string;
export type Context = { project: Project; transcripts: Map<string, Transcript> };
export async function loadContext(projectId: string): Promise<Context> {
  const project = await getProject(projectId), transcripts = new Map<string, Transcript>();
  await Promise.all(project.media.filter((m) => m.hasAudio).map(async (m) => { const t = await getTranscript(projectId, m.id).catch(() => undefined); if (t?.words.length) transcripts.set(m.id, t); }));
  return { project, transcripts };
}

const PUNCH = 1.12, SHORTEST = 0.12;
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

/** Sound kept before and after a cut: a little, and never into the neighbouring word. */
const lead = (ws: Word[], i: number, pad = 0.07) => Math.max(0, ws[i]!.start - Math.min(pad, Math.max(0, ws[i]!.start - (ws[i - 1]?.end ?? 0)) / 2));
const trail = (ws: Word[], i: number, end: number, pad = 0.1) => Math.min(end, ws[i]!.end + (ws[i + 1] ? Math.min(pad, Math.max(0, ws[i + 1]!.start - ws[i]!.end) / 2) : pad));

/** Moves a cut that falls inside a word to the nearer side of it. */
function offWord(ctx: Context, media: Media, t: number, side: "in" | "out"): number {
  const ws = ctx.transcripts.get(media.id)?.words ?? [], i = ws.findIndex((w) => t > w.start + 0.03 && t < w.end - 0.03);
  if (i < 0) return t;
  const early = t < (ws[i]!.start + ws[i]!.end) / 2;
  if (side === "in") return early ? lead(ws, i) : ws[i + 1] ? lead(ws, i + 1) : ws[i]!.end;
  return early ? (ws[i - 1] ? trail(ws, i - 1, media.duration) : ws[i]!.start) : trail(ws, i, media.duration);
}

/** A clip while it is being edited. `base` is the id it, or the clip it was cut from, had before the revision. */
type Item = { clip: Clip; base?: string; /** Base clips this one took the place of. */ replaces?: string[] };
/** Pieces of c3 are c3_1, c3_2. An underscore, because "c3-1" means one second before c3. */
const group = (id: string) => id.replace(/_\d+$/, "");
const twoPictures = (c: Clip) => c.layout.type === "split" || c.layout.type === "pip";
/** In a pip over another file the inset speaks, so the clip's own media is the timeline's secondary. */
const inverted = (c: Clip) => c.layout.type === "pip" && !!c.secondary?.mediaId && c.secondary.mediaId !== c.mediaId;
const rect = (b?: number[]): Rect | undefined => b && { x: b[0]!, y: b[1]!, w: Math.min(b[2]!, 1 - b[0]!), h: Math.min(b[3]!, 1 - b[1]!) };
const box = (r?: Rect) => r && [r.x, r.y, r.w, r.h];

const soundOnly = (id: string) => `"${id}" is sound only, and clips need a picture. It can play as music or sfx. Cutting and captioning a voice-over from a sound file is not supported yet: tell the user, and ask for a recording with a picture.`;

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

  constructor(ctx: Context, t: Timeline, info: FormatInfo | undefined, o: { max_pause?: number; punch_cuts?: boolean }, base?: Timeline) {
    this.ctx = ctx; this.t = structuredClone(t); this.info = info;
    this.pause = o.max_pause ?? defaultPause(info); this.punch = o.punch_cuts ?? isShort(info);
    if (base) {
      this.base = { t: base, words: outputWords(base, ctx.transcripts), spans: clipSpans(base) };
      this.items = base.main.map((clip) => ({ clip: structuredClone(clip), base: clip.id }));
    }
  }

  // ---------- clips ----------

  /** Source ranges for a clip form. */
  private ranges(f: ClipForm, previous?: string): { media: Media; ranges: [number, number][]; spoken: boolean } {
    const range = typeof f.from === "string" && f.to === undefined ? /^((?:[\w]+:)?[pw]\d+)\s*-\s*((?:[\w]+:)?[pw]\d+)$/.exec(f.from.trim()) : null;
    if (range) f = { ...f, from: range[1]!, to: range[2]! };
    const from = f.from === undefined ? undefined : asSeconds(f.from), to = f.to === undefined ? undefined : asSeconds(f.to);
    const hint = f.media ?? previous ?? (this.ctx.project.media.filter((m) => m.kind === "video").length === 1 ? this.ctx.project.media.find((m) => m.kind === "video")!.id : undefined);
    if (f.from !== undefined && from === undefined) {
      const a = findWords(this.ctx, String(f.from), hint), media = getMedia(this.ctx.project, a.mediaId);
      if (media.kind === "audio") fail(soundOnly(media.id));
      let last = a.last, end: number | undefined;
      if (to !== undefined) { end = to; while (last + 1 < a.words.length && (a.words[last + 1]!.start + a.words[last + 1]!.end) / 2 < to) last++; }
      else if (f.to !== undefined) {
        const b = findWords(this.ctx, String(f.to), a.mediaId);
        if (b.mediaId !== a.mediaId) fail(`A clip comes from one file, but "${f.from}" is in ${a.mediaId} and "${f.to}" in ${b.mediaId}. Use two clips.`);
        last = b.last;
      }
      if (last < a.first || (end !== undefined && end <= a.words[a.first]!.start)) fail(`"${f.to}" comes before "${f.from}". Clips play forward; use two clips to change the order.`);
      return { media, spoken: true, ranges: this.runs(a.words, a.first, last, media.duration, f.tighten ?? true) };
    }
    const id = hint ?? fail(`Say which media the clip is from. Media: ${this.ctx.project.media.map((m) => `${m.id} (${m.name})`).join(", ")}.`), media = getMedia(this.ctx.project, id);
    if (media.kind === "audio") fail(soundOnly(id));
    let start = from ?? 0, end = to ?? (f.to === undefined ? (media.kind === "image" ? start + 3 : media.duration) : undefined);
    if (end === undefined) { const b = findWords(this.ctx, String(f.to), id); end = trail(b.words, b.last, media.duration); }
    if (media.kind !== "image") {
      if (start >= media.duration) fail(`"${id}" is ${media.duration.toFixed(1)}s long, so a clip cannot start at ${start}s.`);
      start = offWord(this.ctx, media, start, "in"); end = offWord(this.ctx, media, Math.min(end, media.duration), "out");
    }
    if (end - start < 0.04) fail(`The clip from ${f.from ?? 0} to ${f.to} in ${id} is empty. "to" must be after "from".`);
    const ws = this.ctx.transcripts.get(id)?.words;
    if (f.tighten && ws) {
      const inside = ws.map((w, i) => ({ i, mid: (w.start + w.end) / 2 })).filter((w) => w.mid > start && w.mid < end);
      if (inside.length) return { media, spoken: true, ranges: this.runs(ws, inside[0]!.i, inside.at(-1)!.i, media.duration, true) };
    }
    return { media, spoken: false, ranges: [[start, end]] };
  }
  /** Splits a stretch of words at fillers and long pauses. */
  private runs(ws: Word[], first: number, last: number, end: number, tighten: boolean): [number, number][] {
    if (!tighten) return [[lead(ws, first), trail(ws, last, end)]];
    const out: [number, number][] = [], keepIn = Math.min(0.15, Math.max(0.06, this.pause * 0.2)), keepOut = Math.min(0.2, Math.max(0.08, this.pause * 0.3));
    let from = -1;
    const kept = [...Array(last - first + 1).keys()].map((i) => i + first).filter((i) => !ws[i]!.filler);
    if (!kept.length) return [[lead(ws, first), trail(ws, last, end)]];
    this.removed.fillers += last - first + 1 - kept.length;
    kept.forEach((i, k) => {
      if (from < 0) from = i;
      const next = kept[k + 1], long = next !== undefined && ws[next]!.start - ws[i]!.end > this.pause;
      if (next === i + 1 && !long) return;
      out.push([lead(ws, from, keepIn), trail(ws, i, end, keepOut)]);
      if (next === i + 1) this.removed.pauses++;
      if (next !== undefined) this.removed.seconds += lead(ws, next, keepIn) - out.at(-1)![1];
      from = -1;
    });
    return out;
  }

  /** Builds the pieces of one clip form, continuing from the clips before it. */
  private pieces(f: ClipForm, before: Item[], hint?: string): Clip[] {
    const previous = before.at(-1)?.clip;
    const { media, ranges, spoken } = this.ranges(f, hint ?? (previous && this.voice(previous).mediaId));
    const out: Clip[] = [], total = ranges.reduce((n, [a, b]) => n + b - a, 0);
    let done = 0;
    for (const [a, b] of ranges) {
      const clip = this.look(f, media, a, b, [...before.map((x) => x.clip), ...out], !out.length);
      const zoom = this.zoom(f.zoom, done / total, (done + b - a) / total);
      if (zoom) clip.zoom = zoom;
      else if (f.zoom === undefined && this.punch && spoken && clip.layout.type === "fill" && clip.layout.focus === "auto" && !["gameplay", "screen", "broll"].includes(media.role)) {
        // Alternating the framing makes a jump cut look intended.
        const prev = out.at(-1) ?? previous, near = prev?.zoom?.from === PUNCH && prev.zoom.to === PUNCH, same = prev?.mediaId === media.id && prev.layout.type === "fill" && Math.abs(prev.out - clip.in) > 0.05;
        if (same && (prev.out - prev.in >= 0.9 ? !near : near)) clip.zoom = { from: PUNCH, to: PUNCH, ease: "smooth" };
      }
      if (!done && f.transition && f.transition !== "none") clip.transitionIn = { type: f.transition, duration: f.transition === "flash" ? 0.2 : 0.35 };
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
  private look(f: ClipForm, media: Media, a: number, b: number, before: Clip[], first: boolean): Clip {
    const { width, height } = this.t.format, length = b - a, speed = f.speed ?? 1;
    if (f.game_volume !== undefined) {
      const { audioTracks: tracks, voiceTrack: voice } = media;
      if (!tracks || tracks.length < 2) fail(`"${media.id}" has one audio track, so its voice and game sound cannot be changed apart. Use volume, or cut around it.`);
      if (voice === undefined) fail(`Which track of "${media.id}" holds the voice is not known yet. Analyze it with import_media first.`);
    }
    const type = f.layout ?? (f.second ? "split" : media.role === "screen" && media.width! / media.height! > 1.2 * width / height ? "fit" : "fill");
    const clip = { id: "new", mediaId: media.id, in: round(a), out: round(b), speed, volume: f.volume ?? 1,
      ...(f.game_volume !== undefined && { trackVolumes: Object.fromEntries(media.audioTracks!.filter((t) => t.index !== media.voiceTrack).map((t) => [String(t.index), f.game_volume!])) }) } as Clip;
    const wrong = ([["crop", "split", "pip"], ["box", "pip"], ["ratio", "split"], ["focus", "fill"]] as const).find(([k, ...types]) => f[k] !== undefined && !(types as readonly string[]).includes(type));
    if (wrong) fail(`${wrong[0]} only works with layout ${wrong.slice(1).join(" or ")}, not "${type}".`);
    if (type === "fill") clip.layout = { type, focus: f.focus ? { x: f.focus[0]!, y: f.focus[1]! } : "auto" };
    if (type === "fit") clip.layout = { type, background: "blur" };
    if (type === "fill" || type === "fit") {
      if (f.second) fail(`layout "${type}" shows one picture. Use "split" or "pip" with second.`);
      return clip;
    }
    const s = f.second ?? {}, other = getMedia(this.ctx.project, s.media ?? media.id), own = other.id === media.id;
    if (other.kind === "audio") fail(`"${other.id}" has no picture, so it cannot be the second picture.`);
    if (own && !f.crop && !s.crop) fail(`${type} needs a second picture: give second.media, or, when both pictures are inside "${media.id}", crop and second.crop.`);
    const crops = { crop: rect(f.crop), other: rect(s.crop) };
    // Quiet by default. When the other file holds the same speech, silent: two copies would echo.
    const volume = s.volume ?? (own || !other.hasAudio || (this.ctx.transcripts.get(other.id)?.words.length ?? 0) > 20 ? 0 : 0.2);
    let at = a;
    if (!own && other.kind === "video") {
      const last = before.findLast((c) => inverted(c) ? c.mediaId === other.id : twoPictures(c) && c.secondary?.mediaId === other.id);
      at = s.from !== undefined && first ? s.from : last ? (inverted(last) ? last.out : last.secondary!.in! + last.out - last.in) : 0;
      if (at + length > other.duration) { if (length > other.duration) this.notes.push(`${other.id} is shorter than the speech over it, so its last frame is held.`); at = 0; }
    } else if (!own) at = 0;
    if (type === "split") {
      clip.layout = { type, ratio: f.ratio ?? 0.5, ...(crops.crop && { primaryCrop: crops.crop }), ...(crops.other && { secondaryCrop: crops.other }) };
      clip.secondary = { ...(!own && { mediaId: other.id, in: round(at) }), volume };
      return clip;
    }
    const tall = height > width, w = tall ? 0.42 : 0.26;
    const place = rect(f.box) ?? { x: tall ? 0.06 : 0.71, y: tall ? 0.13 : 0.62, w, h: Math.min(0.32, w * width / height * (tall ? 1 : 0.75)) };
    clip.layout = { type: "pip", rect: place, radius: 0.08, ...(crops.other && { primaryCrop: crops.other }), ...(crops.crop && { secondaryCrop: crops.crop }) };
    if (own) { clip.secondary = { volume: 0 }; return clip; }
    if (clip.trackVolumes) fail(`game_volume does not work for an inset over another file. Lower the game with second.volume.`);
    clip.secondary = { mediaId: media.id, in: clip.in, volume: clip.volume };
    return { ...clip, mediaId: other.id, in: round(at), out: round(at + length), volume };
  }
  /** The part of a clip that the caller calls "this clip": the speaker, also when it is an inset. */
  voice(c: Clip) {
    const flipped = inverted(c), start = flipped ? c.secondary!.in ?? c.in : c.in;
    return { mediaId: flipped ? c.secondary!.mediaId! : c.mediaId, in: start, out: start + c.out - c.in };
  }
  /** The form that would give this clip its look, so a change can alter one part and keep the rest. */
  private lookOf(c: Clip): ClipForm {
    const l = c.layout, flip = inverted(c), form: ClipForm = { speed: c.speed, volume: flip ? c.secondary!.volume : c.volume, layout: l.type };
    if (c.trackVolumes) form.game_volume = Object.values(c.trackVolumes)[0];
    if (l.type === "fill" && l.focus !== "auto") form.focus = [l.focus.x, l.focus.y];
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
      const form = look ? this.inherit(look, f) : f;
      let made: Clip[];
      try { made = this.pieces(form, this.items.slice(0, index), n ? undefined : keep?.media); }
      catch (e) { throw new Error(`Clip ${n + 1} of ${forms.length}: ${(e as Error).message}`); }
      const id = keep && n === 0 ? keep.id : `c${this.nextGroup()}`;
      this.items.splice(index, 0, ...made.map((clip, i): Item => ({ clip: { ...clip, id: made.length > 1 ? `${id}_${i + 1}` : id }, ...(keep && n === 0 && { replaces: keep.replaces }) })));
      index += made.length;
    });
  }
  /** A replacement keeps the speed and layout of what it replaces unless it says otherwise. */
  private inherit(look: ClipForm, f: ClipForm): ClipForm {
    if (f.layout || f.second || f.crop || f.focus) return { speed: look.speed, volume: look.volume, ...f };
    return { ...look, ...f };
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
    return { ...c, in: round(from), out: round(to), ...(c.secondary?.in !== undefined && { secondary: { ...c.secondary, in: Math.max(0, round(c.secondary.in + from - c.in)) } }) };
  }
  /** Takes a range of source time out of an item. */
  private carve(index: number, from: number, to: number): number {
    const item = this.items[index]!, { clip } = item, parts: Clip[] = [];
    if (to <= clip.in || from >= clip.out) return index + 1;
    if (from - clip.in >= SHORTEST) parts.push(this.bound(clip, clip.in, from));
    if (clip.out - to >= SHORTEST) { const { transitionIn: _, ...rest } = this.bound(clip, to, clip.out) as Clip; parts.push(parts.length ? rest as Clip : { ...rest, ...(clip.transitionIn && { transitionIn: clip.transitionIn }) } as Clip); }
    if (parts.length === 2) {
      const g = group(clip.id), used = this.items.map((x) => Number(new RegExp(`^${g}_(\\d+)$`).exec(x.clip.id)?.[1] ?? 0));
      const n = Math.max(0, ...used);
      if (clip.id === g) { parts[0]!.id = `${g}_1`; parts[1]!.id = `${g}_2`; } else parts[1]!.id = `${g}_${n + 1}`;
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
    const x = findWords(this.ctx, String(op.from), this.onlyVoice()), y = op.to === undefined ? x : findWords(this.ctx, String(op.to), x.mediaId);
    const ids = new Set(x.words.slice(x.first, y.last + 1).map((w) => w.id));
    const gone = base.words.filter((w) => w.mediaId === x.mediaId && ids.has(w.id));
    if (!gone.length) fail(`None of the words from ${op.from} to ${op.to ?? op.from} are in this edit.`);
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
  private onlyVoice() { const v = new Set(this.items.map((x) => this.voice(x.clip).mediaId)); return v.size === 1 ? [...v][0] : undefined; }

  async apply(op: Operation) {
    const ids = op.ids ?? [], { overlays, audio } = this.t;
    const needIds = () => { if (!ids.length) fail(`"${op.op}" needs ids.`); };
    const allowed: Record<Operation["op"], string[]> = { insert: ["after", "clips"], replace: ["ids", "clips"], remove: ["ids"], move: ["ids", "after"], trim: ["ids", "start", "end"], cut: ["from", "to"], change: ["ids", "set"], add: ["overlays", "music", "sfx"], set: ["set"] };
    const extra = Object.keys(op).filter((k) => k !== "op" && op[k as keyof Operation] !== undefined && !allowed[op.op].includes(k));
    if (extra.length) fail(`"${op.op}" does not take ${extra.join(", ")}. It takes ${allowed[op.op].join(", ")}.`);
    const extras = [overlays, audio.music, audio.sfx] as { id: string }[][];
    switch (op.op) {
      case "insert": {
        if (!op.clips?.length) fail(`"insert" needs clips.`);
        return this.insertClips(this.after(op.after, "insert"), op.clips!);
      }
      case "replace": {
        needIds();
        if (!op.clips?.length) fail(`"replace" needs clips. To only take clips out, use "remove".`);
        const at = ids.flatMap((id) => this.need(id)), first = Math.min(...at), old = this.items[first]!;
        const { second, ...look } = this.lookOf(old.clip), replaces = at.flatMap((i) => this.items[i]!.replaces ?? this.items[i]!.base ?? []);
        this.items = this.items.filter((_, i) => !at.includes(i));
        this.insertClips(first, op.clips!, { id: group(old.clip.id), replaces, media: this.voice(old.clip).mediaId, look: { ...look, ...(second && { second }) } });
        return;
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
      case "set": return this.settings(parse(SetEdit, op.set ?? {}, "set"));
    }
  }
  private needAny(id: string) {
    const at = this.find(id), other = [...this.t.overlays, ...this.t.audio.music, ...this.t.audio.sfx].map((x) => x.id);
    return at.length ? at : fail(`There is no "${id}" in this edit. Clips: ${[...new Set(this.items.map((x) => group(x.clip.id)))].join(", ")}. Overlays, music and sfx: ${other.join(", ") || "none"}.`);
  }
  private trim(id: string, by: number, side: "start" | "end") {
    const at = this.need(id);
    let left = by;
    for (const i of side === "start" ? at : at.toReversed()) {
      const item = this.items[i]!, { clip } = item, step = left * clip.speed, media = getMedia(this.ctx.project, clip.mediaId), v = this.voice(clip), speaker = getMedia(this.ctx.project, v.mediaId);
      if (step >= clip.out - clip.in - SHORTEST && at.length > 1) { left -= (clip.out - clip.in) / clip.speed; item.clip = { ...clip, id: "" }; if (left > 0.01) continue; break; }
      if (step >= clip.out - clip.in - SHORTEST) fail(`"${id}" is only ${((clip.out - clip.in) / clip.speed).toFixed(1)}s long. Use "remove" to take it out.`);
      const limit = media.kind === "image" ? Infinity : media.duration;
      const from = side === "start" ? Math.max(0, clip.in - v.in + offWord(this.ctx, speaker, Math.max(0, v.in + step), "in")) : clip.in;
      const to = side === "end" ? Math.min(limit, clip.out - v.out + offWord(this.ctx, speaker, v.out - step, "out")) : clip.out;
      item.clip = this.bound(clip, from, to);
      if (item.clip.out - item.clip.in < 0.04) fail(`Trimming "${id}" by ${by}s leaves nothing of it. Use "remove".`);
      break;
    }
    this.items = this.items.filter((x) => x.clip.id);
    if (!this.items.length) fail("That would remove every clip.");
  }
  private async change(id: string, set: Record<string, unknown>) {
    const { overlays, audio } = this.t, o = overlays.find((x) => x.id === id), m = audio.music.find((x) => x.id === id), s = audio.sfx.find((x) => x.id === id);
    if (o) {
      const f = parse(OverlayForm.partial(), set, `overlay "${id}"`);
      if ((f.scene && o.type !== "scene") || (f.media && o.type !== "media")) fail(`"${id}" is a ${o.type} overlay. Remove it and add another to change its kind.`);
      if (o.type === "scene") { if (f.scene) o.scene = f.scene; o.props = { ...o.props, ...f.props }; }
      else Object.assign(o, pick({ mediaId: f.media, in: f.from, rect: rect(f.box), fit: f.fit, motion: f.motion, enter: f.enter, exit: f.exit, volume: f.volume }));
      Object.assign(o, pick({ duration: f.seconds, layer: f.layer }));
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
      const f = parse(ClipForm, set, `clip "${id}"`), at = this.needAny(id);
      if (f.media !== undefined || f.from !== undefined || f.to !== undefined || f.tighten !== undefined) fail(`"change" keeps what a clip shows. To use other footage, use "replace"; to shorten it, "trim" or "cut".`);
      const total = at.reduce((n, i) => n + this.items[i]!.clip.out - this.items[i]!.clip.in, 0);
      let done = 0;
      for (const i of at) {
        const { clip } = this.items[i]!, v = this.voice(clip), old = this.lookOf(clip), length = v.out - v.in;
        if (f.second?.media && f.second.media !== old.second?.media) delete old.second;
        const single = f.layout === "fill" || f.layout === "fit", form: ClipForm = { ...old, ...f, ...(f.layout && f.layout !== "fill" && { focus: undefined }), ...(single ? { second: undefined, crop: undefined, box: undefined, ratio: undefined } : (old.second || f.second) && { second: { ...old.second, ...f.second } }) };
        const next = this.look(form, getMedia(this.ctx.project, v.mediaId), v.in, v.out, this.items.slice(0, i).map((x) => x.clip), f.second?.from === undefined || i === at[0]);
        const zoom = f.zoom === undefined ? clip.zoom : this.zoom(f.zoom, done / total, (done + length) / total);
        const transition = f.transition === undefined ? clip.transitionIn : f.transition !== "none" && i === at[0] ? { type: f.transition, duration: f.transition === "flash" ? 0.2 : 0.35 } : undefined;
        this.items[i]!.clip = { ...next, id: clip.id, ...(zoom && { zoom }), ...(transition && { transitionIn: transition }) };
        done += length;
      }
    }
  }
  async settings(f: z.infer<typeof SetEdit>) {
    if (f.style) { await loadStyle(f.style); this.t.style = f.style; }
    if (f.format) { this.info = await loadFormat(f.format); this.t.format = { id: f.format, width: this.info.width, height: this.info.height, fps: this.info.fps }; }
    if (f.captions) await this.captions(f.captions);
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
    const qualify = (ref: string) => { const w = findWords(this.ctx, ref, this.onlyVoice()); return w.words.slice(w.first, w.last + 1).map((x) => `${w.mediaId}:${x.id}`); };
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
    const none: Anchor = { t: 0 }, { project } = this.ctx;
    for (const [n, f] of overlays.entries()) {
      const where = `Overlay ${n + 1} of ${overlays.length}`;
      if (!!f.scene === !!f.media) fail(`${where}: give either scene or media.`);
      if (f.until !== undefined && f.seconds !== undefined) fail(`${where}: give until or seconds, not both.`);
      let o: Overlay;
      if (f.scene) {
        const wrong = (["from", "box", "fit", "motion", "enter", "exit", "volume"] as const).filter((k) => f[k] !== undefined);
        if (wrong.length) fail(`${where}: ${wrong.join(", ")} only work with media. A scene is placed through its props.`);
        const scene = await loadScene(f.scene);
        resolveProps(scene, f.props ?? {});
        o = { id: this.nextId("o"), type: "scene", scene: f.scene, props: f.props ?? {}, at: none, duration: f.seconds ?? scene.duration, layer: f.layer ?? 1 };
      } else {
        const m = getMedia(project, f.media!), from = f.from ?? 0;
        if (m.kind === "audio") fail(`${where}: "${m.id}" is sound only. Use music or sfx.`);
        if (f.props) fail(`${where}: props only work with a scene.`);
        if (m.kind === "video" && from >= m.duration) fail(`${where}: "${m.id}" is ${m.duration.toFixed(1)}s long, so it cannot start at ${from}s.`);
        o = { id: this.nextId("o"), type: "media", mediaId: m.id, at: none, in: from, duration: f.seconds ?? (m.kind === "video" ? Math.min(3, m.duration - from) : 2.5), layer: f.layer ?? 0,
          ...(f.box && { rect: rect(f.box) }), fit: f.fit ?? "cover", volume: f.volume ?? 0, motion: f.motion ?? (m.kind === "image" && !f.box ? "push-in" : "none"), enter: f.enter ?? (f.box ? "pop" : "cut"), exit: f.exit ?? "cut" };
      }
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
    if (!one) {
      // This piece was cut, but the rest of its clip is still there: move to the next piece, or to the end of the one before.
      const rest = this.items.filter((x) => x.base && group(x.base) === group(at.clip)), next = rest.find((x) => x.clip.in >= old.clip.in), before = rest.at(-1);
      return next ? { clip: next.clip.id, offset: 0 } : before && { clip: before.clip.id, offset: round(Math.max(0, lengths([before]) - 0.5)) };
    }
    if (now.length === 1 && (at.offset < 0 || one.clip.in === old.clip.in && one.clip.out === old.clip.out && one.clip.speed === old.clip.speed)) return { clip: one.clip.id, offset: at.offset };
    const source = old.clip.in + at.offset * old.clip.speed, hit = now.find((x) => source <= x.clip.out) ?? now.at(-1)!;
    return { clip: hit.clip.id, offset: round(Math.min(Math.max(0, source - hit.clip.in), hit.clip.out - hit.clip.in) / hit.clip.speed) };
  }
  private place(v: When, spans: Span[], words: OutputWord[], end: boolean): { at: Anchor; t: number } {
    const n = asSeconds(v);
    if (n !== undefined) {
      const a = this.moment(this.base?.spans ?? spans, end ? Math.min(n, (this.base?.spans ?? spans).at(-1)!.end - 0.001) : n), at = this.base ? this.carry(a) ?? fail(`The moment at ${n}s was removed by this revision. Anchor to a phrase or clip that stays.`) : a;
      return { at, t: spans.find((s) => s.clip.id === (at as { clip: string }).clip)!.start + (at as { offset: number }).offset };
    }
    const m = /^(.+?)\s*([+-]\s*\d+(?:\.\d+)?)?$/.exec(String(v).trim())!, offset = m[2] ? Number(m[2].replace(/\s/g, "")) : 0, ref = m[1]!;
    if (/^c\d+(_\d+)?$/.test(ref)) {
      const at = this.need(ref), a = spans[at[0]!]!, b = spans[at.at(-1)!]!;
      return end ? { at: { clip: b.clip.id, offset }, t: b.end + offset } : { at: { clip: a.clip.id, offset }, t: a.start + offset };
    }
    const w = findWords(this.ctx, ref, this.onlyVoice()), ids = new Set(w.words.slice(w.first, w.last + 1).map((x) => x.id));
    const said = words.filter((x) => x.mediaId === w.mediaId && ids.has(x.id));
    if (!said.length) fail(`"${ref}" is not spoken in this edit, so nothing can be placed on it.`);
    const hit = end ? said.findLast((x) => x.clipId === said[0]!.clipId || x.start >= said[0]!.start && x.start - said[0]!.start < 60)! : said[0]!;
    return { at: { mediaId: w.mediaId, word: hit.id, offset }, t: (end ? hit.end : hit.start) + offset };
  }

  /** Checks and assembles the timeline. */
  finish(): Timeline {
    if (!this.items.length) fail("The edit has no clips left.");
    this.t.main = this.items.map((x) => x.clip);
    const { ctx, t } = this, spans = clipSpans(t), words = outputWords(t, ctx.transcripts), total = spans.at(-1)!.end;
    const lists = [["overlay", t.overlays], ["music", t.audio.music], ["sound", t.audio.sfx]] as [string, { id: string; at: Anchor }[]][];
    if (this.base) for (const [kind, list] of lists) for (const x of [...list]) {
      if (this.waiting.some((w) => (w.overlay ?? w.item) === x && w.at !== undefined) || "t" in x.at) continue;
      if ("word" in x.at) {
        if (resolveAnchor(t, x.at, ctx.transcripts) !== undefined) continue;
        const was = resolveAnchor(this.base.t, x.at, ctx.transcripts), at = was === undefined || was >= outputDuration(this.base.t) ? undefined : this.carry(this.moment(this.base.spans, was));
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
        if (w.at !== undefined) x.at = music && asSeconds(w.at) === 0 ? { t: 0 } : this.place(w.at, spans, words, false).at;
        if (w.overlay && w.until !== undefined) {
          const start = resolveAnchor(t, x.at, ctx.transcripts)!, end = this.place(w.until, spans, words, true).t;
          if (end - start < 0.1) fail(`until (${w.until}) comes before at.`);
          w.overlay.duration = round(end - start);
        }
      } catch (e) { throw new Error(`${x.id} (${w.overlay ? w.overlay.type === "scene" ? w.overlay.scene : w.overlay.mediaId : music ? "music" : "sfx"}): ${(e as Error).message}`); }
    }
    for (const o of t.overlays) if (o.type === "media") {
      const m = getMedia(ctx.project, o.mediaId), start = resolveAnchor(t, o.at, ctx.transcripts) ?? 0;
      if (start + o.duration > total) o.duration = round(Math.max(0.1, total - start));
      if (m.kind === "video" && o.in + o.duration > m.duration + 0.05) this.notes.push(`${o.id} is longer than what is left of ${m.id}, so it repeats from the start.`);
    }
    return parse(Timeline, t, "edit") as Timeline;
  }
  get tightened() {
    const { fillers, pauses, seconds } = this.removed;
    return fillers || pauses ? `Tightened: ${[fillers && plural(fillers, "filler"), pauses && plural(pauses, "long pause")].filter(Boolean).join(" and ")} cut, ${seconds.toFixed(1)}s.` : "";
  }
}
const pick = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(value);
  return r.success ? r.data : fail(`${what}: ${r.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")}`);
}
