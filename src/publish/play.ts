// Reads an FCPXML file back by Apple's published rules and works out what it shows. The tests and verify.ts compare that with the renderer.
import { fileURLToPath } from "node:url";
import { SAFE_INPUT, FFMPEG, run } from "../core/ffmpeg.ts";

export type Element = { tag: string; attrs: Record<string, string>; children: Element[]; parent?: Element };
const plain = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
export function parse(xml: string): Element {
  const root: Element = { tag: "", attrs: {}, children: [] }; let at = root;
  for (const m of xml.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g)) {
    if (m[1]) { at = at.parent!; continue; }
    const e: Element = { tag: m[2]!, attrs: Object.fromEntries([...m[3]!.matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1]!, plain(a[2]!)])), children: [], parent: at };
    at.children.push(e); if (!m[4]) at = e;
  }
  return root.children[0]!;
}
export const all = (e: Element, tag: string): Element[] => e.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...all(c, tag)]);
export const sec = (s: string | undefined) => { const m = /^(-?\d+)(?:\/(\d+))?s$/.exec(s ?? "0s"); if (!m) throw new Error(`Not a time: ${s}`); return +m[1]! / +(m[2] ?? 1); };
const child = (e: Element, tag: string) => e.children.find((c) => c.tag === tag);
export type Playing = { element: Element; asset?: Element; /** When it is on screen, in the project's time. */ start: number; end: number; lane: number; /** Its own time for a moment of the project. */ local: (t: number) => number; /** The place in the file for a moment of the project. */ source: (t: number) => number };

/** Everything on the timeline, with absolute times. */
export function timeline(root: Element): Playing[] {
  const assets = new Map(all(root, "asset").map((a) => [a.attrs.id!, a])), out: Playing[] = [];
  const visit = (e: Element, start: number, lane: number) => {
    const from = sec(e.attrs.start), map = child(e, "timeMap")?.children.map((p) => [sec(p.attrs.time), sec(p.attrs.value)] as const), asset = assets.get(e.attrs.ref!), local = (t: number) => from + t - start;
    const source = (t: number) => { const l = local(t); if (!map) return l - sec(asset?.attrs.start); const [[t0, v0], [t1, v1]] = [map[0]!, map[1]!]; return v0 + (l - t0) * (v1 - v0) / (t1 - t0) - sec(asset?.attrs.start); };
    out.push({ element: e, ...(asset && { asset }), start, end: start + sec(e.attrs.duration), lane, local, source });
    for (const c of e.children) if (c.attrs.lane) visit(c, start + sec(c.attrs.offset) - from, +c.attrs.lane);
  };
  for (const c of all(root, "spine")[0]!.children) visit(c, sec(c.attrs.offset), 0);
  return out;
}
/** A parameter at a moment of the clip's own time: keyframes first, then the attribute. */
export function valueAt(adjust: Element | undefined, name: string, local: number, otherwise: string): number[] {
  const numbers = (s: string) => s.replace(/dB$/, "").split(" ").map(Number), keys = adjust?.children.find((p) => p.attrs.name === name) && all(adjust.children.find((p) => p.attrs.name === name)!, "keyframe").map((k) => ({ t: sec(k.attrs.time), v: numbers(k.attrs.value!) }));
  if (!keys?.length) return numbers(adjust?.attrs[name] ?? otherwise);
  const i = keys.findIndex((k) => k.t >= local);
  if (i <= 0) return i ? keys.at(-1)!.v : keys[0]!.v;
  const a = keys[i - 1]!, b = keys[i]!, p = (local - a.t) / (b.t - a.t);
  return a.v.map((v, j) => v + (b.v[j]! - v) * p);
}
/** One frame of the project as raw RGB, put together from the files the XML names. */
export async function frame(root: Element, t: number, w: number): Promise<{ data: Buffer; w: number; h: number }> {
  const format = all(root, "format").find((f) => f.attrs.id === all(root, "sequence")[0]!.attrs.format)!, W = +format.attrs.width!, H = +format.attrs.height!, h = Math.round(w * H / W / 2) * 2, k = w / W;
  const shown = timeline(root).filter((p) => p.asset?.attrs.hasVideo && p.element.attrs.srcEnable !== "audio" && t >= p.start - 1e-6 && t < p.end - 1e-6).sort((a, b) => a.lane - b.lane);
  const inputs: string[] = [], chains = [`color=black:s=${w}x${h}:d=1,format=rgba[b0]`];
  for (const [i, p] of shown.entries()) {
    const size = all(root, "format").find((f) => f.attrs.id === p.asset!.attrs.format)!, sw = +size.attrs.width!, sh = +size.attrs.height!, still = p.asset!.attrs.duration === "0s", local = p.local(t), move = child(p.element, "adjust-transform"), trim = child(child(p.element, "adjust-crop") ?? p.element, "trim-rect")?.attrs ?? {};
    const [x = 0, y = 0] = valueAt(move, "position", local, "0 0"), [scale = 1] = valueAt(move, "scale", local, "1 1"), [alpha = 1] = valueAt(child(p.element, "adjust-blend"), "amount", local, "1"), fit = Math.min(W / sw, H / sh) * scale * k, e = (side: string) => +(trim[side] ?? 0) / 100 * sh;
    inputs.push(...(still ? [] : ["-ss", Math.max(0, p.source(t) - 0.002).toFixed(4)]), ...SAFE_INPUT, "-i", fileURLToPath(child(p.asset!, "media-rep")!.attrs.src!));
    const cw = Math.max(1, sw - e("left") - e("right")), ch = Math.max(1, sh - e("top") - e("bottom")), pw = Math.max(1, Math.round(cw * fit)), ph = Math.max(1, Math.round(ch * fit));
    const px = w / 2 + x / 100 * H * k - sw * fit / 2 + e("left") * fit, py = h / 2 - y / 100 * H * k - sh * fit / 2 + e("top") * fit;
    chains.push(`[${i}:V:0]trim=end_frame=1,setpts=0,scale=${sw}:${sh},crop=${cw.toFixed(2)}:${ch.toFixed(2)}:${e("left").toFixed(2)}:${e("top").toFixed(2)},scale=${pw}:${ph},format=rgba,colorchannelmixer=aa=${alpha.toFixed(4)}[p${i}];[b${i}][p${i}]overlay=${Math.round(px)}:${Math.round(py)}:format=auto:eof_action=repeat[b${i + 1}]`);
  }
  const { stdout } = await run(FFMPEG, ["-v", "error", "-nostdin", ...inputs, "-filter_complex", `${chains.join(";")};[b${shown.length}]format=rgb24[out]`, "-map", "[out]", "-frames:v", "1", "-f", "rawvideo", "-"]);
  return { data: stdout, w, h };
}
export async function videoFrame(file: string, t: number, w: number, h: number): Promise<Buffer> {
  return (await run(FFMPEG, ["-v", "error", "-nostdin", "-ss", Math.max(0, t - 0.002).toFixed(4), "-i", file, "-frames:v", "1", "-vf", `scale=${w}:${h},format=rgb24`, "-f", "rawvideo", "-"])).stdout;
}
/** Mean difference of two pictures, 0 to 255. */
export const difference = (a: Buffer, b: Buffer) => { let n = 0; for (let i = 0; i < a.length; i++) n += Math.abs(a[i]! - b[i]!); return n / a.length; };
