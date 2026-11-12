import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { z } from "zod";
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

/** Lock directories are refreshed while held, so an old one means its owner died. */
const STALE_MS = 10_000;
async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const lock = join(home(), ".locks", key.replace(/[^\w-]+/g, "_"));
  await mkdir(dirname(lock), { recursive: true });
  for (const deadline = Date.now() + 30_000; ;) {
    try { await mkdir(lock); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = await stat(lock).then((x) => Date.now() - x.mtimeMs, () => 0);
      if (age > STALE_MS) { await rm(lock, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) throw new Error("Another Cutroom process is holding this project. Try again shortly.");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  const beat = setInterval(() => { const now = new Date(); utimes(lock, now, now).catch(() => {}); }, 2_000);
  try { return await fn(); } finally { clearInterval(beat); await rm(lock, { recursive: true, force: true }); }
}
/** Serializes read-modify-write per key, across the several server processes that different harnesses may start. */
const chains = new Map<string, Promise<unknown>>();
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(() => withFileLock(key, fn));
  chains.set(key, run.catch(() => {}));
  return run;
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
  const found = await readJson(projectFile(p), Project);
  if (!found) throw new Error(`Project "${p}" not found. List projects to see valid ids.`);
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
/** Versions are immutable: every edit is a new one. Returns its number. */
export async function addVersion(p: string, o: string, timeline: Timeline, summary: string): Promise<number> {
  const valid = Timeline.parse(timeline);
  let n = 0;
  await serialize(`output:${p}/${o}`, async () => {
    n = (getOutput(await getProject(p), o).versions.at(-1)?.n ?? 0) + 1;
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
