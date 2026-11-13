import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { z } from "zod";
import { libraryDirs } from "../core/paths.ts";
import type { LibraryKind } from "../core/paths.ts";

const PropSpec = z.object({
  type: z.enum(["text", "number", "boolean", "color", "choice", "list", "image", "any"]).default("text"),
  default: z.unknown(), description: z.string().optional(), options: z.array(z.string()).optional(),
});
export const SceneInfo = z.strictObject({
  id: z.string(), description: z.string(), tags: z.array(z.string()).default([]),
  /** Seconds used when the caller has no better idea. */
  duration: z.number().positive().default(3),
  props: z.record(z.string(), PropSpec).default({}),
  /** "hide" drops captions while this scene is up: use it for full-screen scenes. */
  captions: z.enum(["show", "hide"]).default("show"),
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
    color: color.default("#ffffff"), active: color.default("#ffdd33"), stroke: color.default("#000000"), strokeWidth: z.number().default(14),
  }).prefault({}),
});
export const FormatInfo = z.strictObject({
  id: z.string(), description: z.string().default(""),
  width: z.number().int(), height: z.number().int(), fps: z.number(),
  duration: z.object({ min: z.number(), max: z.number() }),
  /** Fractions of the frame that platform buttons and text may cover. */
  safe: z.object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() }),
  captions: z.object({ preset: z.string(), position: z.enum(["top", "middle", "lower"]), maxWords: z.number().int() }).partial().default({}),
  /** Advice for the editing agent. */
  pacing: z.array(z.string()).default([]),
});
export type SceneInfo = z.infer<typeof SceneInfo>;
export type StyleInfo = z.infer<typeof StyleInfo>;
export type FormatInfo = z.infer<typeof FormatInfo>;
/** usesFace: the page reads `face` or `captions`, so they are worth working out. */
export type Scene = SceneInfo & { dir: string; hash: string; usesFace: boolean };
export type Style = StyleInfo & { fontFiles: Record<string, string>; hash: string };

export const hashOf = (...parts: (string | Buffer)[]) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(String(p.length)).update(":").update(p);
  return h.digest("hex").slice(0, 20);
};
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
  const file = libraryDirs(kind).map((d) => join(d, fileFor(kind, id))).find((f) => existsSync(f));
  if (!file) throw new Error(`There is no ${label} "${id}". Available: ${(await listLibrary(kind)).join(", ") || "none"}.`);
  const raw = await readFile(file, "utf8");
  let data: object;
  try { data = { ...JSON.parse(raw), id }; } catch (e) { throw new Error(`${file} is not valid JSON: ${(e as Error).message}`); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(`${file} is not valid:\n${z.prettifyError(parsed.error)}`);
  return { file, raw, value: parsed.data };
}
export async function loadScene(id: string): Promise<Scene> {
  const { file, value } = await load("scenes", id, SceneInfo);
  const dir = join(file, "..");
  if (!existsSync(join(dir, "index.html"))) throw new Error(`Scene "${id}" has no index.html in ${dir}.`);
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort();
  const parts = await Promise.all(files.map(async (f) => [relative(dir, f), await readFile(f)]));
  const code = parts.filter(([name]) => /\.(html|m?js)$/.test(String(name))).map(([, body]) => String(body)).join("\n");
  return { ...value, dir, hash: hashOf(...parts.flat()), usesFace: /cutroom\.place|(?<!font-)\bface\b/.test(code) };
}
export async function loadStyle(id: string): Promise<Style> {
  const { raw, value } = await load("styles", id, StyleInfo);
  const fontFiles: Record<string, string> = {};
  for (const { file } of Object.values(value.fonts)) {
    if (!file) continue;
    const found = libraryDirs("styles").map((d) => join(d, "fonts", file)).find((f) => existsSync(f));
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
      if (["text", "color", "image"].includes(spec.type) && typeof v !== "string") fail("text");
      if (spec.type === "number" && !Number.isFinite(v)) fail("a number");
      if (spec.type === "boolean" && typeof v !== "boolean") fail("true or false");
      if (spec.type === "list" && !Array.isArray(v)) fail("a list");
      if (spec.type === "choice" && !spec.options?.includes(v as string)) fail(`one of: ${spec.options?.join(", ")}`);
    }
    out[key] = v;
  }
  return out;
}
