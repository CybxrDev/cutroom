import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Rect, Timeline } from "../core/schema.ts";
import { STAGE_DIR, inside } from "./library.ts";
import type { FormatInfo, Scene, Style } from "./library.ts";

export const RUNTIME_SOURCE = await readFile(join(import.meta.dirname, "runtime.js"), "utf8");

export type SceneFormat = { width: number; height: number; fps: number; safe: { top: number; right: number; bottom: number; left: number } };
export type SceneInput = { props: Record<string, unknown>; style: Omit<Style, "fontFiles" | "hash">; format: SceneFormat; duration: number } & Surroundings;
/** What else is on screen while the scene is up, as Rects of the frame (0..1). */
export type Surroundings = { face: Rect | null; captions: Rect | null; speech?: SpokenWord[]; /** Nothing lies under the scene but the backdrop, so it should fill the frame. */ whole?: boolean };
/** A word heard while the scene is up, in seconds from the start of the scene. */
export type SpokenWord = { text: string; start: number; end: number };

/** Sizes and safe areas in pixels. Without a named format, platform-like margins are chosen from the shape. */
export function sceneFormat(f: Timeline["format"], info?: FormatInfo): SceneFormat {
  const safe = info?.safe ?? (f.height > f.width ? { top: 0.13, right: 0.11, bottom: 0.21, left: 0.06 } : { top: 0.05, right: 0.05, bottom: 0.07, left: 0.05 });
  return { width: f.width, height: f.height, fps: f.fps, safe: { top: Math.round(safe.top * f.height), bottom: Math.round(safe.bottom * f.height), left: Math.round(safe.left * f.width), right: Math.round(safe.right * f.width) } };
}
export const sceneInput = (style: Style, format: SceneFormat, props: Record<string, unknown>, duration: number, around: Surroundings = { face: null, captions: null }): SceneInput => {
  const { fontFiles: _files, hash: _hash, ...plain } = style;
  return { props, style: plain, format, duration, ...around };
};

/** The middle of captions in the upper position, from the top. The presets use --upper, which is the same line. */
const UPPER = { tall: .27, wide: .17 };
/** The area captions take: two lines, or one in wide frames. An estimate: presets differ. */
export function captionBand(style: Style, f: SceneFormat, position: Timeline["captions"]["position"]): Rect {
  const tall = f.height > f.width, h = style.caption.size * (tall ? 2.5 : 1.4) * Math.min(f.width, f.height) / 1080, side = Math.max(f.safe.left, f.safe.right);
  const y = position === "top" ? f.safe.top : position === "upper" ? f.height * UPPER[tall ? "tall" : "wide"] - h / 2 : position === "middle" ? (f.height - h) / 2 : f.height - f.safe.bottom - h - 40 * Math.min(f.width, f.height) / 1080;
  return { x: side / f.width, y: y / f.height, w: 1 - 2 * side / f.width, h: h / f.height };
}

const css = (v: string) => v.replace(/[<>{};\\]/g, "");
/** The scene's index.html with fonts, style variables and the runtime added. Serve it at /scene/ beside sceneAsset(). */
export async function scenePage(scene: Scene, input: SceneInput): Promise<string> {
  const { style, format, duration } = input;
  const unit = Math.min(format.width, format.height) / 1080;
  const vars: Record<string, string> = {
    u: `${unit}px`, w: `${format.width}px`, h: `${format.height}px`, upper: `${format.height * UPPER[format.height > format.width ? "tall" : "wide"]}px`, duration: `${duration}s`, pace: String(style.motion.pace),
    ease: style.motion.ease, pop: style.motion.pop, radius: `${style.radius * unit}px`,
    ...Object.fromEntries(Object.entries(format.safe).map(([k, v]) => [`safe-${k}`, `${v}px`])),
    ...Object.fromEntries(Object.entries(style.colors).map(([k, v]) => [`color-${k}`, v])),
    ...Object.fromEntries(Object.entries(style.fonts).flatMap(([k, f]) => [[`font-${k}`, `"${f.family.replace(/"/g, "")}", system-ui, sans-serif`], [`weight-${k}`, String(f.weight)]])),
  };
  const faces = [...new Map(Object.values(style.fonts).filter((f) => f.file).map((f) => [f.file!, f.family]))]
    .map(([file, family]) => `@font-face{font-family:"${css(family).replace(/"/g, "")}";src:url("/fonts/${encodeURIComponent(file)}");font-weight:100 900}`).join("");
  const head = `<!doctype html><meta charset="utf-8"><style>${faces}
:root{${Object.entries(vars).map(([k, v]) => `--${css(k)}:${css(v)}`).join(";")}}
html,body{margin:0;width:var(--w);height:var(--h);overflow:hidden;background:transparent;color:var(--color-text);font-family:var(--font-body);font-weight:var(--weight-body)}
*,*::before,*::after{box-sizing:border-box;transition:none!important}.measured,.measured *{animation:none!important}</style><script>${RUNTIME_SOURCE}</script>`;
  const page = await inside(scene.dir, "index.html");
  if (!page) throw new Error(`Scene "${scene.id}" has no index.html of its own.`);
  // Inside the page the 3D files have names of their own; the browser finds them here, not on the network.
  const names = scene.stage ? `<script type="importmap">{"imports":{"three":"/three/vendor/three.module.js","stage":"/three/stage.js"}}</script>` : "";
  return head + names + (await readFile(page, "utf8")).replace(/^\s*<!doctype[^>]*>/i, "");
}

const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
};
export type Asset = { body: Buffer; type: string };
/** Resolves /scene/<file>, /fonts/<file>, /media/<id> and, for 3D scenes, /three/<file>. Undefined for everything else, including paths that leave the scene folder. */
export async function sceneAsset(path: string, scene: Scene, style: Style, images: Record<string, string>): Promise<Asset | undefined> {
  let name: string;
  try { name = decodeURIComponent(path); } catch { return undefined; }
  let file: string | undefined;
  if (name.startsWith("/fonts/")) file = Object.hasOwn(style.fontFiles, name.slice(7)) ? style.fontFiles[name.slice(7)] : undefined;
  else if (name.startsWith("/media/")) file = Object.hasOwn(images, name.slice(7)) ? images[name.slice(7)] : undefined;
  else if (name.startsWith("/scene/")) file = await inside(scene.dir, name.slice(7));
  else if (scene.stage && /^\/three\/[\w/.]+\.js$/.test(name)) file = await inside(STAGE_DIR, name.slice(7));
  if (!file) return undefined;
  const type = TYPES[extname(file).toLowerCase()];
  const body = type ? await readFile(file).catch(() => undefined) : undefined;
  return body && type ? { body, type } : undefined;
}
