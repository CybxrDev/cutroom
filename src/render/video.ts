import type { FaceTrack } from "../analyze/types.ts";
import type { Clip, Overlay, Rect, Timeline } from "../core/schema.ts";
import { outputToSource } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import type { Captured } from "./capture.ts";
import type { Source } from "./probe.ts";
import { cameraExpression, cameraPath } from "./reframe.ts";

type MediaOverlay = Extract<Overlay, { type: "media" }>;
/** Something drawn over the main picture. Frames are output frames, end exclusive. */
export type Layer = { layer: number; startFrame: number; endFrame: number } & ({ kind: "media"; overlay: MediaOverlay } | { kind: "scene"; captured: Captured });
export type Segment = { startFrame: number; endFrame: number; span: Span; from?: Span | "black" };
export type VideoContext = { timeline: Timeline; width: number; height: number; fps: string; rate: number; background: string; sources: Map<string, Source>; faces: Map<string, FaceTrack>; layers: Layer[] };
/** lists: concat scripts to write beside the segment, referred to as LIST0, LIST1... in args. */
export type SegmentGraph = { inputs: string[]; filter: string; lists: { dir: string; text: string }[]; files: string[] };

const MAX_SEGMENT_SECONDS = 8, ENTER = 0.28;
const n4 = (v: number) => String(+v.toFixed(5));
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

class Graph {
  inputs: string[] = []; files: string[] = []; lists: SegmentGraph["lists"] = [];
  private chains: string[] = []; private labels = 0; private inputCount = 0;
  private shared = new Map<string, { label: string; users: string[] }>();
  readonly c: VideoContext; readonly start: number; readonly frames: number;
  constructor(c: VideoContext, s: { startFrame: number; endFrame: number }) { this.c = c; this.start = s.startFrame; this.frames = s.endFrame - s.startFrame; }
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
      if (src.kind === "image" && !src.loops) label = `${this.input(["-loop", "1", "-framerate", fps, "-t", n4(this.frames / rate + 1), "-i", src.path])}:v:0`;
      else {
        const from = loop && src.duration ? at % src.duration : Math.min(at, Math.max(0, src.duration - 0.1));
        const pre = Math.min(from, 0.5), wraps = loop && from + this.frames / rate * speed > src.duration - 0.05;
        // The hardware decoder is nearly twice as fast for 4K and slower for 1080p; ffmpeg falls back by itself if it cannot be used.
        const decode = process.platform === "darwin" && src.kind === "video" && src.width * src.height > 3e6 ? ["-hwaccel", "videotoolbox"] : [];
        if (wraps) label = this.one(`${this.input([...decode, "-stream_loop", "-1", "-t", n4(from + this.frames / rate * speed + 1), "-i", src.path])}:v:0`, `trim=start=${n4(from)},setpts=PTS+${n4(pre - from)}/TB`);
        else label = `${this.input([...decode, "-ss", from - pre ? (from - pre).toFixed(6) : "0", "-t", n4(pre + this.frames / rate * speed + 1), "-i", src.path])}:v:0`;
        // Sample and hold: the 4ms allowance absorbs timestamps rounded to milliseconds.
        label = this.one(label, `setpts=(PTS-${(pre + 0.004).toFixed(6)}/TB)/${speed},fps=${fps}:round=up:start_time=0`);
      }
      label = this.one(label, `tpad=stop=${this.frames}:stop_mode=clone,trim=end_frame=${this.frames},setpts=N/(${fps})/TB,settb=1/90000,setsar=1`);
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
    return { inputs: this.inputs, filter: this.chains.join(";"), lists: this.lists, files: this.files };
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
/** Smooth sub-pixel zoom: z is an expression in the frame number `on`, and fx, fy the point that stays put. */
const zoomFilter = (z: string, fx: number, fy: number) => {
  const k = `(1-1/(${z}))`, l = `W*${n4(fx)}*${k}`, t = `H*${n4(fy)}*${k}`, r = `W-W*${n4(1 - fx)}*${k}`, b = `H-H*${n4(1 - fy)}*${k}`;
  return `perspective=x0='${l}':y0='${t}':x1='${r}':y1='${t}':x2='${l}':y2='${b}':x3='${r}':y3='${b}':interpolation=linear:sense=source:eval=frame`;
};

/** Fills w by h from a region of a source, following a face unless a point or region is given. */
function cover(g: Graph, span: Span, src: Source, label: string, at: number, w: number, h: number, o: { crop?: Rect; focus?: { x: number; y: number }; zoom?: Clip["zoom"] }): string {
  const { speed } = span.clip, region = o.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const rw = region.w * src.width, rh = region.h * src.height;
  const still = o.zoom ? Math.min(o.zoom.from, o.zoom.to) : 1;
  const fit = Math.min(rw / w, rh / h) / still;
  const cw = Math.min(src.width, even(w * fit)), ch = Math.min(src.height, even(h * fit));
  // A given region is centred; otherwise the window follows the face inside the whole frame.
  const track = o.crop || o.focus ? undefined : g.c.faces.get(src.id);
  const sourceEnd = at + (span.clip.out - span.clip.in);
  const keys = o.focus ? [{ t: 0, move: 0, ...o.focus }] : o.crop ? [{ t: 0, move: 0, x: region.x + region.w / 2, y: region.y + region.h / 2 }] : cameraPath(track, span.clip.in, Math.max(span.clip.out, sourceEnd - at + span.clip.in), cw / src.width, ch / src.height);
  // Whether the camera moves inside this segment decides if a sharp, cheap static crop is enough.
  const end = at + g.frames / g.c.rate * speed;
  const now = keys.filter((k) => k.t <= at).at(-1) ?? keys[0]!;
  const settled = keys.every((k) => k === now || k.t >= end || k.t + k.move <= at) && now.t + now.move <= at + 1e-6;
  const pos = (axis: "x" | "y", size: number, window: number) => (v: number) => Math.min(size - window, Math.max(0, v * size - window / 2));
  let out: string;
  if (settled || keys.length === 1) out = g.one(label, `crop=${cw}:${ch}:${Math.floor(pos("x", src.width, cw)(now.x))}:${Math.floor(pos("y", src.height, ch)(now.y))},${scaleTo(src, w, h)}`);
  else {
    const sw = even(src.width * w / cw), sh = even(src.height * h / ch), local = (t: number) => (t - at) / speed;
    const x = cameraExpression(keys, "x", local, speed, pos("x", sw, w)), y = cameraExpression(keys, "y", local, speed, pos("y", sh, h));
    out = g.one(label, `${scaleTo(src, sw, sh)},crop=${w}:${h}:x='${x}':y='${y}'`);
  }
  const z = o.zoom;
  if (!z || z.from === z.to) return out;
  const total = span.endFrame - span.startFrame, p = `clip((on+${g.start - span.startFrame})/${Math.max(1, total - 1)},0,1)`;
  const amount = `(${n4(z.from / still)}+${n4((z.to - z.from) / still)}*${ease(z.ease, p, total / g.c.rate)})`;
  const face = track ? { x: Math.min(1, Math.max(0, 0.5 + (now.x * src.width - (pos("x", src.width, cw)(now.x) + cw / 2)) / cw)), y: 0.42 } : { x: 0.5, y: 0.5 };
  return g.one(out, zoomFilter(amount, face.x, face.y));
}

const source = (c: VideoContext, id: string) => { const s = c.sources.get(id); if (!s) throw new Error(`Media "${id}" was not loaded.`); return s; };

/** The main picture of one clip for this segment. After the clip's own end it keeps running, for transitions. */
function clipPicture(g: Graph, span: Span): string {
  const { clip } = span, { width: W, height: H, rate, background } = g.c, layout = clip.layout, src = source(g.c, clip.mediaId);
  const at = Math.max(0, outputToSource(span, g.start / rate));
  const main = g.play(src, at, clip.speed);
  const second = () => {
    const id = clip.secondary?.mediaId ?? clip.mediaId, s = source(g.c, id);
    const t = (clip.secondary?.in ?? clip.in) + (at - clip.in);
    return { src: s, at: t, label: g.play(s, Math.max(0, t), clip.speed) };
  };
  if (layout.type === "fill") return cover(g, span, src, main, at, W, H, { zoom: clip.zoom, focus: layout.focus === "auto" ? undefined : layout.focus });
  if (layout.type === "split") {
    const s = second(), tall = H >= W, first = even((tall ? H : W) * layout.ratio), rest = (tall ? H : W) - first;
    const a = cover(g, span, src, main, at, tall ? W : first, tall ? first : H, { crop: layout.primaryCrop, zoom: clip.zoom });
    const b = cover(g, span, s.src, s.label, s.at, tall ? W : rest, tall ? rest : H, { crop: layout.secondaryCrop });
    return g.add([a, b], tall ? "vstack" : "hstack")[0]!;
  }
  if (layout.type === "pip") {
    const s = second(), w = Math.min(W, even(layout.rect.w * W)), h = Math.min(H, even(layout.rect.h * H)), r = layout.radius * Math.min(w, h);
    const a = cover(g, span, src, main, at, W, H, { crop: layout.primaryCrop, zoom: clip.zoom });
    let b = cover(g, span, s.src, s.label, s.at, w, h, { crop: layout.secondaryCrop });
    if (r > 0) {
      const mask = g.add([], `color=white:s=${w}x${h}:r=1:d=1,format=gray,geq=lum='255*clip(${n4(r)}+0.5-hypot(max(0,abs(X+0.5-${w / 2})-${n4(w / 2 - r)}),max(0,abs(Y+0.5-${h / 2})-${n4(h / 2 - r)})),0,1)',loop=-1:1,fps=${g.c.fps},settb=1/90000`)[0]!;
      b = g.add([b, mask], "alphamerge")[0]!;
    }
    return g.add([a, b], `overlay=${even(layout.rect.x * W + 1) - 2 || 0}:${even(layout.rect.y * H + 1) - 2 || 0}:shortest=1`)[0]!;
  }
  const s = Math.min(W / src.width, H / src.height), w = Math.min(W, even(src.width * s)), h = Math.min(H, even(src.height * s));
  let out: string;
  if (w === W && h === H) out = g.one(main, scaleTo(src, W, H));
  else if (layout.background === "style") out = g.one(main, `${scaleTo(src, w, h)},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${background}`);
  else {
    const [a, b] = g.add([main], "split", 2) as [string, string], sw = even(W / 8), sh = even(H / 8), k = Math.max(sw / src.width, sh / src.height);
    const back = g.one(b, `${scaleTo(src, even(src.width * k + 1), even(src.height * k + 1))},crop=${sw}:${sh},gblur=sigma=${n4(Math.min(W, H) / 135)},scale=${W}:${H}:flags=bilinear,eq=brightness=-0.12:saturation=1.1`);
    out = g.add([back, g.one(a, scaleTo(src, w, h))], "overlay=(W-w)/2:(H-h)/2:shortest=1")[0]!;
  }
  const z = clip.zoom;
  if (!z) return out;
  const total = span.endFrame - span.startFrame, p = `clip((on+${g.start - span.startFrame})/${Math.max(1, total - 1)},0,1)`;
  return g.one(out, zoomFilter(`(${z.from}+${n4(z.to - z.from)}*${ease(z.ease, p, total / rate)})`, 0.5, 0.5));
}

const TRANSITIONS = { fade: "fade", slide: "slideleft", wipe: "smoothleft", zoom: "zoomin", flash: "fadewhite" } as const;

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
  v = g.one(v, [local, ...fade, `setpts=PTS-${n4(off)}/TB`].join(","));
  const back = (p: string) => `(1+2.2*pow(${p}-1,3)+1.2*pow(${p}-1,2))`;
  if (usesIn("pop") || usesOut("pop")) {
    const s = `(${usesIn("pop") ? `(0.6+0.4*${back(entering(off))})` : "1"}*${usesOut("pop") ? `(0.6+0.4*${leaving(off)})` : "1"})`;
    v = g.one(v, `scale=w='max(2,2*round(iw*${s}/2))':h='max(2,2*round(ih*${s}/2))':eval=frame:flags=bilinear`);
  }
  const rise = (p: string) => `(H-${n4(y)})*pow(1-${p},3)`, main = off - delay / rate;
  const slide = [...(usesIn("slide") ? [rise(entering(main))] : []), ...(usesOut("slide") ? [rise(leaving(main))] : [])];
  v = g.one(v, `setpts=PTS+${delay}/(${fps})/TB,settb=1/90000`);
  return g.add([base, v], `overlay=x='${n4(x + w / 2)}-w/2':y='${[`${n4(y + h / 2)}-h/2`, ...slide].join("+")}':eof_action=pass:enable='between(n,${delay},${delay + count - 1})'`)[0]!;
}

function sceneLayer(g: Graph, base: string, l: Layer & { kind: "scene" }): string {
  const { captured: c } = l, first = Math.max(g.start, l.startFrame), last = Math.min(g.start + g.frames, l.endFrame);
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
    lines.push(`file ${file}`, `duration ${(r.frames / g.c.rate).toFixed(6)}`);
    lastFile = file; shown += r.frames;
  }
  if (!lastFile) return base;
  lines.push(`file ${lastFile}`);
  // Neighbouring runs merge so the expression stays short.
  const merged: [number, number][] = [];
  for (const m of on.map((s) => s.match(/\d+/g)!.map(Number) as [number, number])) { const p = merged.at(-1); if (p && p[1] + 1 === m[0]) p[1] = m[1]; else merged.push([...m]); }
  const input = g.input(["-f", "concat", "-safe", "0", "-i", `LIST${g.lists.length}`]);
  g.lists.push({ dir: c.dir, text: lines.join("\n") });
  // 2ms early, so rounded durations can never show a picture one frame late.
  const v = g.one(`${input}:v:0`, `settb=1/90000,setpts=PTS+${n4((first - g.start) / g.c.rate - 0.002)}/TB,scale=${c.w}:${c.h}:out_color_matrix=bt709:out_range=tv,format=yuva420p`);
  return g.add([base, v], `overlay=${c.x}:${c.y}:eof_action=repeat:enable='${merged.map(([a, b]) => `between(n,${a},${b})`).join("+")}'`)[0]!;
}

/** The complete filter graph for output frames [startFrame, endFrame) of a segment. */
export function segmentGraph(c: VideoContext, s: Segment): SegmentGraph {
  const g = new Graph(c, s);
  let v = clipPicture(g, s.span);
  if (s.from) {
    const total = Math.max(1, Math.round(s.span.clip.transitionIn!.duration * c.rate));
    const a = s.from === "black" ? g.add([], `color=black:s=${c.width}x${c.height}:r=${c.fps}:d=${n4(g.frames / c.rate + 1)},format=yuv420p,trim=end_frame=${g.frames},settb=1/90000`)[0]! : clipPicture(g, s.from);
    v = g.add([a, v], `xfade=transition=${TRANSITIONS[s.span.clip.transitionIn!.type]}:duration=${n4(Math.min(total, g.frames) / c.rate)}:offset=0`)[0]!;
  }
  for (const l of c.layers) {
    if (l.startFrame >= s.endFrame || l.endFrame <= s.startFrame) continue;
    v = l.kind === "media" ? mediaLayer(g, v, l) : sceneLayer(g, v, l);
  }
  return g.finish(v);
}
