import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { z } from "zod";
import { takeLock } from "./lock.ts";
import { home, outputDir, projectDir, versionName, analysisDir } from "./paths.ts";
import { Note, Project, Timeline, Transcript } from "./schema.ts";
import type { Media, Output } from "./schema.ts";

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

export async function writeJson(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, file);
}
/** Undefined when the file does not exist; throws when it exists but is invalid. */
export async function readJson<S extends z.ZodType>(file: string, schema: S): Promise<z.infer<S> | undefined> {
  let raw: string;
  try { raw = await readFile(file, "utf8"); } catch (e) { if (isMissing(e)) return undefined; throw e; }
  return schema.parse(JSON.parse(raw));
}

async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  const release = await takeLock(key, { pollMs: 15, onWait: () => { if (Date.now() > deadline) throw new Error("Another Cutroom process is holding this project. Try again shortly."); } });
  try { return await fn(); } finally { release(); }
}
/** Serializes read-modify-write per key, across the several server processes that different harnesses may start. */
const chains = new Map<string, Promise<unknown>>();
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(() => withFileLock(key, fn));
  chains.set(key, run.catch(() => {}));
  return run;
}

/** Links inside a project could point reads, writes and deletes at any folder. Cutroom never makes them, so a project
 * holding one (say, copied from someone else) is refused. Checked once per folder; the project folder itself may be a link. */
const checked = new Map<string, string>();
async function refuseLinks(p: string) {
  const dir = projectDir(p), at = await stat(dir).catch((e) => { if (isMissing(e)) return undefined; throw e; });
  if (!at) return;
  const key = `${at.dev}:${at.ino}`;
  if (checked.get(dir) === key) return;
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isSymbolicLink()) throw new Error(`Project "${p}" was not opened: it contains a link to another place (${join(e.parentPath, e.name)}), which could make Cutroom change files outside the project. If the project came from someone else, do not trust it. Otherwise replace the link with the real file or folder.`);
  }
  checked.set(dir, key);
}
const projectFile = (p: string) => join(projectDir(p), "project.json");
const notesFile = (p: string, o: string, n: number) => join(outputDir(p, o), `${versionName(n)}.notes.json`);
const timelineFile = (p: string, o: string, n: number) => join(outputDir(p, o), `${versionName(n)}.json`);
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "untitled";
const unique = (base: string, taken: string[]) => { let s = base; for (let i = 2; taken.includes(s); i++) s = `${base}-${i}`; return s; };

export async function listProjects(): Promise<Project[]> {
  let names: string[];
  try { names = await readdir(join(home(), "projects")); } catch (e) { if (isMissing(e)) return []; throw e; }
  const all = await Promise.all(names.filter((n) => !n.startsWith(".")).map((n) => readJson(join(home(), "projects", n, "project.json"), Project)));
  return all.filter((p) => p !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export async function getProject(p: string): Promise<Project> {
  await refuseLinks(p);
  const found = await readJson(projectFile(p), Project);
  if (!found) throw new Error(`Project "${p}" not found. List projects to see valid ids.`);
  if (found.id !== p) throw new Error(`The folder "${p}" holds a project called "${found.id}". Rename the folder to match.`);
  return found;
}
export const createProject = (title: string) => serialize("projects", async () => {
  const id = unique(slug(title), (await listProjects()).map((p) => p.id));
  const project = Project.parse({ schema: 1, id, title, createdAt: new Date().toISOString(), media: [], outputs: [] });
  await writeJson(projectFile(id), project);
  return project;
});
export const updateProject = (p: string, change: (project: Project) => void) => serialize(`project:${p}`, async () => {
  const project = await getProject(p);
  change(project);
  await writeJson(projectFile(p), Project.parse(project));
  return project;
});
export const getMedia = (project: Project, id: string): Media => {
  const m = project.media.find((x) => x.id === id);
  if (!m) throw new Error(`Media "${id}" is not in project "${project.id}". Known media: ${project.media.map((x) => x.id).join(", ") || "none, import some first"}.`);
  return m;
};
export const getOutput = (project: Project, id: string): Output => {
  const o = project.outputs.find((x) => x.id === id);
  if (!o) throw new Error(`Output "${id}" is not in project "${project.id}". Known outputs: ${project.outputs.map((x) => x.id).join(", ") || "none yet"}.`);
  return o;
};

export const getTranscript = (p: string, media: string) => readJson(join(analysisDir(p, media), "transcript.json"), Transcript);

export async function getTimeline(p: string, o: string, n: number): Promise<Timeline> {
  const t = await readJson(timelineFile(p, o, n), Timeline);
  if (!t) throw new Error(`Version ${n} of output "${o}" not found.`);
  return t;
}
export async function createOutput(p: string, title: string, timeline: Timeline, summary: string) {
  let id = "";
  await updateProject(p, (pr) => { id = unique(slug(title), pr.outputs.map((o) => o.id)); pr.outputs.push({ id, title, versions: [] }); });
  return { outputId: id, version: await addVersion(p, id, timeline, summary) };
}
/** Versions are immutable: every edit is a new one. Returns its number. Pass `after` (the latest version the edit knew of) to refuse when someone else has added one since. */
export async function addVersion(p: string, o: string, timeline: Timeline, summary: string, after?: number): Promise<number> {
  const valid = Timeline.parse(timeline);
  let n = 0;
  await serialize(`output:${p}/${o}`, async () => {
    const latest = getOutput(await getProject(p), o).versions.at(-1)?.n ?? 0;
    if (after !== undefined && latest !== after) throw new Error(`Version ${latest} of "${o}" was made while this change was being prepared from version ${after}. Nothing was saved. Read version ${latest}, then apply the change to it.`);
    n = latest + 1;
    await writeJson(timelineFile(p, o, n), valid);
    await updateProject(p, (pr) => { getOutput(pr, o).versions.push({ n, createdAt: new Date().toISOString(), summary }); });
  });
  return n;
}

export const getNotes = async (p: string, o: string, n: number) => (await readJson(notesFile(p, o, n), Note.array())) ?? [];
export const updateNotes = (p: string, o: string, n: number, change: (notes: Note[]) => Note[]) =>
  serialize(`notes:${p}/${o}/${n}`, async () => {
    const notes = Note.array().parse(change(await getNotes(p, o, n)));
    await writeJson(notesFile(p, o, n), notes);
    return notes;
  });
