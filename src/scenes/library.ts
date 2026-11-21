import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, realpath } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { z } from "zod";
import { libraryDirs } from "../core/paths.ts";
import type { LibraryKind } from "../core/paths.ts";

const PropSpec = z.object({
  type: z.enum(["text", "number", "boolean", "color", "choice", "list", "image", "skin", "model", "any"]).default("text"),
  default: z.unknown(), description: z.string().optional(), options: z.array(z.string()).optional(),
});
export const SceneInfo = z.strictObject({
  id: z.string(), description: z.string(), tags: z.array(z.string()).default([]),
  /** Seconds used when the caller has no better idea. */
  duration: z.number().positive().default(3),
  props: z.record(z.string(), PropSpec).default({}),
  /** "hide" drops captions while this scene is up: use it for full-screen scenes. */
  captions: z.enum(["show", "hide"]).default("show"),
  /** True for 3D scenes: the page may import "stage" and "three", and is drawn on the graphics processor. */
  stage: z.boolean().optional(),
  /** A full-frame scene that stands on the style's moving backdrop, also when it is laid over footage. It draws no background of its own. */
  backdrop: z.boolean().optional(),
  /** What the scene's sounds are. "part": the shot is made with them, as in typing. "accent": they only underline it, so the style's `sounds` decides how loud they are. */
  sounds: z.enum(["part", "accent"]).optional(),
});
const Font = z.object({
  family: z.string(), weight: z.number().default(400),
  /** File in styles/fonts/. Omit for a font already on this computer. */
  file: z.string().refine((f) => basename(f) === f, "file name only, inside styles/fonts/").optional(),
});
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "use #rrggbb");
export const StyleInfo = z.strictObject({
  id: z.string(), description: z.string().default(""),
  colors: z.object({ bg: color, surface: color, text: color, muted: color, accent: color, onAccent: color }).catchall(color),
  fonts: z.object({ heading: Font, body: Font, caption: Font }),
  radius: z.number().default(24),
  motion: z.object({
    ease: z.string().default("cubic-bezier(.2,.8,.2,1)"), pop: z.string().default("cubic-bezier(.34,1.56,.64,1)"),
    /** Multiplies the length of scene animations: below 1 is snappier. */
    pace: z.number().positive().default(1),
  }).prefault({}),
  caption: z.object({
    size: z.number().default(88), case: z.enum(["upper", "none"]).default("upper"),
    /** Colours for words by meaning: gains and money, losses and danger, names and brands. */
    tones: z.object({ good: color.default("#3ddc62"), bad: color.default("#ff4040"), name: color.default("#3fa2ff") }).prefault({}),
    /** Finds such words by itself: amounts, common words for loss, and names. For English. */
    meaning: z.boolean().default(false),
    color: color.default("#ffffff"), active: color.default("#ffdd33"), stroke: color.default("#000000"), strokeWidth: z.number().default(14),
  }).prefault({}),
  /** The moving picture behind scenes that have no footage under them, and behind fitted footage: a scene drawn as a loop of its own duration. */
  backdrop: z.object({ scene: z.string().default("backdrop"), props: z.record(z.string(), z.unknown()).default({}),
    /** Full-screen cards over footage show it too, and fitted footage sits on it instead of on a blurred copy of itself, unless the edit says otherwise. */
    everywhere: z.boolean().default(false) }).prefault({}),
  /** How loud the accents of scenes are: 1 as made, 0 for calm styles without them. An overlay's own volume goes before it. */
  sounds: z.number().min(0).max(2).default(1),
  /** Captions that belong to the look. They go before what the format suggests. */
  captions: z.object({ preset: z.string(), position: z.enum(["top", "upper", "middle", "lower"]), maxWords: z.number().int() }).partial().optional(),
});
export const FormatInfo = z.strictObject({
  id: z.string(), description: z.string().default(""),
  width: z.number().int(), height: z.number().int(), fps: z.number(),
  duration: z.object({ min: z.number(), max: z.number() }),
  /** Fractions of the frame that platform buttons and text may cover. */
  safe: z.object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() }),
  captions: z.object({ preset: z.string(), position: z.enum(["top", "upper", "middle", "lower"]), maxWords: z.number().int() }).partial().default({}),
  /** Advice for the editing agent. */
  pacing: z.array(z.string()).default([]),
});
export type SceneInfo = z.infer<typeof SceneInfo>;
export type StyleInfo = z.infer<typeof StyleInfo>;
export type FormatInfo = z.infer<typeof FormatInfo>;
/** usesFace: the page reads `face` or `captions`, so they are worth working out. usesSpeech: it follows the words spoken while it is up. */
export type Scene = SceneInfo & { dir: string; hash: string; usesFace: boolean; usesSpeech?: boolean };
export type Style = StyleInfo & { fontFiles: Record<string, string>; hash: string };

/** How loud the sounds of a scene are in an edit. Without `sounds` in scene.json they are accents. */
export const soundLevel = (scene: Scene, style: Style, volume?: number) => volume ?? (scene.sounds === "part" ? 1 : style.sounds);

export const hashOf = (...parts: (string | Buffer)[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(String(p.length)).update(":").update(p);
  return h.digest("hex").slice(0, 20);
};
/** The real path of a file, or undefined when it is missing or a link leads out of the folder. Library items may come from strangers. */
export async function inside(folder: string, name: string): Promise<string | undefined> {
  const [root, real] = await Promise.all([realpath(folder), realpath(join(folder, name))]).catch(() => []);
  return real?.startsWith(root + sep) ? real : undefined;
}
type Kind = Exclude<LibraryKind, "rules">;
const fileFor = (kind: Kind, id: string) => kind === "scenes" ? join(id, "scene.json") : `${id}.json`;

/** Ids in the user folder and the built-in folder, without duplicates. */
export async function listLibrary(kind: Kind): Promise<string[]> {
  const ids = await Promise.all(libraryDirs(kind).map(async (dir) => {
    const names = await readdir(dir).catch(() => [] as string[]);
    return kind === "scenes" ? names.filter((n) => existsSync(join(dir, n, "scene.json"))) : names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
  }));
  return [...new Set(ids.flat())].sort();
}
async function load<S extends z.ZodType>(kind: Kind, id: string, schema: S) {
  const label = kind.slice(0, -1);
  if (!/^[a-zA-Z0-9][\w-]{0,63}$/.test(id)) throw new Error(`Invalid ${label} id "${id}": use letters, digits, - and _.`);
  const home = libraryDirs(kind).find((d) => existsSync(join(d, fileFor(kind, id)))), file = home && join(home, fileFor(kind, id));
  if (!file) throw new Error(`There is no ${label} "${id}". Available: ${(await listLibrary(kind)).join(", ") || "none"}.`);
  if (!await inside(home!, fileFor(kind, id)) || kind === "scenes" && !await inside(join(file, ".."), "scene.json")) throw new Error(`The ${label} "${id}" is a link to somewhere outside the library. Copy the files into ${home} instead.`);
  const raw = await readFile(file, "utf8");
  let data: object;
  try { data = { ...JSON.parse(raw), id }; } catch (e) { throw new Error(`${file} is not valid JSON. Check it for a missing comma or quote${/position \d+/.exec((e as Error).message)?.[0].replace(/^/, " near ") ?? ""}.`); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(`${file} is not valid:\n${z.prettifyError(parsed.error)}`);
  return { file, raw, value: parsed.data };
}
export const STAGE_DIR = join(import.meta.dirname, "three");
let stage: Promise<string> | undefined;
/** Changes when the 3D code does, so that pictures drawn by older code are not reused. */
const stageHash = () => stage ??= readdir(STAGE_DIR, { recursive: true }).then(async (names) => hashOf(...(await Promise.all(names.filter((n) => n.endsWith(".js")).sort().map((n) => readFile(join(STAGE_DIR, n))))).flat()));
export async function loadScene(id: string): Promise<Scene> {
  const { file, value } = await load("scenes", id, SceneInfo);
  const dir = join(file, "..");
  if (!await inside(dir, "index.html")) throw new Error(`Scene "${id}" has no index.html of its own in ${dir}.`);
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort();
  const parts = await Promise.all(files.map(async (f) => [relative(dir, f), await readFile(f)]));
  const code = parts.filter(([name]) => /\.(html|m?js)$/.test(String(name))).map(([, body]) => String(body)).join("\n");
  return { ...value, dir, hash: hashOf(...parts.flat(), ...(value.stage ? [await stageHash()] : [])), usesFace: !value.stage && /cutroom\.(place|arrange)|(?<!font-)\bface\b/.test(code), usesSpeech: Boolean(value.stage) || /\bspeech\b/.test(code) };
}
export async function loadStyle(id: string): Promise<Style> {
  const { raw, value } = await load("styles", id, StyleInfo);
  const fontFiles: Record<string, string> = {};
  for (const { file } of Object.values(value.fonts)) {
    if (!file) continue;
    const found = (await Promise.all(libraryDirs("styles").map((d) => inside(join(d, "fonts"), file)))).find((f) => f);
    if (!found) throw new Error(`Style "${id}" needs the font ${file}. Put it in ${join(libraryDirs("styles")[0]!, "fonts")}.`);
    fontFiles[file] = found;
  }
  return { ...value, fontFiles, hash: hashOf(raw) };
}
export const loadFormat = async (id: string): Promise<FormatInfo> => (await load("formats", id, FormatInfo)).value;

/** Fills defaults and rejects misspelled or mistyped props, naming the valid ones. */
export function resolveProps(scene: SceneInfo, given: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(given)) if (!Object.hasOwn(scene.props, key)) throw new Error(`Scene "${scene.id}" has no prop "${key}". It accepts: ${Object.keys(scene.props).join(", ") || "none"}.`);
  for (const [key, spec] of Object.entries(scene.props)) {
    const v = given[key] ?? spec.default;
    const fail = (want: string) => { throw new Error(`Prop "${key}" of scene "${scene.id}" must be ${want}.`); };
    if (v !== undefined && v !== null) {
      if (["text", "color", "image", "skin", "model"].includes(spec.type) && typeof v !== "string") fail("text");
      if (spec.type === "number" && !Number.isFinite(v)) fail("a number");
      if (spec.type === "boolean" && typeof v !== "boolean") fail("true or false");
      if (spec.type === "list" && !Array.isArray(v)) fail("a list");
      if (spec.type === "choice" && !spec.options?.includes(v as string)) fail(`one of: ${spec.options?.join(", ")}`);
    }
    out[key] = v;
  }
  return out;
}
