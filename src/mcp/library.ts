/** Reading and saving reusable items. */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { userLibrary } from "../core/paths.ts";
import { SFX } from "../render/sfx.ts";
import { FormatInfo, listLibrary, loadFormat, loadScene, loadStyle, SceneInfo, StyleInfo } from "../scenes/library.ts";
import { getGuide, guides } from "./guides.ts";
import { scenePreview } from "./images.ts";
import { cut, material } from "./text.ts";
import { text } from "./work.ts";
import type { Result } from "./work.ts";

export type Kind = "scene" | "style" | "format" | "guide";
const FOLDER = { scene: "scenes", style: "styles", format: "formats", guide: "rules" } as const;
const props = (s: SceneInfo) => Object.entries(s.props).map(([k, p]) => `${k}${p.type === "choice" ? `=${p.options?.join("|")}` : p.type === "text" ? "" : `:${p.type}`}`).join(", ");
/** Where a safe area comes from matters to whoever edits the format, not to an editing agent. */
const brief = (s: string) => s.replace(/\s*Safe area\b.*$/s, "");
/** One damaged user item must not hide the rest. */
const each = async <T>(ids: string[], load: (id: string) => Promise<T>, line: (x: T) => string) => (await Promise.all(ids.map((id) => load(id).then(line, (e: Error) => `${id}: cannot be used. ${cut(e.message, 300)}`))));

export async function catalogue(only?: Kind): Promise<string> {
  const out: string[] = [], want = (k: Kind) => !only || only === k;
  if (want("format")) out.push(`Formats:\n${(await each(await listLibrary("formats"), loadFormat, (f) => `${f.id}: ${f.width}x${f.height}, ${f.duration.min}-${f.duration.max}s. ${brief(f.description)}${f.pacing.length ? ` ${f.pacing.join(" ")}` : ""}`)).join("\n")}`);
  if (want("style")) out.push(`Styles:\n${(await each(await listLibrary("styles"), loadStyle, (s) => `${s.id}: ${s.description}`)).join("\n")}`);
  if (want("scene")) {
    const scenes = await listLibrary("scenes"), loaded = await Promise.all(scenes.map((id) => loadScene(id).then((s) => ({ id, s }), (e: Error) => ({ id, e }))));
    const line = (x: (typeof loaded)[number]) => "s" in x ? `${x.id}: ${x.s.description}${x.s.props.words ? "" : ` ${x.s.duration}s. Props: ${props(x.s) || "none"}`}` : `${x.id}: cannot be used. ${cut(x.e.message, 300)}`;
    const captions = loaded.filter((x) => "s" in x && x.s.props.words);
    out.push(`Scenes, for overlays:\n${loaded.filter((x) => !captions.includes(x)).map(line).join("\n")}`, `Caption presets, for captions.preset:\n${captions.map(line).join("\n")}`);
  }
  if (want("guide")) out.push(`Editing guides:\n${(await guides()).map((g) => `${g.id}: ${g.about}`).join("\n") || "none"}`);
  if (!only) out.push(`Sounds, for sfx: ${SFX.join(", ")}`);
  return out.join("\n\n");
}

export async function item(kind: Kind, id: string, o: { style?: string | undefined; format?: string | undefined; props?: Record<string, unknown> | undefined; source?: boolean | undefined }, signal?: AbortSignal): Promise<Result> {
  if (kind === "guide") return text((await getGuide(id)).text);
  if (kind === "format") return text(JSON.stringify(await loadFormat(id), null, 1));
  if (kind === "style") { const { fontFiles: _, hash: __, ...s } = await loadStyle(id); return text(JSON.stringify(s, null, 1)); }
  const s = await loadScene(id), { dir, hash: _, ...info } = s;
  const about = [JSON.stringify(info, null, 1), o.source && material(`${id}/index.html`, [cut(await readFile(join(dir, "index.html"), "utf8"), 30_000)])].filter(Boolean).join("\n");
  const formats = await listLibrary("formats"), styles = await listLibrary("styles");
  const shown = await scenePreview(id, { style: o.style ?? (styles.includes("clean") ? "clean" : styles[0]!), format: o.format ?? (formats.includes("short") ? "short" : formats[0]!), ...(o.props && { props: o.props }) }, signal).catch((e: Error) => { signal?.throwIfAborted(); return e; });
  if (shown instanceof Error) return { ...text(about, `It could not be drawn: ${shown.message}`), isError: true };
  return { content: [{ type: "text", text: [about, "The picture shows its entrance, middle and end, over a plain background.", ...shown.warnings].join("\n") }, shown.image] };
}

export async function save(a: { kind: Kind; id: string; data?: Record<string, unknown> | undefined; html?: string | undefined; text?: string | undefined; replace?: boolean | undefined }): Promise<string> {
  const { kind, id } = a, dir = userLibrary(FOLDER[kind]);
  if (!/^[a-zA-Z0-9][\w-]{0,63}$/.test(id)) throw new Error(`"${id}" cannot be used as an id. Use letters, digits and -.`);
  if (kind === "guide" && id === "always") throw new Error('"always" holds the user\'s rules. Change those with open_project add_rules and everywhere.');
  const files = new Map<string, string>(), main = kind === "scene" ? join(dir, id, "scene.json") : join(dir, `${id}.${kind === "guide" ? "md" : "json"}`);
  if (kind === "guide") {
    if (!a.text?.trim()) throw new Error("A guide needs text: Markdown, starting with a title line that says what it is for.");
    files.set(main, a.text);
  } else {
    if (!a.data) throw new Error(`A ${kind} needs data. Read an existing one with library to see its fields.`);
    const schema = { scene: SceneInfo, style: StyleInfo, format: FormatInfo }[kind], r = schema.safeParse({ ...a.data, id });
    if (!r.success) throw new Error(`The ${kind} was not saved. Problems in data:\n${z.prettifyError(r.error)}`);
    files.set(main, JSON.stringify(r.data, null, 2));
    if (kind === "scene") {
      const html = a.html ?? (existsSync(join(dir, id, "index.html")) ? undefined : "");
      if (html === "" || (html && !/window\.scene\s*=/.test(html))) throw new Error('A scene needs html that sets window.scene = { mount({ props }) { ... } }. Read an existing scene with library, source: true, and follow its pattern.');
      if (html) files.set(join(dir, id, "index.html"), html);
    }
  }
  if (existsSync(main) && !a.replace) throw new Error(`The user already has a ${kind} "${id}". Choose another id, or pass replace: true to overwrite it.`);
  const old = new Map(await Promise.all([...files.keys()].map(async (f) => [f, await readFile(f, "utf8").catch(() => undefined)] as const)));
  const put = async (f: string, s: string) => { await mkdir(dirname(f), { recursive: true }); await writeFile(`${f}.tmp`, s); await rename(`${f}.tmp`, f); };
  for (const [f, s] of files) await put(f, s);
  try { await { scene: loadScene, style: loadStyle, format: loadFormat, guide: getGuide }[kind](id); } catch (e) {
    for (const [f, s] of old) if (s === undefined) await rm(f, { force: true }); else await put(f, s);
    throw new Error(`The ${kind} was not saved: ${(e as Error).message}`);
  }
  return `Saved ${kind} "${id}" for all projects: ${main}`;
}
