/** Everything in the library, for people to look at: Cutroom's defaults and the user's own. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { REPO, userLibrary } from "../core/paths.ts";
import type { LibraryKind } from "../core/paths.ts";
import { guides } from "../mcp/guides.ts";
import { listLibrary, loadFormat, loadScene, loadStyle } from "../scenes/library.ts";
import type { ShelfItem } from "./types.ts";

const nameOf = (kind: LibraryKind, id: string) => kind === "scenes" ? join(id, "scene.json") : `${id}.${kind === "rules" ? "md" : "json"}`;
/** Where the item in use lies, and whose it is. */
function place(kind: LibraryKind, id: string) {
  const name = nameOf(kind, id), own = existsSync(join(userLibrary(kind), name)), builtIn = join(REPO, "library", kind, name), file = own ? join(userLibrary(kind), name) : builtIn;
  return { yours: own, ...(own && existsSync(builtIn) && { replaces: kind === "scenes" ? join(builtIn, "..") : builtIn }), file: kind === "scenes" ? join(file, "..") : file };
}
/** Where a safe area comes from is a note for whoever edits the format. */
const brief = (s: string) => s.replace(/\s*Safe area\b.*$/s, "");

export async function shelf(): Promise<ShelfItem[]> {
  const read = async <T,>(kind: Exclude<LibraryKind, "rules">, as: ShelfItem["kind"], load: (id: string) => Promise<T>, tell: (x: T) => Partial<ShelfItem>) =>
    Promise.all((await listLibrary(kind)).map(async (id): Promise<ShelfItem> => {
      const base = { kind: as, id, about: "", ...place(kind, id) };
      // One damaged file must not hide the rest, and the user should see which one it is.
      try { return { ...base, ...tell(await load(id)) }; } catch (e) { return { ...base, problem: (e as Error).message.replace(`${base.file} `, "The file ").slice(0, 600) }; }
    }));
  const [scenes, styles, formats, rules] = await Promise.all([
    read("scenes", "scene", loadScene, (s) => ({ kind: s.props.words ? "captions" : "scene", about: s.description, tags: s.tags, scene: { seconds: s.duration, three: !!s.stage,
      options: s.props.words ? [] : Object.entries(s.props).map(([name, p]) => ({ name, about: [p.description?.replace(/[^.!?]$/, "$&."), p.options && `One of: ${p.options.join(", ")}.`].filter(Boolean).join(" ") })) } })),
    read("styles", "style", loadStyle, (s) => ({ about: s.description, style: { colors: s.colors, caption: { ...s.caption }, radius: s.radius, ease: s.motion.pop, pace: s.motion.pace,
      fonts: (["heading", "body", "caption"] as const).map((role) => ({ role, family: s.fonts[role].family, weight: s.fonts[role].weight, ...(s.fonts[role].file && { url: `/media/~library/font/${s.id}/${role}?v=${s.hash}` }) })) } })),
    read("formats", "format", loadFormat, (f) => ({ about: brief(f.description), format: { width: f.width, height: f.height, fps: f.fps, duration: f.duration, safe: f.safe, pacing: f.pacing, ...(f.captions.position && { captions: f.captions.position }) } })),
    guides().then((all) => Promise.all(all.map(async (g): Promise<ShelfItem> => { const at = place("rules", g.id); return { kind: "guide", id: g.id, about: /^---\n(?:.*\n)*?description: *(.+)\n/.exec(await readFile(at.file, "utf8"))?.[1] ?? g.about, ...at, guide: { text: g.text.slice(0, 60_000), ...(g.style && { style: g.style }) } }; }))),
  ]);
  return [...scenes, ...styles, ...formats, ...rules].sort((a, b) => Number(b.yours) - Number(a.yours) || a.id.localeCompare(b.id));
}
const FONTS: Record<string, string> = { ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2" };
/** The font file of a style. Only files that are fonts by name are ever sent. */
export async function styleFont(id: string, role: string): Promise<{ body: Buffer; type: string } | undefined> {
  const style = await loadStyle(id).catch(() => undefined), file = style && (role === "heading" || role === "body" || role === "caption") ? style.fonts[role].file : undefined;
  const path = file && style!.fontFiles[file], type = path && FONTS[extname(path).toLowerCase()];
  return type ? { body: await readFile(path), type } : undefined;
}
