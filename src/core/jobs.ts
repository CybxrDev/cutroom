import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { home } from "./paths.ts";

export type Job = {
  id: string; kind: string; label: string; status: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: number; stage: string; result?: unknown; error?: string; createdAt: number; finishedAt?: number;
};
export type JobContext = { signal: AbortSignal; report: (progress: number, stage?: string) => void };
type Entry = { job: Job; abort: AbortController; settled: Promise<void> };

const entries = new Map<string, Entry>();
let tail: Promise<void> = Promise.resolve();

/** Waits until no other Cutroom process does heavy work, and returns the release. An SQLite lock on an empty file:
 * the system frees it when its process ends, however it ends, so there is no stale lock to detect. */
async function takeTurn(signal: AbortSignal, onWait: () => void): Promise<() => void> {
  const dir = join(home(), ".locks");
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "heavy.db"), { timeout: 0 });
  for (;;) {
    try { signal.throwIfAborted(); db.exec("BEGIN EXCLUSIVE"); return () => db.close(); } catch (e) {
      if (((e as { errcode?: number }).errcode ?? 0) % 256 !== 5) { db.close(); throw e; }
      onWait();
      await sleep(300);
    }
  }
}

/** Heavy work runs one at a time, across every process that uses this Cutroom folder: transcription and rendering together do not fit in the memory of a small Mac. */
export function enqueue(kind: string, label: string, work: (ctx: JobContext) => Promise<unknown>): Job {
  const job: Job = { id: randomUUID().slice(0, 8), kind, label, status: "queued", progress: 0, stage: "", createdAt: Date.now() };
  const abort = new AbortController();
  const settled = tail.then(async () => {
    if (abort.signal.aborted) return;
    let done = () => {};
    try {
      done = await takeTurn(abort.signal, () => { job.stage = "Waiting for heavy work in another Cutroom process"; });
      job.status = "running"; job.stage = "";
      job.result = await work({ signal: abort.signal, report: (p, stage) => { job.progress = Math.max(job.progress, Math.min(1, p)); if (stage) job.stage = stage; } });
      job.status = "done"; job.progress = 1;
    } catch (e) {
      job.status = abort.signal.aborted ? "cancelled" : "failed";
      job.error = e instanceof Error ? e.message : String(e);
    } finally { done(); }
    job.finishedAt = Date.now();
  });
  tail = settled;
  entries.set(job.id, { job, abort, settled });
  return job;
}
const entry = (id: string) => {
  const e = entries.get(id);
  if (!e) throw new Error(`Job "${id}" not found. Jobs are forgotten when the server restarts; start the work again.`);
  return e;
};
export const getJob = (id: string) => entry(id).job;
export const listJobs = () => [...entries.values()].map((e) => e.job);
export function cancelJob(id: string) {
  const { job, abort } = entry(id);
  if (job.status === "queued") { job.status = "cancelled"; job.finishedAt = Date.now(); }
  abort.abort();
  return job;
}
/** Returns when the job settles or after ms, whichever is first. */
export async function waitJob(id: string, ms: number) {
  const e = entry(id);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([e.settled, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
  return e.job;
}
