import type { FaceTrack } from "../analyze/types.ts";
import type { Clip, Overlay, Rect, Timeline } from "../core/schema.ts";
import { outputToSource } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import { SAFE_INPUT } from "../core/ffmpeg.ts";
import { PICTURE } from "./capture.ts";
import type { Captured } from "./capture.ts";
import { gradeFilter } from "../repair/index.ts";
import { num, safeFilter } from "./filter.ts";
import { fixKey } from "./fixes.ts";
import type { Fix } from "./fixes.ts";
import type { Source } from "./probe.ts";
import { cameraAt, cameraExpression, cameraPath } from "./reframe.ts";
import type { CameraKey } from "./reframe.ts";

type MediaOverlay = Extract<Overlay, { type: "media" }>;
/** Something drawn over the main picture. Frames are output frames, end exclusive. */
export type Layer = { layer: number; startFrame: number; endFrame: number; /** Under the person in the footage. */ behind?: boolean } & ({ kind: "media"; overlay: MediaOverlay } | { kind: "scene"; captured: Captured;
  /** Output frames of the whole scene, of which this may be a part. */ begins: number; ends: number; /** Nothing but the backdrop is under it. */ whole: boolean; /** It is over footage, and brings the backdrop with it. */ field: boolean });
/** Scenes up to this layer are the picture of a clip, so transitions take them along. */
export const PICTURE_LAYER = 0;
/** The style's moving background: one picture for each frame of a loop, named from inside `dir`. */
export type Backdrop = { dir: string; x: number; y: number; w: number; h: number; files: string[] };
export type Segment = { startFrame: number; endFrame: number; span: Span; from?: Span | "black" };
export type VideoContext = { timeline: Timeline; width: number; height: number; fps: string; rate: number; background: string; sources: Map<string, Source>; faces: Map<string, FaceTrack>; layers: Layer[]; backdrop?: Backdrop; /** By clip id, or clip id and ":2" for its second picture. */ fixes?: Map<string, Fix> };
/** lists: concat scripts to write beside the segment, referred to as LIST0, LIST1... in args. */
export type SegmentGraph = { inputs: string[]; filter: string; lists: { dir: string; text: string }[]; files: string[] };

const MAX_SEGMENT_SECONDS = 8, ENTER = 0.28;
const n4 = (v: number) => String(+num(v).toFixed(5));
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
/** Exact NTSC rates, so 29.97 means 30000/1001. */
export const rational = (fps: number) => { const whole = Math.round(fps * 1.001); return Math.abs(whole / 1.001 - fps) < 0.005 && !Number.isInteger(fps) ? `${whole * 1000}/1001` : `${Math.round(fps * 1000)}/1000`; };

/** Pieces that are encoded separately: a cut, a transition or eight seconds, whichever comes first. */
export function planSegments(spans: Span[], fps: number): Segment[] {
  const max = Math.round(MAX_SEGMENT_SECONDS * fps);
  return spans.flatMap((span, i) => {
    const out: Segment[] = [], tr = span.clip.transitionIn;
    let at = span.startFrame;
    if (tr) {
      const end = Math.min(span.endFrame, at + Math.max(1, Math.round(tr.duration * fps)));
      out.push({ startFrame: at, endFrame: end, span, from: spans[i - 1] ?? "black" });
      at = end;
    }
    const parts = Math.ceil((span.endFrame - at) / max);
    for (let p = 0; p < parts; p++) out.push({ span, startFrame: at + Math.round((span.endFrame - at) * p / parts), endFrame: at + Math.round((span.endFrame - at) * (p + 1) / parts) });
    return out;
  });
}

/**
 * Timestamps for frames laid over the main picture, counted from frame numbers. setpts truncates, so they are rounded, and
 * never derived by adding or subtracting seconds: one tick too late and the main frame is shown bare or with the previous overlay frame. A quarter
 * frame early is safe, because the newest overlay frame that is not in the future is used.
 */
const onFrames = (first: number, fps: string) => `settb=1/90000,setpts=round((N+${first}-0.25)/(${fps})/TB)`;

class Graph {
  inputs: string[] = []; files: string[] = []; lists: SegmentGraph["lists"] = [];
  private chains: string[] = []; private labels = 0; private inputCount = 0;
  private shared = new Map<string, { label: string; users: string[] }>();
  readonly c: VideoContext; readonly start: number; readonly frames: number;
  constructor(c: VideoContext, s: { startFrame: number; endFrame: number }) { this.c = c; this.start = num(s.startFrame); this.frames = num(s.endFrame) - this.start;
    for (const src of c.sources.values()) for (const v of [src.width, src.height, src.duration]) num(v);
   }
  input(args: string[]) { this.inputs.push(...args); return this.inputCount++; }
  add(from: string[], filters: string, outs = 1): string[] {
    const to = Array.from({ length: outs }, () => `n${this.labels++}`);
    this.chains.push(`${from.map((l) => `[${l}]`).join("")}${filters}${to.map((l) => `[${l}]`).join("")}`);
    return to;
  }
  one = (from: string, filters: string) => this.add([from], filters)[0]!;
  /** This segment's frames of a source, at the output frame rate, each showing the source frame current at that moment. */
  play(src: Source, at: number, speed: number, loop = false, hold = false): string {
    at -= src.starts ?? 0;
    const { fps, rate } = this.c, key = `${src.id} ${src.path} ${at} ${speed} ${loop} ${hold}`;
    let entry = this.shared.get(key);
    if (!entry) {
      if (!src.video) throw new Error(`"${src.id}" has no picture, so it cannot be used as a clip or overlay.`);
      this.files.push(src.key);
      let label: string;
      if (src.kind === "image" && !src.loops) label = `${this.input(["-loop", "1", "-framerate", fps, "-t", n4(this.frames / rate + 1), ...SAFE_INPUT, "-i", src.path])}:v:0`;
      else {
        const from = loop && src.duration ? at % src.duration : at, over = !loop && from >= src.duration - 0.001;
        const pre = Math.min(from, 0.5), wraps = loop && from + this.frames / rate * speed > src.duration - 0.05;
        // The hardware decoder is nearly twice as fast for 4K and slower for 1080p; ffmpeg falls back by itself if it cannot be used.
        const decode = process.platform === "darwin" && src.kind === "video" && src.width * src.height > 3e6 ? ["-hwaccel", "videotoolbox"] : [];
        if (wraps) label = this.one(`${this.input([...decode, "-stream_loop", "-1", "-t", n4(from + this.frames / rate * speed + 1), ...SAFE_INPUT, "-i", src.path])}:v:0`, `trim=start=${n4(from)},setpts=PTS+${n4(pre - from)}/TB`);
        // Past the end of the footage the last frame is held, exactly as tpad does for a segment that runs over the end.
        else if (over) label = this.one(`${this.input([...decode, "-ss", Math.max(0, src.duration - 0.4).toFixed(6), ...SAFE_INPUT, "-i", src.path])}:v:0`, `reverse,trim=end_frame=1,setpts=PTS-STARTPTS`);
        else label = `${this.input([...decode, "-ss", from - pre ? (from - pre).toFixed(6) : "0", "-t", n4(Math.max(0.5, pre + (hold ? 0 : this.frames / rate * speed) + 1)), ...SAFE_INPUT, "-i", src.path])}:v:0`;
        // Sample and hold: the 4ms allowance absorbs timestamps rounded to milliseconds.
        if (!over) label = this.one(label, `setpts=(PTS-${(pre + 0.004).toFixed(6)}/TB)/${speed},fps=${fps}:round=up:start_time=0${hold ? ",trim=end_frame=1" : ""}`);
      }
      label = this.one(label, `tpad=stop=${this.frames}:stop_mode=clone,trim=end_frame=${this.frames},settb=1/90000,setpts=round(N/(${fps})/TB),setsar=1`);
      this.shared.set(key, entry = { label, users: [] });
    }
    const user = `s${this.labels++}`;
    entry.users.push(user);
    return user;
  }
  finish(out: string): SegmentGraph {
    for (const { label, users } of this.shared.values()) this.chains.unshift(`[${label}]${users.length > 1 ? `split=${users.length}` : "null"}${users.map((u) => `[${u}]`).join("")}`);
    // The split must follow the chain that makes its label; ffmpeg accepts any order.
    this.chains.push(`[${out}]format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv[out]`);
    return { inputs: this.inputs, filter: safeFilter(this.chains.join(";")), lists: this.lists, files: this.files };
  }
}

const scaleTo = (src: Source, w: number | string, h: number | string, alpha = false) => {
  const scale = `scale=${w}:${h}:flags=bicubic`;
  // Tone mapping runs after scaling down, where it is several times cheaper.
  if (src.hdr) return `${scale},zscale=tin=${src.hdr}:pin=bt2020:min=bt2020nc:t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.6:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p`;
  return `${scale}:out_color_matrix=bt709:out_range=tv,format=${alpha ? "yuva420p" : "yuv420p"}`;
};
const ease = (kind: NonNullable<Clip["zoom"]>["ease"], p: string, seconds: number) =>
  kind === "linear" ? p : kind === "smooth" ? `(${p}*${p}*(3-2*${p}))` : `(1-pow(1-min(1,${p}*${n4(seconds / 0.35)}),3))`;
/** The same curve as `ease`, as a number. */
const zoomAt = (z: NonNullable<Clip["zoom"]>, p: number, seconds: number) => z.from + (z.to - z.from) * (z.ease === "linear" ? p : z.ease === "smooth" ? p * p * (3 - 2 * p) : 1 - (1 - Math.min(1, p * seconds / 0.35)) ** 3);
/** Smooth sub-pixel zoom: z is an expression in the frame number `on`, and fx, fy the point that stays put. */
const zoomFilter = (z: string, fx: number, fy: number) => {
  const k = `(1-1/(${z}))`, l = `W*${n4(fx)}*${k}`, t = `H*${n4(fy)}*${k}`, r = `W-W*${n4(1 - fx)}*${k}`, b = `H-H*${n4(1 - fy)}*${k}`;
  return `perspective=x0='${l}':y0='${t}':x1='${r}':y1='${t}':x2='${l}':y2='${b}':x3='${r}':y3='${b}':interpolation=linear:sense=source:eval=frame`;
};

/** Where one source lands in the frame, in output pixels. `from` is its source time at the clip's start. */
type Panel = { src: Source; from: number; x: number; y: number; w: number; h: number; crop?: Rect; focus?: { x: number; y: number }; zoom?: Clip["zoom"]; whole?: boolean; fix?: Fix; /** Frame it close on the face: a small inset of a wide shot shows a tiny head. */ close?: boolean };
/**
 * What a clip shows. A voice-over clip has sound-only media: its secondary, if that has a picture, then fills the clip in
 * any layout, and undefined means only the background is seen.
 */
export function clipView(sources: Map<string, Pick<Source, "video">>, clip: Clip): { layout: Clip["layout"]; id: string; from: number } | undefined {
  if (sources.get(clip.mediaId)?.video) return { layout: clip.layout, id: clip.mediaId, from: clip.in };
  const other = clip.secondary?.mediaId;
  if (!other || !sources.get(other)?.video) return undefined;
  // Split and pip need two pictures.
  return { layout: clip.layout.type === "split" || clip.layout.type === "pip" ? { type: "fill", focus: "auto" } : clip.layout, id: other, from: clip.secondary?.in ?? clip.in };
}
/** The size of a fitted picture. It grows evenly from the whole picture at 0 to the full frame at 1, and what no longer fits is cropped. */
export function fitSize(src: { width: number; height: number }, W: number, H: number, amount = 0) {
  const least = Math.min(W / src.width, H / src.height), most = Math.max(W / src.width, H / src.height), k = least + (most - least) * amount;
  return { w: Math.min(W, even(src.width * k)), h: Math.min(H, even(src.height * k)) };
}
function panels(c: VideoContext, clip: Clip): Panel[] {
  const view = clipView(c.sources, clip);
  if (!view) return [];
  const { width: W, height: H } = c, l = view.layout, own = c.fixes?.get(fixKey(clip, view.id !== clip.mediaId)), src = own?.picture ?? source(c, view.id), main = { src, from: view.from, zoom: clip.zoom, fix: own };
  const second = () => { const fix = c.fixes?.get(fixKey(clip, true)); return { src: fix?.picture ?? source(c, clip.secondary?.mediaId ?? clip.mediaId), from: clip.secondary?.in ?? clip.in, fix }; };
  if (l.type === "fill") return [{ ...main, x: 0, y: 0, w: W, h: H, focus: l.focus === "auto" ? undefined : l.focus }];
  if (l.type === "split") {
    const tall = H >= W, first = even((tall ? H : W) * l.ratio), rest = (tall ? H : W) - first;
    return [{ ...main, x: 0, y: 0, w: tall ? W : first, h: tall ? first : H, crop: l.primaryCrop }, { ...second(), x: tall ? 0 : first, y: tall ? first : 0, w: tall ? W : rest, h: tall ? rest : H, crop: l.secondaryCrop }];
  }
  if (l.type === "pip") {
    const down = (v: number) => Math.floor(v / 2) * 2;
    return [{ ...main, x: 0, y: 0, w: W, h: H, crop: l.primaryCrop }, { ...second(), x: down(l.rect.x * W), y: down(l.rect.y * H), w: Math.min(W, even(l.rect.w * W)), h: Math.min(H, even(l.rect.h * H)), crop: l.secondaryCrop, close: l.radius >= .5 && !l.secondaryCrop }];
  }
  const { w, h } = fitSize(src, W, H, l.amount);
  return [{ ...main, x: (W - w) / 2, y: (H - h) / 2, w, h, ...(l.amount ? { focus: l.focus === "auto" ? undefined : l.focus } : { whole: true }) }];
}

/** Brow to chin, as a part of the height of a round inset. */
const FACE_IN_INSET = .4;
/** The part of the source a panel shows: window size in source pixels, its path, and the zoom already contained in it. */
function windowOf(c: VideoContext, clip: Clip, p: Panel) {
  const region = p.crop ?? { x: 0, y: 0, w: 1, h: 1 }, still = p.zoom ? Math.min(p.zoom.from, p.zoom.to) : 1;
  let fit = Math.min(region.w * p.src.width / p.w, region.h * p.src.height / p.h) / still;
  if (p.close) {
    const seen = c.faces.get(p.src.id)?.samples.filter((s) => s.t >= p.from - 1 && s.t <= p.from + clip.out - clip.in + 1).map((s) => s.h).sort((a, b) => a - b) ?? [];
    if (seen.length) fit = Math.min(fit, Math.max(fit * .3, seen[seen.length >> 1]! * p.src.height / FACE_IN_INSET / p.h));
  }
  const cw = Math.min(p.src.width, even(p.w * fit)), ch = Math.min(p.src.height, even(p.h * fit));
  // A given region is centred; otherwise the window follows the face inside the whole frame.
  const fixed = p.focus ?? (p.crop && { x: region.x + region.w / 2, y: region.y + region.h / 2 }), track = fixed ? undefined : c.faces.get(p.src.id);
  const path = (from: number, to: number) => cameraPath(track, from, to, cw / p.src.width, ch / p.src.height), before = clip.freeze ? stoodBefore(c.timeline.main, clip) : undefined;
  // A frozen picture is framed as it was when it stopped.
  const keys: CameraKey[] = fixed ? [{ t: 0, move: 0, ...fixed }] : clip.freeze ? [{ t: 0, move: 0, ...cameraAt(before ? path(p.from - before.out + before.in, p.from) : path(p.from, p.from + 0.5), p.from) }] : path(p.from, p.from + clip.out - clip.in);
  return { cw, ch, still, keys, track };
}
/** The clip that a frozen one stops, when it comes right before it. */
export const stoodBefore = (main: Clip[], clip: Clip) => { const b = main[main.findIndex((c) => c.id === clip.id) - 1]; return b?.mediaId === clip.mediaId && !b.freeze && Math.abs(b.out - clip.in) < 0.05 ? b : undefined; };
/** A panel's frames, and its source as those frames are: with `only`, everything but the subject is transparent. */
function footage(g: Graph, p: Panel, at: number, clip: Clip, only: boolean): { label: string; src: Source } {
  const label = g.play(p.src, at, clip.speed, false, clip.freeze), subject = only ? p.fix?.subject : undefined;
  if (!subject) return { label, src: p.src };
  const { hdr: _, ...src } = p.src, plain = g.one(label, scaleTo(p.src, src.width, src.height));
  if ("screen" in subject) return { label: g.one(plain, subject.screen), src };
  const mask = g.one(g.play(subject.mask, at, clip.speed, false, clip.freeze), `scale=${src.width}:${src.height}:flags=bicubic,format=gray`);
  return { label: g.add([plain, mask], "alphamerge")[0]!, src };
}
/** Scaled, in ordinary colours, and corrected. */
const drawTo = (p: Panel, src: Source, w: number, h: number, alpha: boolean) => `${scaleTo(src, w, h, alpha)}${p.fix?.table ? `,${gradeFilter(p.fix.table, alpha)}` : ""}`;
/** What is seen where the background was, for the part of the frame a panel covers. */
function under(g: Graph, cut: NonNullable<Fix["cut"]>, p: { x: number; y: number; w: number; h: number }, gone: number): string {
  if (cut.color) return plain(g, `0x${cut.color.slice(1)}`, p.w, p.h);
  if (!cut.mediaId) return g.one(backdrop(g), `crop=${p.w}:${p.h}:${p.x}:${p.y}`);
  const src = source(g.c, cut.mediaId), k = Math.max(p.w / src.width, p.h / src.height), cw = Math.min(src.width, even(p.w / k)), ch = Math.min(src.height, even(p.h / k));
  return g.one(g.play(src, cut.in + gone, 1, src.kind === "video"), `crop=${cw}:${ch},${scaleTo(src, p.w, p.h)}`);
}
const topLeft = (v: number, size: number, window: number) => Math.min(size - window, Math.max(0, v * size - window / 2));

/** Draws a panel at its size from a source's frames; `at` is the source time of the segment's first frame. */
function cover(g: Graph, span: Span, p: Panel, from: { label: string; src: Source }, at: number, only = false): string {
  const { speed } = span.clip, { w, h } = p, { label, src } = from, { cw, ch, still, keys, track } = windowOf(g.c, span.clip, p);
  // Whether the camera moves inside this segment decides if a sharp, cheap static crop is enough.
  const end = span.clip.freeze ? at : at + g.frames / g.c.rate * speed;
  const now = keys.filter((k) => k.t <= at).at(-1) ?? keys[0]!;
  const settled = keys.every((k) => k === now || k.t >= end || k.t + k.move <= at) && now.t + now.move <= at + 1e-6;
  let out: string;
  if (settled || keys.length === 1) out = g.one(label, `crop=${cw}:${ch}:${Math.floor(topLeft(now.x, src.width, cw))}:${Math.floor(topLeft(now.y, src.height, ch))},${drawTo(p, src, w, h, only)}`);
  else {
    const sw = even(src.width * w / cw), sh = even(src.height * h / ch), local = (t: number) => (t - at) / speed;
    const x = cameraExpression(keys, "x", local, speed, (v) => topLeft(v, sw, w)), y = cameraExpression(keys, "y", local, speed, (v) => topLeft(v, sh, h));
    out = g.one(label, `${scaleTo(src, sw, sh, only)},crop=${w}:${h}:x='${x}':y='${y}'${p.fix?.table ? `,${gradeFilter(p.fix.table, only)}` : ""}`);
  }
  const z = p.zoom;
  if (!z || z.from === z.to) return out;
  const total = span.endFrame - span.startFrame, progress = `clip((on+${g.start - span.startFrame})/${Math.max(1, total - 1)},0,1)`;
  const amount = `(${n4(z.from / still)}+${n4((z.to - z.from) / still)}*${ease(z.ease, progress, total / g.c.rate)})`;
  const pin = zoomPin(!!track);
  return g.one(out, zoomFilter(amount, pin.x, pin.y));
}
/** The point that stays put while zooming: about where cameraPath keeps a face. */
const zoomPin = (face: boolean) => face ? { x: 0.5, y: 0.42 } : { x: 0.5, y: 0.5 };

/**
 * Box around the main face, with hair and chin, over output frames [startFrame, endFrame), normalized to the frame.
 * The largest face counts at each moment. Undefined when no face is on screen.
 */
export function faceBox(c: VideoContext, spans: Span[], startFrame: number, endFrame: number): Rect | undefined {
  let l = 1, t = 1, r = 0, b = 0;
  const step = Math.max(1, Math.round(c.rate * 0.2));
  for (let f = startFrame; f < endFrame; f += step) {
    const span = spans.find((s) => f >= s.startFrame && f < s.endFrame);
    if (!span || c.layers.some((x) => x.kind === "media" && !x.overlay.rect && x.overlay.fit === "cover" && f >= x.startFrame && f < x.endFrame)) continue;
    let best: { l: number; t: number; r: number; b: number; area: number } | undefined;
    for (const p of panels(c, span.clip)) {
      const track = c.faces.get(p.src.id), at = p.from + (f / c.rate - span.start) * span.clip.speed;
      const face = track?.samples.filter((s) => s.t <= at + track.step && s.t > at - 1.5).at(-1);
      if (!face) continue;
      const view = p.whole ? undefined : windowOf(c, span.clip, p), cam = view ? cameraAt(view.keys, at) : { x: 0.5, y: 0.5 };
      const cw = view?.cw ?? p.src.width, ch = view?.ch ?? p.src.height, x0 = topLeft(cam.x, p.src.width, cw), y0 = topLeft(cam.y, p.src.height, ch);
      const pin = zoomPin(!!view?.track), z = p.zoom ? zoomAt(p.zoom, (f - span.startFrame) / Math.max(1, span.endFrame - span.startFrame - 1), (span.endFrame - span.startFrame) / c.rate) / (view?.still ?? 1) : 1;
      const place = (v: number, start: number, size: number, hold: number, origin: number, length: number) => origin + length * (hold + ((v - start) / size - hold) * z);
      const X = (v: number) => Math.min(p.x + p.w, Math.max(p.x, place(v * p.src.width, x0, cw, pin.x, p.x, p.w))) / c.width;
      const Y = (v: number) => Math.min(p.y + p.h, Math.max(p.y, place(v * p.src.height, y0, ch, pin.y, p.y, p.h))) / c.height;
      // Detectors box the face from brow to chin.
      const box = { l: X(face.x - face.w * 0.15), r: X(face.x + face.w * 1.15), t: Y(face.y - face.h * 0.35), b: Y(face.y + face.h * 1.08) }, area = (box.r - box.l) * (box.b - box.t);
      if (area > 0.002 && area > (best?.area ?? 0)) best = { ...box, area };
    }
    if (best) { l = Math.min(l, best.l); t = Math.min(t, best.t); r = Math.max(r, best.r); b = Math.max(b, best.b); }
  }
  if (r <= l || b <= t) return undefined;
  // Whole percents, so tiny changes in detection do not redraw a scene.
  const x = Math.floor(l * 100) / 100, y = Math.floor(t * 100) / 100;
  return { x, y, w: Math.round((Math.ceil(r * 100) / 100 - x) * 100) / 100, h: Math.round((Math.ceil(b * 100) / 100 - y) * 100) / 100 };
}

const source = (c: VideoContext, id: string) => { const s = c.sources.get(id); if (!s) throw new Error(`Media "${id}" was not loaded.`); return s; };

const RING = "0xf4f8ff";
const ringOf = (border: number | undefined, w: number, h: number) => border ? even(border * Math.min(w, h)) : 0;
const plain = (g: Graph, color: string, w: number, h: number) => g.add([], `color=${color}:s=${w}x${h}:r=${g.c.fps}:d=${n4(g.frames / g.c.rate + 1)},format=yuv420p,trim=end_frame=${g.frames},settb=1/90000`)[0]!;
/** Cuts a picture of w x h to rounded corners. */
function rounded(g: Graph, label: string, w: number, h: number, r: number) {
  const mask = g.add([], `color=white:s=${w}x${h}:r=1:d=1,format=gray,geq=lum='255*clip(${n4(r)}+0.5-hypot(max(0,abs(X+0.5-${w / 2})-${n4(w / 2 - r)}),max(0,abs(Y+0.5-${h / 2})-${n4(h / 2 - r)})),0,1)',loop=-1:1,fps=${g.c.fps},settb=1/90000`)[0]!;
  return g.add([label, mask], "alphamerge")[0]!;
}
const LIST_FORMATS = ["-protocol_whitelist", "file", "-format_whitelist", "concat,image2,png_pipe,jpeg_pipe", "-f", "concat", "-safe", "0"];
/** The style's background for this segment, running on from one clip to the next. */
function backdrop(g: Graph): string {
  const b = g.c.backdrop, base = () => plain(g, g.c.background, g.c.width, g.c.height);
  if (!b) return base();
  const [x, y, w, h] = [b.x, b.y, b.w, b.h].map(num) as [number, number, number, number], lines = ["ffconcat version 1.0"];
  for (let f = 0; f <= g.frames; f++) {
    const file = b.files[(g.start + f) % b.files.length]!;
    if (!/^\.\.\/[0-9a-f]+\/\d{1,3}\.(png|jpg)$/.test(file)) throw new Error("Internal error: unexpected picture name.");
    lines.push(`file ${file}`, CLOCK, `duration ${(1 / g.c.rate).toFixed(6)}`);
  }
  const input = g.input([...LIST_FORMATS, "-i", `LIST${g.lists.length}`]), jpg = b.files[0]!.endsWith(".jpg");
  g.lists.push({ dir: b.dir, text: lines.join("\n") });
  const v = g.one(`${input}:v:0`, `settb=1/90000,setpts=PTS+${n4(-0.25 / g.c.rate)}/TB,scale=${w}:${h}${jpg ? ":in_color_matrix=bt601:in_range=pc" : ""}:out_color_matrix=bt709:out_range=tv,format=${jpg ? "yuv420p" : "yuva420p"}`);
  // One that covers the frame needs nothing under it.
  if (jpg && !x && !y && w === g.c.width && h === g.c.height) return g.one(v, `fps=${g.c.fps}:start_time=0,trim=end_frame=${g.frames},setsar=1`);
  return g.add([base(), v], `overlay=${x}:${y}:eof_action=repeat`)[0]!;
}
/** Fitted footage as a framed window on the backdrop, a little smaller than the frame so that its edge is seen. */
function onBackdrop(g: Graph, picture: string, w: number, h: number): string {
  const { width: W, height: H } = g.c, side = Math.min(W, H), k = Math.min(1, .92 * W / w, .86 * H / h), iw = even(w * k), ih = even(h * k), r = side * .022, ring = even(side * .004), x = even((W - iw) / 2 + 2) - 2, y = even((H - ih) / 2 + 2) - 2;
  const framed = g.add([backdrop(g), rounded(g, plain(g, RING, iw + 2 * ring, ih + 2 * ring), iw + 2 * ring, ih + 2 * ring, r + ring)], `overlay=${x - ring}:${y - ring}:shortest=1`)[0]!;
  return g.add([framed, rounded(g, g.one(picture, `scale=${iw}:${ih}:flags=bicubic`), iw, ih, r)], `overlay=${x}:${y}:shortest=1`)[0]!;
}

/** The main picture of one clip for this segment. After the clip's own end it keeps running, for transitions. */
function clipPicture(g: Graph, span: Span): string {
  const { clip } = span, { width: W, height: H, rate } = g.c, view = clipView(g.c.sources, clip), views = panels(g.c, clip);
  if (!view) return backdrop(g);
  // Source time passed since the clip began.
  const layout = view.layout, { src } = views[0]!, passed = Math.max(0, g.start / rate - span.start), gone = clip.freeze ? 0 : outputToSource(span, g.start / rate) - clip.in, time = (p: Panel) => Math.max(0, p.from + gone);
  const cutOut = (p: Panel) => !!(p.fix?.cut && p.fix.subject), main = footage(g, views[0]!, time(views[0]!), clip, cutOut(views[0]!));
  /** Over its new background, unless it is an inset, which lets the picture under it through. */
  const placed = (p: Panel, picture: string, inset: boolean) => cutOut(p) && !inset ? g.add([under(g, p.fix!.cut!, p, passed), picture], "overlay=0:0:shortest=1")[0]! : picture;
  if (layout.type !== "fit") {
    const drawn = views.map((p, i) => placed(p, cover(g, span, p, i ? footage(g, p, time(p), clip, cutOut(p)) : main, time(p), cutOut(p)), i > 0 && layout.type === "pip"));
    if (layout.type === "fill") return drawn[0]!;
    if (layout.type === "split") return g.add(drawn, H >= W ? "vstack" : "hstack")[0]!;
    if (cutOut(views[1]!)) return g.add(drawn, `overlay=${views[1]!.x}:${views[1]!.y}:shortest=1`)[0]!;
    const { x, y, w, h } = views[1]!, r = layout.radius * Math.min(w, h);
    let b = drawn[1]!;
    if (r > 0) {
      b = rounded(g, b, w, h, r);
    }
    const ring = ringOf(layout.border, w, h), under = ring ? g.add([drawn[0]!, rounded(g, plain(g, RING, w + 2 * ring, h + 2 * ring), w + 2 * ring, h + 2 * ring, r + ring)], `overlay=${x - ring}:${y - ring}:shortest=1`)[0]! : drawn[0]!;
    return g.add([under, b], `overlay=${x}:${y}:shortest=1`)[0]!;
  }
  const { w, h, whole } = views[0]!, first = views[0]!, cut = cutOut(first);
  // Cropped part of the way, it is framed like any other panel: following the face, with the zoom inside it.
  const drawn = (label: string) => whole ? g.one(label, drawTo(first, main.src, w, h, cut)) : cover(g, span, first, { label, src: main.src }, time(first), cut);
  let out: string;
  if (cut) out = g.add([under(g, first.fix!.cut!, { x: 0, y: 0, w: W, h: H }, passed), drawn(main.label)], "overlay=(W-w)/2:(H-h)/2:shortest=1")[0]!;
  else if (w === W && h === H) out = drawn(main.label);
  else if (layout.background === "style") out = onBackdrop(g, drawn(main.label), even(w), even(h));
  else {
    const [a, b] = g.add([main.label], "split", 2) as [string, string], sw = even(W / 8), sh = even(H / 8), k = Math.max(sw / src.width, sh / src.height);
    const back = g.one(b, `${drawTo(first, src, even(src.width * k + 1), even(src.height * k + 1), false)},crop=${sw}:${sh},gblur=sigma=${n4(Math.min(W, H) / 135)},scale=${W}:${H}:flags=bilinear,eq=brightness=-0.12:saturation=1.1`);
    out = g.add([back, drawn(a)], "overlay=(W-w)/2:(H-h)/2:shortest=1")[0]!;
  }
  const z = clip.zoom;
  if (!z || !whole) return out;
  const total = span.endFrame - span.startFrame, p = `clip((on+${g.start - span.startFrame})/${Math.max(1, total - 1)},0,1)`;
  return g.one(out, zoomFilter(`(${z.from}+${n4(z.to - z.from)}*${ease(z.ease, p, total / rate)})`, 0.5, 0.5));
}
/** Whether something can go behind the person in this clip: their picture must fill the frame or lie on its own blur. */
export const canGoBehind = (c: Clip, layout = c.layout) => layout.type === "fill" || layout.type === "pip" || layout.type === "fit" && layout.background === "blur";
/** The clip's person once more, on top of what goes behind them. Undefined where they are not known. */
function personOver(g: Graph, base: string, span: Span): string {
  const { clip } = span, { width: W, height: H, rate } = g.c, view = clipView(g.c.sources, clip), p = view && panels(g.c, clip)[0];
  if (!view || !p?.fix?.subject || !canGoBehind(clip, view.layout)) return base;
  const at = Math.max(0, p.from + (clip.freeze ? 0 : outputToSource(span, g.start / rate) - clip.in)), from = footage(g, p, at, clip, true);
  let person = p.whole ? g.one(from.label, drawTo(p, from.src, p.w, p.h, true)) : cover(g, span, p, from, at, true);
  const z = clip.zoom;
  if (p.whole && z) {
    const total = span.endFrame - span.startFrame, k = `clip((on+${g.start - span.startFrame})/${Math.max(1, total - 1)},0,1)`;
    person = g.one(person, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0,${zoomFilter(`(${z.from}+${n4(z.to - z.from)}*${ease(z.ease, k, total / rate)})`, 0.5, 0.5)}`);
  }
  let out = g.add([base, person], "overlay=(W-w)/2:(H-h)/2:shortest=1")[0]!;
  if (view.layout.type !== "pip") return out;
  // The inset was covered together with the rest of the frame.
  const inset = panels(g.c, clip)[1]!, r = view.layout.radius * Math.min(inset.w, inset.h), t = Math.max(0, inset.from + at - p.from), cut = !!(inset.fix?.cut && inset.fix.subject), small = cover(g, span, inset, footage(g, inset, t, clip, cut), t, cut);
  out = g.add([out, r > 0 && !cut ? rounded(g, small, inset.w, inset.h, r) : small], `overlay=${inset.x}:${inset.y}:shortest=1`)[0]!;
  return out;
}

const TRANSITIONS = { fade: "fade", slide: "slideleft", wipe: "smoothleft", zoom: "fade", flash: "fadewhite", move: "fade" } as const;

function mediaLayer(g: Graph, base: string, l: Layer & { kind: "media" }): string {
  const { overlay: o } = l, { width: W, height: H, rate, fps } = g.c, src = source(g.c, o.mediaId);
  const first = Math.max(g.start, l.startFrame), last = Math.min(g.start + g.frames, l.endFrame);
  // The overlay gets its own graph window so that its clock starts where it is first seen in this segment.
  const offset = first - l.startFrame, count = last - first, off = offset / rate, length = (l.endFrame - l.startFrame) / rate;
  const box = o.rect ?? { x: 0, y: 0, w: 1, h: 1 }, bw = even(box.w * W), bh = even(box.h * H);
  const k = o.fit === "cover" ? Math.max(bw / src.width, bh / src.height) : Math.min(bw / src.width, bh / src.height);
  const w = o.fit === "cover" ? bw : Math.min(bw, even(src.width * k)), h = o.fit === "cover" ? bh : Math.min(bh, even(src.height * k));
  const x = box.x * W + (bw - w) / 2, y = box.y * H + (bh - h) / 2;
  const cw = Math.min(src.width, even(w / k)), ch = Math.min(src.height, even(h / k));
  let v = g.one(g.play(src, o.in + off, 1, src.loops || o.in + length > src.duration + 0.05), `trim=end_frame=${count},${o.fit === "cover" ? `crop=${cw}:${ch},` : ""}${scaleTo(src, w, h, true)}`);
  if (o.motion !== "none") {
    const p = `clip((on+${offset})/${Math.max(1, l.endFrame - l.startFrame - 1)},0,1)`;
    if (o.motion === "pan") v = g.one(v, `perspective=${["x0", "x2"].map((c) => `${c}='W*0.12*${p}'`).join(":")}:${["x1", "x3"].map((c) => `${c}='W*0.88+W*0.12*${p}'`).join(":")}:y0='H*0.06':y1='H*0.06':y2='H*0.94':y3='H*0.94':sense=source:eval=frame`);
    else v = g.one(v, zoomFilter(o.motion === "push-in" ? `(1+0.12*${p})` : `(1.12-0.12*${p})`, 0.5, 0.5));
  }
  const delay = first - g.start, d = Math.min(ENTER, length / 2);
  // Progress of the entrance and exit, 0..1, from a stream time that is `shift` seconds behind the overlay's own.
  const entering = (shift: number) => `clip((t+${n4(shift)})/${n4(d)},0,1)`, leaving = (shift: number) => `clip((${n4(length)}-(t+${n4(shift)}))/${n4(d)},0,1)`;
  const usesIn = (kind: string) => o.enter === kind, usesOut = (kind: string) => o.exit === kind;
  const local = `setpts=(N+${offset})/(${fps})/TB`;
  const fades = [["in", 0, usesIn("fade") || usesIn("pop")], ["out", length - d, usesOut("fade") || usesOut("pop")]] as const;
  const fade = fades.filter((f) => f[2]).map(([dir, st]) => `fade=t=${dir}:st=${n4(st)}:d=${n4(d)}:alpha=1`);
  if (fade.length) v = g.one(v, [local, ...fade].join(","));
  v = g.one(v, `setpts=round(N/(${fps})/TB)`);
  const back = (p: string) => `(1+2.2*pow(${p}-1,3)+1.2*pow(${p}-1,2))`;
  if (usesIn("pop") || usesOut("pop")) {
    const s = `(${usesIn("pop") ? `(0.6+0.4*${back(entering(off))})` : "1"}*${usesOut("pop") ? `(0.6+0.4*${leaving(off)})` : "1"})`;
    v = g.one(v, `scale=w='max(2,2*round(iw*${s}/2))':h='max(2,2*round(ih*${s}/2))':eval=frame:flags=bilinear`);
  }
  const rise = (p: string) => `(H-${n4(y)})*pow(1-${p},3)`, main = off - delay / rate;
  const slide = [...(usesIn("slide") ? [rise(entering(main))] : []), ...(usesOut("slide") ? [rise(leaving(main))] : [])];
  v = g.one(v, onFrames(delay, fps));
  return g.add([base, v], `overlay=x='${n4(x + w / 2)}-w/2':y='${[`${n4(y + h / 2)}-h/2`, ...slide].join("+")}':eof_action=repeat:enable='between(n,${delay},${delay + count - 1})'`)[0]!;
}

/** Still images are otherwise timed in steps of 1/25s, which shows many frames late. */
const CLOCK = "option framerate 90000";

function sceneLayer(g: Graph, base: string, l: Layer & { kind: "scene" }): string {
  const { captured: c } = l, [cx, cy, cw, ch] = [c.x, c.y, c.w, c.h].map(num) as [number, number, number, number], first = Math.max(g.start, l.startFrame), last = Math.min(g.start + g.frames, l.endFrame);
  const lines = ["ffconcat version 1.0"];
  let at = l.startFrame, shown = first, lastFile: string | undefined;
  const runs: { file?: string; frames: number }[] = [];
  for (const r of c.runs) {
    const frames = Math.min(last, at + r.frames) - Math.max(first, at);
    if (frames > 0) runs.push({ file: r.file, frames });
    at += r.frames;
  }
  // Blank frames before and after are simply not overlaid; blanks in the middle switch the overlay off.
  const on: string[] = [];
  for (const r of runs) {
    if (r.file) {
      const n = shown - g.start;
      on.push(`between(n,${n},${n + r.frames - 1})`);
    }
    const file = r.file ?? lastFile ?? runs.find((x) => x.file)?.file;
    if (!file) return base;
    if (!PICTURE.test(file)) throw new Error("Internal error: unexpected picture name.");
    lines.push(`file ${file}`, CLOCK, `duration ${(r.frames / g.c.rate).toFixed(6)}`);
    lastFile = file; shown += r.frames;
  }
  if (!lastFile) return base;
  lines.push(`file ${lastFile}`, CLOCK);
  // Neighbouring runs merge so the expression stays short.
  const merged: [number, number][] = [];
  for (const m of on.map((s) => s.match(/\d+/g)!.map(Number) as [number, number])) { const p = merged.at(-1); if (p && p[1] + 1 === m[0]) p[1] = m[1]; else merged.push([...m]); }
  const input = g.input([...LIST_FORMATS, "-i", `LIST${g.lists.length}`]);
  g.lists.push({ dir: c.dir, text: lines.join("\n") });
  // Early by the same quarter frame as onFrames; here one picture can last many frames, so durations carry the time.
  const v = g.one(`${input}:v:0`, `settb=1/90000,setpts=PTS+${n4((first - g.start - 0.25) / g.c.rate)}/TB,scale=${cw}:${ch}${lastFile.endsWith(".jpg") ? ":in_color_matrix=bt601:in_range=pc" : ""}:out_color_matrix=bt709:out_range=tv,format=yuva420p`);
  return g.add([base, v], `overlay=${cx}:${cy}:eof_action=repeat:enable='${merged.map(([a, b]) => `between(n,${a},${b})`).join("+")}'`)[0]!;
}

type SceneLayer = Layer & { kind: "scene" };
/** A scene that is the whole picture is pushed in slowly, together with its backdrop. */
const PUSH = 0.035;
const pushed = (l: SceneLayer, g: Graph) => zoomFilter(`(1+${PUSH}*clip((on+${g.start - l.begins})/${Math.max(1, l.ends - l.begins - 1)},0,1))`, 0.5, 0.5);
/**
 * A clip with the scenes that are its picture, so that a transition moves both. In a transition a scene that began earlier is not
 * part of it. `held`: the clip is over, and the last frames of its scenes stay. Returns the layers it has taken care of.
 */
function shot(g: Graph, span: Span, crossing: boolean, held = false): { label: string; drawn: Layer[] } {
  const { layers } = g.c, end = g.start + g.frames;
  const mine = layers.filter((l, i): l is SceneLayer => l.kind === "scene" && !l.field && (l.whole || l.layer <= PICTURE_LAYER) && (held ? l.ends === span.endFrame && l.endFrame === l.ends : l.startFrame < end && l.endFrame > g.start && (!crossing || l.begins >= span.startFrame - 1))
    // Footage laid under it stays under it.
    && !layers.slice(0, i).some((x) => x.kind === "media" && x.startFrame < end && x.endFrame > g.start));
  let label = clipPicture(g, span);
  for (const l of mine) {
    const file = l.captured.runs.at(-1)?.file;
    if (!held) label = sceneLayer(g, label, l);
    else if (file) label = sceneLayer(g, label, { ...l, startFrame: g.start, endFrame: end, captured: { ...l.captured, runs: [{ file, frames: g.frames }] } });
  }
  const whole = mine.find((l) => l.whole);
  return { label: whole ? g.one(label, pushed(whole, g)) : label, drawn: mine };
}

/** A full-frame scene with the backdrop under it, which fades in over the footage and out again. */
function fieldLayer(g: Graph, base: string, l: SceneLayer): string {
  const { rate, fps } = g.c, first = Math.max(g.start, l.startFrame), count = Math.min(g.start + g.frames, l.endFrame) - first, delay = first - g.start, offset = first - l.begins, length = (l.ends - l.begins) / rate, d = Math.min(0.24, length / 4);
  const picture = g.one(sceneLayer(g, backdrop(g), l), pushed(l, g));
  const v = g.one(picture, `trim=start_frame=${delay}:end_frame=${delay + count},setpts=(N+${offset})/(${fps})/TB,format=yuva420p,fade=t=in:st=0:d=${n4(d)}:alpha=1,fade=t=out:st=${n4(length - d)}:d=${n4(d)}:alpha=1,${onFrames(delay, fps)}`);
  return g.add([base, v], `overlay=0:0:eof_action=repeat:enable='between(n,${delay},${delay + count - 1})'`)[0]!;
}

/** Sideways or even blur in steps, since the filter's strength cannot change with time. `amount` gives the strength at each frame, 0 for none. */
function smear(g: Graph, label: string, amount: number[], sideways: boolean): string {
  const steps = 5, top = Math.max(...amount);
  if (top < 1) return label;
  const level = amount.map((a) => Math.round(a / top * steps)), out: string[] = [];
  for (let k = 1; k <= steps; k++) {
    const on = level.flatMap((l, n) => (l === k ? [`eq(n,${n})`] : []));
    if (on.length) out.push(`gblur=sigma=${n4(top * k / steps)}${sideways ? ":sigmaV=0" : ""}:steps=2:enable='${on.join("+")}'`);
  }
  return g.one(label, out.join(","));
}
/** An expression in the frame number that takes these values one after another. */
/** scale and overlay count their first frame as 1, crop and geq as 0, so those two go by the clock. */
const clock = (g: Graph) => `round(t*${n4(g.c.rate)})`;
const byFrame = (values: number[], n = "n") => values.slice(0, -1).reduceRight((rest, v, i) => `if(eq(${n},${i}),${n4(v)},${rest})`, n4(values.at(-1)!));
const soft = (p: number) => { const x = Math.min(1, Math.max(0, p)); return x < 0.5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2; };

/** Both pictures side by side, swept past the camera so fast that the cut between them is a streak. */
function whip(g: Graph, a: string, b: string): string {
  const { width: W } = g.c, at = Array.from({ length: g.frames }, (_, n) => { const p = (n + 1) / (g.frames + 1); return p < 0.45 ? 0.5 * (p / 0.45) ** 2.6 : 1 - 0.5 * ((1 - p) / 0.55) ** 2.6; });
  const speed = at.map((x, n) => (n ? x - at[n - 1]! : x) * W * 0.32);
  return smear(g, g.one(g.add([a, b], "hstack")[0]!, `crop=${W}:ih:x='${byFrame(at.map((x) => 2 * Math.round(x * W / 2)))}':y=0`), speed, true);
}
/** The new picture comes out of a blur with a short slide, over the old one going out of focus. */
function blurSlide(g: Graph, a: string, b: string): string {
  const { width: W, height: H, rate } = g.c, side = Math.min(W, H) * 0.03, p = Array.from({ length: g.frames }, (_, n) => (n + 1) / (g.frames + 1));
  const old = smear(g, a, p.map((x) => side * Math.min(1, x * 1.8)), false), fresh = smear(g, b, p.map((x) => side * (1 - x) ** 1.6), false);
  const seen = g.one(fresh, `format=yuva420p,fade=t=in:st=0:d=${n4(g.frames / rate * 0.6)}:alpha=1`);
  return g.add([old, seen], `overlay=x='${byFrame(p.map((x) => 2 * Math.round(W * 0.05 * (1 - x) ** 3)), clock(g))}':y=0:shortest=1`)[0]!;
}

/** The speaker shrinks from the full frame through a rounded shape to the inset in the corner while the other picture takes the frame, or the way back. Undefined when the two clips do not share a speaker. */
function presenterMove(g: Graph, from: Span, to: Span): string | undefined {
  const { c } = g, { width: W, height: H, rate } = c, small = to.clip.layout.type === "pip" ? to : from.clip.layout.type === "pip" ? from : undefined, big = small === to ? from : to;
  if (!small || big.clip.layout.type !== "fill" || small.clip.layout.type !== "pip") return undefined;
  const [screen, inset] = panels(c, small.clip) as [Panel, Panel], [full] = panels(c, big.clip);
  if (!inset || !full || inset.src.id !== full.src.id || [screen, inset, full].some((p) => p.fix?.cut) || inset.src.path !== full.src.path && inset.src.width !== full.src.width) return undefined;
  const { layout } = small.clip, src = full.src, now = (s: Span, p: Panel) => Math.max(0, p.from + (g.start / rate - s.start) * s.clip.speed);
  const back = cover(g, small, screen, footage(g, screen, now(small, screen), small.clip, false), now(small, screen));
  /** What a panel shows at the moment of the change, in source pixels, and where that sits in the frame. */
  const view = (s: Span, p: Panel) => {
    const { cw, ch, still, keys, track } = windowOf(c, s.clip, p), cam = cameraAt(keys, now(s, p)), length = (s.endFrame - s.startFrame) / rate;
    const k = p.zoom ? still / zoomAt(p.zoom, s === to ? 0 : 1, length) : 1, pin = zoomPin(!!track), x = topLeft(cam.x, src.width, cw) + cw * (1 - k) * pin.x, y = topLeft(cam.y, src.height, ch) + ch * (1 - k) * pin.y;
    return { x: x + cw * k / 2, y: y + ch * k / 2, scale: p.w / (cw * k), cx: p.x + p.w / 2, cy: p.y + p.h / 2, w: p.w, h: p.h };
  };
  const A = view(big, full), B = view(small, inset), r = layout.radius * Math.min(inset.w, inset.h), ring = ringOf(layout.border, inset.w, inset.h), mix = (a: number, b: number, p: number) => a + (b - a) * p;
  const steps = Array.from({ length: g.frames }, (_, n) => {
    const p = (n + 1) / (g.frames + 1), u = small === to ? p : 1 - p, size = soft(u / 0.85), place = soft((u - 0.15) / 0.85);
    // It turns round in the first part of the way, so a rounded shape is seen before the circle.
    const w = mix(A.w, B.w, size), h = mix(A.h, B.h, size), radius = Math.min(Math.min(w, h) / 2, mix(0, Math.max(r, Math.min(W, H) * 0.2), Math.min(1, u * 3.2))) * (1 - size) + Math.min(r, Math.min(w, h) / 2) * size;
    const scale = Math.max(Math.exp(mix(Math.log(A.scale), Math.log(B.scale), size)), w / src.width, h / src.height), sw = even(src.width * scale), sh = even(src.height * scale);
    const hold = (v: number, half: number, all: number) => Math.min(all - half, Math.max(half, v));
    const x = hold(mix(A.x, B.x, size), w / scale / 2, src.width), y = hold(mix(A.y, B.y, size), h / scale / 2, src.height), cx = mix(A.cx, B.cx, place), cy = mix(A.cy, B.cy, place);
    return { w, h, radius, sw, sh, cx, cy, left: Math.round(cx - x * sw / src.width), top: Math.round(cy - y * sh / src.height) };
  });
  const E = (f: (s: (typeof steps)[number]) => number, n = clock(g)) => byFrame(steps.map(f), n);
  const speaker = g.one(g.play((to === small ? inset : full).src, now(to, to === small ? inset : full), to.clip.speed), `${drawTo(to === small ? inset : full, src, src.width, src.height, false)},scale=w='${E((s) => s.sw)}':h='${E((s) => s.sh)}':eval=frame:flags=bilinear`);
  // Distance to the edge of the shape, worked out at a quarter of the size. It stays sharp when enlarged, and one drawing gives the picture, the ring and the shadow.
  const q = 4, reach = Math.max(8, ring * 1.5, H * 0.02), far = n4(127 / reach), mw = Math.ceil(W / q), mh = Math.ceil(H / q);
  const [cx, cy, hw, hh, R] = [E((s) => s.cx, "N"), E((s) => s.cy, "N"), E((s) => s.w / 2 - s.radius, "N"), E((s) => s.h / 2 - s.radius, "N"), E((s) => s.radius, "N")];
  const field = g.add([], `color=black:s=${mw}x${mh}:r=${c.fps}:d=${n4(g.frames / rate + 1)},format=gray,trim=end_frame=${g.frames},geq=lum='st(0,abs(X*${q}+${q / 2}-(${cx}))-(${hw}));st(1,abs(Y*${q}+${q / 2}-(${cy}))-(${hh}));clip(128+${far}*((${R})-hypot(max(0,ld(0)),max(0,ld(1)))-min(0,max(ld(0),ld(1)))),0,255)',scale=${mw * q}:${mh * q}:flags=bilinear,crop=${W}:${H}:0:0,settb=1/90000`)[0]!;
  const [m1, m3, m2] = g.add([field], `split=${ring ? 3 : 2}`, ring ? 3 : 2) as [string, string, string], cut = (from: string, grow: number, width: number, most = 255) => g.one(from, `geq=lum='clip((lum(X,Y)-128+${n4(grow * +far)})*${n4(255 / (+far * width))}+127,0,${most})'`);
  let out = g.add([back, g.add([plain(g, "black", W, H), cut(m3, 0, reach * 1.9, 110)], "alphamerge")[0]!], "overlay=0:0:shortest=1")[0]!;
  if (ring) out = g.add([out, g.add([plain(g, RING, W, H), cut(m2, ring, 1.5)], "alphamerge")[0]!], "overlay=0:0:shortest=1")[0]!;
  const placed = g.add([plain(g, "black", W, H), speaker], `overlay=x='${E((s) => s.left)}':y='${E((s) => s.top)}':eval=frame:shortest=1`)[0]!;
  return g.add([out, g.add([placed, cut(m1, 0, 1.5)], "alphamerge")[0]!], "overlay=0:0:shortest=1")[0]!;
}

/** The complete filter graph for output frames [startFrame, endFrame) of a segment. */
export function segmentGraph(c: VideoContext, s: Segment): SegmentGraph {
  const g = new Graph(c, s), type = s.span.clip.transitionIn?.type, moved = s.from && s.from !== "black" && type === "move" ? presenterMove(g, s.from, s.span) : undefined;
  const now = moved ? { label: moved, drawn: [] } : shot(g, s.span, Boolean(s.from));
  const shown = c.layers.filter((l) => l.startFrame < s.endFrame && l.endFrame > s.startFrame), drawOn = (v: string, l: Layer) => l.kind === "media" ? mediaLayer(g, v, l) : l.field ? fieldLayer(g, v, l) : sceneLayer(g, v, l);
  /** What lies behind the person belongs to their picture: it is put in before two pictures cross. */
  const filled = (v: string, span: Span) => {
    const back = shown.filter((l) => l.behind && !now.drawn.includes(l) && l.startFrame < span.endFrame && l.endFrame > span.startFrame);
    return back.length ? personOver(g, back.reduce(drawOn, v), span) : v;
  };
  let v = moved ? now.label : filled(now.label, s.span);
  if (s.from && !moved) {
    const total = Math.max(1, Math.round(s.span.clip.transitionIn!.duration * c.rate));
    let before = s.from === "black" ? plain(g, "black", c.width, c.height) : filled(shot(g, s.from, true, true).label, s.from);
    if (type === "whip") v = whip(g, before, v);
    else if (type === "blur") v = blurSlide(g, before, v);
    else {
      if (type === "zoom") {
        // Both pictures push forward while they cross; ffmpeg's own zoom passes through a flat single-colour frame.
        const p = `(on/${Math.max(1, g.frames - 1)})`;
        before = g.one(before, zoomFilter(`(1+0.6*${p}*${p})`, 0.5, 0.5));
        v = g.one(v, zoomFilter(`(1+0.35*pow(1-${p},2))`, 0.5, 0.5));
      }
      v = g.add([before, v], `xfade=transition=${TRANSITIONS[type!]}:duration=${n4(Math.min(total, g.frames) / c.rate)}:offset=0`)[0]!;
    }
  }
  for (const l of shown) if (!now.drawn.includes(l) && (!l.behind || moved)) v = drawOn(v, l);
  return g.finish(v);
}
