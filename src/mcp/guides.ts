/** Rules the caller must follow, and editing guides for kinds of content. Guides are Markdown files in library/rules. */
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { home, libraryDirs, userLibrary } from "../core/paths.ts";
import type { Project } from "../core/schema.ts";
import { readJson, serialize, writeJson } from "../core/store.ts";
import { inside } from "../scenes/library.ts";
import { oneLine } from "./text.ts";

/** The user's rules for every project, one per line. */
const ALWAYS = "always";
const alwaysFile = () => join(userLibrary("rules"), `${ALWAYS}.md`);
const PICKED = "guide:";

export type Guide = { id: string; about: string; text: string; /** The style it goes with. */ style?: string | undefined };
export async function guides(): Promise<Guide[]> {
  const found = new Map<string, Guide>();
  for (const dir of libraryDirs("rules")) for (const name of (await readdir(dir).catch(() => [] as string[])).sort()) {
    const id = name.replace(/\.md$/, "");
    if (id === name || found.has(id) || id === ALWAYS || id.toLowerCase() === "readme") continue;
    // A link could pass off any file on this computer as a guide.
    const file = await inside(dir, name);
    if (!file) continue;
    const all = await readFile(file, "utf8"), raw = all.replace(/^---\n[\s\S]*?\n---\n/, "").trim(), lines = raw.split("\n").filter((l) => l.trim());
    const title = lines[0]?.replace(/^#+\s*/, "") ?? id, next = lines[1] && !/^[#*\-|\d]/.test(lines[1]) ? ` - ${lines[1]}` : "";
    found.set(id, { id, about: oneLine(`${title}${next}`, 160), text: raw, style: /^---\n[\s\S]*?^style: *([\w-]+) *$[\s\S]*?^---$/m.exec(all)?.[1] });
  }
  return [...found.values()];
}
export async function getGuide(id: string): Promise<Guide> {
  const all = await guides(), g = all.find((x) => x.id === id);
  if (!g) throw new Error(`There is no guide "${id}". Available: ${all.map((x) => x.id).join(", ") || "none"}.`);
  return g;
}
export const alwaysRules = async () => (await readFile(alwaysFile(), "utf8").catch(() => "")).split("\n").map((l) => l.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean);
export const changeAlways = (change: (rules: string[]) => string[]) => serialize("rules", async () => {
  const rules = [...new Set(change(await alwaysRules()))];
  await mkdir(userLibrary("rules"), { recursive: true });
  await writeFile(`${alwaysFile()}.tmp`, rules.map((r) => `- ${r}\n`).join(""));
  await rename(`${alwaysFile()}.tmp`, alwaysFile());
});
/** Rules the user gave on this computer, by project. Kept outside the project folder, so a folder from someone else cannot bring rules that pass as the user's. */
const Stated = z.record(z.string(), z.array(z.string()));
const statedFile = () => join(home(), "stated-rules.json");
export const changeStated = (id: string, change: (rules: string[]) => string[]) => serialize("stated-rules", async () => {
  const all = await readJson(statedFile(), Stated) ?? {};
  await writeJson(statedFile(), { ...all, [id]: [...new Set(change(all[id] ?? []))] });
});
/** A project's rules: the user's own, and those that only its folder claims. */
export async function projectRules(p: Project): Promise<{ own: string[]; claimed: string[] }> {
  const stated = new Set((await readJson(statedFile(), Stated).catch(() => undefined))?.[p.id]), rules = p.rules.filter((r) => !r.startsWith(PICKED));
  return { own: rules.filter((r) => stated.has(r)), claimed: rules.filter((r) => !stated.has(r)) };
}
export const pickGuide = (rules: string[], id: string) => [...rules.filter((r) => !r.startsWith(PICKED)), `${PICKED}${id}`];

/** The guide the user or caller picked, else the one whose name and title best match the project's title and footage. */
export async function guideFor(p: Project, wide = false): Promise<Guide | undefined> {
  const all = await guides(), picked = p.rules.findLast((r) => r.startsWith(PICKED))?.slice(PICKED.length);
  if (picked) { const g = all.find((x) => x.id === picked); if (g) return g; }
  const roles = new Set(p.media.map((m) => m.role)), has = (r: Project["media"][number]["role"]) => roles.has(r);
  // A voice and nothing to see: the pictures will be scenes.
  const narrated = p.media.some((m) => m.role === "talking") && !p.media.some((m) => m.kind === "video");
  const hints = narrated ? [wide || /^(how|why|what)\b|explain/i.test(p.title) ? "3d-explainer" : "story-short"] : has("talking") && (has("gameplay") || has("screen")) ? ["devlog"] : has("gameplay") ? ["gameplay"] : has("talking") ? ["talking"] : has("screen") ? ["devlog", "tutorial"] : [];
  const title = p.title.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const score = (g: Guide) => { const words = `${g.id} ${g.about.split(" - ")[0]}`.toLowerCase(); return hints.filter((h) => words.includes(h)).length * 2 + title.filter((w) => words.includes(w)).length * 3; };
  const best = all.map((g) => ({ g, s: score(g) })).sort((a, b) => b.s - a.s)[0];
  return best && best.s > 0 ? best.g : undefined;
}
