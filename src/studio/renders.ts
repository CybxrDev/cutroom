/** Renders under way in any Cutroom process on this folder, so Studio shows them whoever started them. */
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Job } from "../core/jobs.ts";
import { home } from "../core/paths.ts";
import { readJson, writeJson } from "../core/store.ts";
import type { Quality, RenderState } from "./types.ts";
import type { RenderLookup } from "./view.ts";

export type RenderTarget = { projectId: string; outputId: string; version: number };
const Shared = z.object({ job: z.string(), pid: z.number(), quality: z.enum(["draft", "final"]), status: z.enum(["queued", "running", "failed"]), progress: z.number(), stage: z.string(), error: z.string().optional(), at: z.number() });
export type SharedRender = z.infer<typeof Shared>;

const LOOK = 300, BEAT = 2000;
/** A process that ended without a word stops writing: after this its render no longer counts. */
const SILENT = 15_000, DAY = 86_400_000;
const dir = () => join(home(), "cache", "renders");
/** Ids hold no dots, so the name tells them apart. */
const nameOf = (t: RenderTarget) => `${t.projectId}.${t.outputId}.${t.version}`;
const busy = (j: Job) => j.status === "queued" || j.status === "running";

const mine = new Map<string, { job: Job; quality: Quality }>();
/** Writes a job's state for other processes to read, until it ends. A failure stays for a day, or until the next try. */
export function shareRender(target: RenderTarget, quality: Quality, job: Job) {
  const name = nameOf(target), file = join(dir(), `${name}.json`);
  if (mine.get(name)?.job === job) return;
  mine.set(name, { job, quality });
  let last = "", at = 0;
  const step = async () => {
    const { status, progress, stage, error } = job, now = JSON.stringify([status, Math.round(progress * 100), stage]), over = !busy(job);
    // A later render of the same version writes to the same file.
    if (mine.get(name)?.job !== job) return;
    if (over && status !== "failed") return void await rm(file, { force: true });
    if (now !== last || Date.now() - at > BEAT) {
      last = now; at = Date.now();
      await writeJson(file, { job: job.id, pid: process.pid, quality, status, progress, stage, ...(error && { error }), at } as SharedRender);
    }
    if (!over) setTimeout(() => void step().catch(() => {}), LOOK);
  };
  void step().catch(() => {});
}
/** The state of one render, wherever it runs. */
export async function sharedRender(target: RenderTarget): Promise<SharedRender | undefined> {
  const own = mine.get(nameOf(target));
  if (own && busy(own.job)) return { job: own.job.id, pid: process.pid, quality: own.quality, status: own.job.status as "queued" | "running", progress: own.job.progress, stage: own.job.stage, at: Date.now() };
  const s = await readJson(join(dir(), `${nameOf(target)}.json`), Shared).catch(() => undefined);
  if (!s || own?.job.id === s.job && own.job.status !== "failed") return undefined;
  return Date.now() - s.at < (s.status === "failed" ? DAY : SILENT) ? s : undefined;
}
export const shown = (s: SharedRender | undefined): RenderState | undefined => s && { status: s.status, progress: s.progress, stage: s.stage, ...(s.error && { error: s.error }) };

/** Every render under way or failed, by project, output and version. */
export async function allRenders(): Promise<{ lookup: RenderLookup; states: Map<string, RenderState> }> {
  await mkdir(dir(), { recursive: true });
  const names = new Set([...mine.keys(), ...(await readdir(dir())).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5))]), states = new Map<string, RenderState>();
  await Promise.all([...names].map(async (name) => {
    const [projectId, outputId, n] = name.split("."), s = shown(await sharedRender({ projectId: projectId!, outputId: outputId!, version: Number(n) }));
    if (s) states.set(name, s);
  }));
  return { states, lookup: (projectId, outputId, version) => states.get(nameOf({ projectId, outputId, version })) };
}
