/** Work that may outlast a tool call. Heavy jobs queue in core; light ones run at once. Either way the caller gets the result, or a job id. */
import { randomUUID } from "node:crypto";
import { cancelJob, enqueue, listJobs, waitJob } from "../core/jobs.ts";
import type { Job, JobContext } from "../core/jobs.ts";
import type { Picture } from "./images.ts";

export type Result = { content: ({ type: "text"; text: string } | Picture)[]; isError?: boolean };
export const text = (...parts: (string | undefined | false)[]): Result => ({ content: [{ type: "text", text: parts.filter(Boolean).join("\n") }] });
/** Longest wait inside one call. Codex and several others give up after 60 seconds. */
export const MAX_WAIT = 45;

type Light = { job: Job; abort: AbortController; settled: Promise<void> };
const light = new Map<string, Light>();
export const heavy = (kind: string, label: string, work: (c: JobContext) => Promise<Result>) => enqueue(kind, label, work);
export function start(kind: string, label: string, work: (c: JobContext) => Promise<Result>): Job {
  const job: Job = { id: randomUUID().slice(0, 8), kind, label, status: "running", progress: 0, stage: "", createdAt: Date.now() }, abort = new AbortController();
  const settled = work({ signal: abort.signal, report: (p, stage) => { job.progress = p; if (stage) job.stage = stage; } })
    .then((r) => { job.result = r; job.status = "done"; }, (e: unknown) => { job.status = abort.signal.aborted ? "cancelled" : "failed"; job.error = e instanceof Error ? e.message : String(e); })
    .finally(() => { job.finishedAt = Date.now(); });
  light.set(job.id, { job, abort, settled });
  return job;
}
export const jobs = () => [...listJobs(), ...[...light.values()].map((l) => l.job)].sort((a, b) => a.createdAt - b.createdAt);
export const cancel = (id: string) => { const l = light.get(id); if (!l) return cancelJob(id); l.abort.abort(); return l.job; };
export async function wait(id: string, seconds: number): Promise<Job> {
  const l = light.get(id);
  if (!l) return waitJob(id, seconds * 1000);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([l.settled, new Promise<void>((r) => { timer = setTimeout(r, seconds * 1000); })]);
  clearTimeout(timer);
  return l.job;
}
/** What a job has to say now: its result, its failure, or how far it is. */
export function report(job: Job): Result {
  if (job.status === "done") return job.result as Result;
  if (job.status === "failed") return { ...text(`${job.label} failed: ${job.error}`), isError: true };
  if (job.status === "cancelled") return text(`${job.label} was cancelled.`);
  const spent = Math.round((Date.now() - job.createdAt) / 1000);
  return text(`${job.label}: ${job.status}${job.status === "running" ? ` ${Math.round(job.progress * 100)}%` : ""}${job.stage ? `, ${job.stage.toLowerCase()}` : ""}, ${spent}s so far. Call job_status with job "${job.id}" to wait for it. Reading and planning can go on meanwhile.`);
}
/** Runs light work and answers with its result, or with a job id when it takes too long for one call. */
export async function soon(kind: string, label: string, work: (c: JobContext) => Promise<Result>): Promise<Result> {
  return report(await wait(start(kind, label, work).id, MAX_WAIT));
}
/** Stops everything this process started. */
export async function stopAll() {
  const open = jobs().filter((j) => j.status === "queued" || j.status === "running");
  for (const j of open) cancel(j.id);
  await Promise.all(open.map((j) => wait(j.id, 3)));
}
