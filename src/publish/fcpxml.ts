import { pathToFileURL } from "node:url";

/** Final Cut Pro XML 1.10: the version whose DTD Apple publishes in its developer documentation. */
export const VERSION = "1.10";

/** An exact number of seconds, as FCPXML writes them. */
export type Time = { n: bigint; d: bigint };
const gcd = (a: bigint, b: bigint): bigint => (b ? gcd(b, a % b) : a < 0n ? -a : a);
export const time = (n: bigint | number, d: bigint | number = 1n): Time => { const N = BigInt(n), D = BigInt(d), g = gcd(N, D) || 1n; return { n: N / g, d: D / g }; };
export const add = (a: Time, b: Time) => time(a.n * b.d + b.n * a.d, a.d * b.d);
export const times = (a: Time, b: Time) => time(a.n * b.n, a.d * b.d);
export const over = (a: Time, b: Time) => time(a.n * b.d, a.d * b.n);
export const seconds = (t: Time) => Number(t.n) / Number(t.d);
export const write = (t: Time) => (t.d === 1n ? `${t.n}s` : `${t.n}/${t.d}s`);
/** Whole frames nearest to a time in seconds. */
export const nearest = (s: number, frame: Time) => Math.round(s / seconds(frame));
/** The length of one frame. NTSC rates are written as people write them: 23.976, 29.97, 59.94. */
export function frameLength(fps: number): Time {
  const whole = Math.round(fps * 1.001);
  return !Number.isInteger(fps) && Math.abs(whole / 1.001 - fps) < 0.005 ? time(1001, whole * 1000) : time(1000, Math.round(fps * 1000));
}
/** A decimal, such as a speed of 1.25, without rounding error. */
export const decimal = (v: number) => time(Math.round(v * 1e6), 1_000_000);

export type Node = { tag: string; attrs: Record<string, string | number | undefined>; children: Node[] };
export const node = (tag: string, attrs: Node["attrs"] = {}, children: (Node | undefined | false)[] = []): Node => ({ tag, attrs, children: children.filter((c) => !!c) });
// XML 1.0 has no way to write other control characters or half a surrogate pair.
const text = (v: string | number) => String(v).toWellFormed().replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\t\n\r]/g, " ");
const print = (x: Node, depth: number): string => {
  const pad = "    ".repeat(depth), open = `${pad}<${x.tag}${Object.entries(x.attrs).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${text(v!)}"`).join("")}`;
  return x.children.length ? `${open}>\n${x.children.map((c) => print(c, depth + 1)).join("")}${pad}</${x.tag}>\n` : `${open}/>\n`;
};
export const document = (root: Node) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n${print(root, 0)}`;
/** Spaces, non-Latin letters and signs such as # and % are escaped, as a file URL needs. */
export const fileUrl = (path: string) => pathToFileURL(path).href;

/** The order Apple's DTD asks for inside a clip. */
const ORDER = ["note", "conform-rate", "timeMap", "adjust-crop", "adjust-conform", "adjust-transform", "adjust-blend", "adjust-volume", "@items", "@markers", "audio-channel-source"];
const rank = (tag: string) => { const i = ORDER.indexOf(/^(asset-clip|video|gap)$/.test(tag) ? "@items" : /marker$/.test(tag) ? "@markers" : tag); if (i < 0) throw new Error(`Internal error: no place for <${tag}>.`); return i; };
export const inOrder = (children: Node[]) => children.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c.tag) - rank(b.c.tag) || a.i - b.i).map((x) => x.c);

const number = (v: number, places = 4) => String(+v.toFixed(places) || 0);
export const decibels = (gain: number) => (gain <= 0.0001 ? "-96dB" : `${number(20 * Math.log10(gain), 2)}dB`);
/** Values at moments of the clip's own time. */
export type Key = { at: Time; value: string };
/** An attribute that holds one value, or moves between keyframes. */
export function animated(name: string, keys: Key[], extra: Node[] = []): { value: string; param?: Node } {
  const useful = keys.filter((k, i) => !(i > 0 && i < keys.length - 1 && k.value === keys[i - 1]!.value && k.value === keys[i + 1]!.value)), still = useful.every((k) => k.value === useful[0]!.value);
  const value = useful[0]!.value;
  if (still && !extra.length) return { value };
  return { value, param: node("param", { name, value }, [...extra, !still && node("keyframeAnimation", {}, useful.map((k) => node("keyframe", { time: write(k.at), value: k.value, curve: "linear" })))]) };
}
export type Pose = { at: Time; x: number; y: number; scale: number; opacity: number };
/** x and y: percent of the project's height, to the right and up. scale: of the picture as it is when fitted into the frame. */
export function pose(keys: Pose[]): Node[] {
  const position = animated("position", keys.map((k) => ({ at: k.at, value: `${number(k.x)} ${number(k.y)}` }))), scale = animated("scale", keys.map((k) => ({ at: k.at, value: `${number(k.scale)} ${number(k.scale)}` }))), blend = animated("amount", keys.map((k) => ({ at: k.at, value: number(k.opacity) })));
  return [
    ...(position.value === "0 0" && scale.value === "1 1" && !position.param && !scale.param ? [] : [node("adjust-transform", { position: position.value, scale: scale.value }, [position.param, scale.param])]),
    ...(blend.value === "1" && !blend.param ? [] : [node("adjust-blend", { amount: blend.value }, [blend.param])]),
  ];
}
export function volume(gain: number, keys: { at: Time; gain: number }[] = [], fade?: { in?: Time | undefined; out?: Time | undefined }): Node[] {
  const extra = [...(fade?.in ? [node("fadeIn", { type: "easeIn", duration: write(fade.in) })] : []), ...(fade?.out ? [node("fadeOut", { type: "easeOut", duration: write(fade.out) })] : [])];
  const a = animated("amount", keys.length ? keys.map((k) => ({ at: k.at, value: decibels(k.gain * gain) })) : [{ at: time(0), value: decibels(gain) }], extra);
  return a.value === "0dB" && !a.param ? [] : [node("adjust-volume", { amount: a.value }, [a.param])];
}
