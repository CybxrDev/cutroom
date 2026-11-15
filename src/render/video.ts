import type { FaceTrack } from "../analyze/types.ts";
import type { Clip, Overlay, Rect, Timeline } from "../core/schema.ts";
import { outputToSource } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import { SAFE_INPUT } from "../core/ffmpeg.ts";
import { PICTURE } from "./capture.ts";
import type { Captured } from "./capture.ts";
import { num, safeFilter } from "./filter.ts";
import type { Source } from "./probe.ts";
import { cameraAt, cameraExpression, cameraPath } from "./reframe.ts";
import type { CameraKey } from "./reframe.ts";

type MediaOverlay = Extract<Overlay, { type: "media" }>;
/** Something drawn over the main picture. Frames are output frames, end exclusive. */
export type Layer = { layer: number; startFrame: number; endFrame: number } & ({ kind: "media"; overlay: MediaOverlay } | { kind: "scene"; captured: Captured });
export type Segment = { startFrame: number; endFrame: number; span: Span; from?: Span | "black" };
export type VideoContext = { timeline: Timeline; width: number; height: number; fps: string; rate: number; background: string; sources: Map<string, Source>; faces: Map<string, FaceTrack>; layers: Layer[] };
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
  play(src: Source, at: number, speed: number, loop = false): string {
    const { fps, rate } = this.c, key = `${src.id} ${at} ${speed} ${loop}`;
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
        else label = `${this.input([...decode, "-ss", from - pre ? (from - pre).toFixed(6) : "0", "-t", n4(pre + this.frames / rate * speed + 1), ...SAFE_INPUT, "-i", src.path])}:v:0`;
        // Sample and hold: the 4ms allowance absorbs timestamps rounded to milliseconds.
        if (!over) label = this.one(label, `setpts=(PTS-${(pre + 0.004).toFixed(6)}/TB)/${speed},fps=${fps}:round=up:start_time=0`);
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
type Panel = { src: Source; from: number; x: number; y: number; w: number; h: number; crop?: Rect; focus?: { x: number; y: number }; zoom?: Clip["zoom"]; whole?: boolean };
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
  const { width: W, height: H } = c, l = view.layout, src = source(c, view.id), main = { src, from: view.from, zoom: clip.zoom };
  const second = () => ({ src: source(c, clip.secondary?.mediaId ?? clip.mediaId), from: clip.secondary?.in ?? clip.in });
  if (l.type === "fill") return [{ ...main, x: 0, y: 0, w: W, h: H, focus: l.focus === "auto" ? undefined : l.focus }];
  if (l.type === "split") {
    const tall = H >= W, first = even((tall ? H : W) * l.ratio), rest = (tall ? H : W) - first;
    return [{ ...main, x: 0, y: 0, w: tall ? W : first, h: tall ? first : H, crop: l.primaryCrop }, { ...second(), x: tall ? 0 : first, y: tall ? first : 0, w: tall ? W : rest, h: tall ? rest : H, crop: l.secondaryCrop }];
  }
  if (l.type === "pip") {
    const down = (v: number) => Math.floor(v / 2) * 2;
    return [{ ...main, x: 0, y: 0, w: W, h: H, crop: l.primaryCrop }, { ...second(), x: down(l.rect.x * W), y: down(l.rect.y * H), w: Math.min(W, even(l.rect.w * W)), h: Math.min(H, even(l.rect.h * H)), crop: l.secondaryCrop }];
  }
  const { w, h } = fitSize(src, W, H, l.amount);
  return [{ ...main, x: (W - w) / 2, y: (H - h) / 2, w, h, ...(l.amount ? { focus: l.focus === "auto" ? undefined : l.focus } : { whole: true }) }];
}

/** The part of the source a panel shows: window size in source pixels, its path, and the zoom already contained in it. */
function windowOf(c: VideoContext, clip: Clip, p: Panel) {
  const region = p.crop ?? { x: 0, y: 0, w: 1, h: 1 }, still = p.zoom ? Math.min(p.zoom.from, p.zoom.to) : 1;
  const fit = Math.min(region.w * p.src.width / p.w, region.h * p.src.height / p.h) / still;
  const cw = Math.min(p.src.width, even(p.w * fit)), ch = Math.min(p.src.height, even(p.h * fit));
  // A given region is centred; otherwise the window follows the face inside the whole frame.
  const fixed = p.focus ?? (p.crop && { x: region.x + region.w / 2, y: region.y + region.h / 2 }), track = fixed ? undefined : c.faces.get(p.src.id);
  const keys: CameraKey[] = fixed ? [{ t: 0, move: 0, ...fixed }] : cameraPath(track, p.from, p.from + clip.out - clip.in, cw / p.src.width, ch / p.src.height);
  return { cw, ch, still, keys, track };
}
const topLeft = (v: number, size: number, window: number) => Math.min(size - window, Math.max(0, v * size - window / 2));

/** Draws a panel at its size from a source's frames; `at` is the source time of the segment's first frame. */
function cover(g: Graph, span: Span, p: Panel, label: string, at: number): string {
  const { speed } = span.clip, { src, w, h } = p, { cw, ch, still, keys, track } = windowOf(g.c, span.clip, p);
  // Whether the camera moves inside this segment decides if a sharp, cheap static crop is enough.
  const end = at + g.frames / g.c.rate * speed;
  const now = keys.filter((k) => k.t <= at).at(-1) ?? keys[0]!;
  const settled = keys.every((k) => k === now || k.t >= end || k.t + k.move <= at) && now.t + now.move <= at + 1e-6;
  let out: string;
  if (settled || keys.length === 1) out = g.one(label, `crop=${cw}:${ch}:${Math.floor(topLeft(now.x, src.width, cw))}:${Math.floor(topLeft(now.y, src.height, ch))},${scaleTo(src, w, h)}`);
  else {
    const sw = even(src.width * w / cw), sh = even(src.height * h / ch), local = (t: number) => (t - at) / speed;
    const x = cameraExpression(keys, "x", local, speed, (v) => topLeft(v, sw, w)), y = cameraExpression(keys, "y", local, speed, (v) => topLeft(v, sh, h));
    out = g.one(label, `${scaleTo(src, sw, sh)},crop=${w}:${h}:x='${x}':y='${y}'`);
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

/** The main picture of one clip for this segment. After the clip's own end it keeps running, for transitions. */
function clipPicture(g: Graph, span: Span): string {
  const { clip } = span, { width: W, height: H, rate, fps, background } = g.c, view = clipView(g.c.sources, clip), views = panels(g.c, clip);
  if (!view) return g.add([], `color=${background}:s=${W}x${H}:r=${fps}:d=${n4(g.frames / rate + 1)},format=yuv420p,trim=end_frame=${g.frames},settb=1/90000`)[0]!;
  // Source time passed since the clip began.
  const layout = view.layout, src = views[0]!.src, gone = outputToSource(span, g.start / rate) - clip.in, time = (p: Panel) => Math.max(0, p.from + gone);
  const main = g.play(src, time(views[0]!), clip.speed);
  if (layout.type !== "fit") {
    const drawn = views.map((p, i) => cover(g, span, p, i ? g.play(p.src, time(p), clip.speed) : main, time(p)));
    if (layout.type === "fill") return drawn[0]!;
    if (layout.type === "split") return g.add(drawn, H >= W ? "vstack" : "hstack")[0]!;
    const { x, y, w, h } = views[1]!, r = layout.radius * Math.min(w, h);
    let b = drawn[1]!;
    if (r > 0) {
      const mask = g.add([], `color=white:s=${w}x${h}:r=1:d=1,format=gray,geq=lum='255*clip(${n4(r)}+0.5-hypot(max(0,abs(X+0.5-${w / 2})-${n4(w / 2 - r)}),max(0,abs(Y+0.5-${h / 2})-${n4(h / 2 - r)})),0,1)',loop=-1:1,fps=${g.c.fps},settb=1/90000`)[0]!;
      b = g.add([b, mask], "alphamerge")[0]!;
    }
    return g.add([drawn[0]!, b], `overlay=${x}:${y}:shortest=1`)[0]!;
  }
  const { w, h, whole } = views[0]!;
  // Cropped part of the way, it is framed like any other panel: following the face, with the zoom inside it.
  const drawn = (from: string) => whole ? g.one(from, scaleTo(src, w, h)) : cover(g, span, views[0]!, from, time(views[0]!));
  let out: string;
  if (w === W && h === H) out = drawn(main);
  else if (layout.background === "style") out = g.one(drawn(main), `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${background}`);
  else {
    const [a, b] = g.add([main], "split", 2) as [string, string], sw = even(W / 8), sh = even(H / 8), k = Math.max(sw / src.width, sh / src.height);
    const back = g.one(b, `${scaleTo(src, even(src.width * k + 1), even(src.height * k + 1))},crop=${sw}:${sh},gblur=sigma=${n4(Math.min(W, H) / 135)},scale=${W}:${H}:flags=bilinear,eq=brightness=-0.12:saturation=1.1`);
    out = g.add([back, drawn(a)], "overlay=(W-w)/2:(H-h)/2:shortest=1")[0]!;
  }
  const z = clip.zoom;
  if (!z || !whole) return out;
  const total = span.endFrame - span.startFrame, p = `clip((on+${g.start - span.startFrame})/${Math.max(1, total - 1)},0,1)`;
  return g.one(out, zoomFilter(`(${z.from}+${n4(z.to - z.from)}*${ease(z.ease, p, total / rate)})`, 0.5, 0.5));
}

const TRANSITIONS = { fade: "fade", slide: "slideleft", wipe: "smoothleft", zoom: "fade", flash: "fadewhite" } as const;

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
  const input = g.input(["-protocol_whitelist", "file", "-format_whitelist", "concat,image2,png_pipe,jpeg_pipe", "-f", "concat", "-safe", "0", "-i", `LIST${g.lists.length}`]);
  g.lists.push({ dir: c.dir, text: lines.join("\n") });
  // Early by the same quarter frame as onFrames; here one picture can last many frames, so durations carry the time.
  const v = g.one(`${input}:v:0`, `settb=1/90000,setpts=PTS+${n4((first - g.start - 0.25) / g.c.rate)}/TB,scale=${cw}:${ch}${lastFile.endsWith(".jpg") ? ":in_color_matrix=bt601:in_range=pc" : ""}:out_color_matrix=bt709:out_range=tv,format=yuva420p`);
  return g.add([base, v], `overlay=${cx}:${cy}:eof_action=repeat:enable='${merged.map(([a, b]) => `between(n,${a},${b})`).join("+")}'`)[0]!;
}

/** The complete filter graph for output frames [startFrame, endFrame) of a segment. */
export function segmentGraph(c: VideoContext, s: Segment): SegmentGraph {
  const g = new Graph(c, s);
  let v = clipPicture(g, s.span);
  if (s.from) {
    const total = Math.max(1, Math.round(s.span.clip.transitionIn!.duration * c.rate));
    const a = s.from === "black" ? g.add([], `color=black:s=${c.width}x${c.height}:r=${c.fps}:d=${n4(g.frames / c.rate + 1)},format=yuv420p,trim=end_frame=${g.frames},settb=1/90000`)[0]! : clipPicture(g, s.from);
    let before = a;
    if (s.span.clip.transitionIn!.type === "zoom") {
      // Both pictures push forward while they cross; ffmpeg's own zoom passes through a flat single-colour frame.
      const p = `(on/${Math.max(1, g.frames - 1)})`;
      before = g.one(a, zoomFilter(`(1+0.6*${p}*${p})`, 0.5, 0.5));
      v = g.one(v, zoomFilter(`(1+0.35*pow(1-${p},2))`, 0.5, 0.5));
    }
    v = g.add([before, v], `xfade=transition=${TRANSITIONS[s.span.clip.transitionIn!.type]}:duration=${n4(Math.min(total, g.frames) / c.rate)}:offset=0`)[0]!;
  }
  for (const l of c.layers) {
    if (l.startFrame >= s.endFrame || l.endFrame <= s.startFrame) continue;
    v = l.kind === "media" ? mediaLayer(g, v, l) : sceneLayer(g, v, l);
  }
  return g.finish(v);
}
