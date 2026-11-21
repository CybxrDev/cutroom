/**
 * Studio as a process of its own, so that its links outlive the assistant session that gave them. One runs per Cutroom folder.
 * It is found through a file that only the user can read, and is asked to stop with the token in it: nothing here ever sends
 * a signal to a process, so a program that took over a process id or a port cannot be hit by mistake.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { cancelJob, listJobs, waitJob } from "../core/jobs.ts";
import { takeLock } from "../core/lock.ts";
import { fixedHome, home, REPO } from "../core/paths.ts";
import { readJson } from "../core/store.ts";
import { APP, DEFAULT_PORT, linkFrom, startStudio } from "./server.ts";
import type { Studio, StudioOptions } from "./server.ts";

/** Long enough to mark notes the morning after. Time asleep does not count. */
export const IDLE_HOURS = 12;
const READY = 45_000;
export type StudioAt = Pick<Studio, "url" | "port" | "link">;
const at = (port: number): StudioAt => { const url = `http://127.0.0.1:${port}`; return { url, port, link: linkFrom(url) }; };

const State = z.object({ pid: z.number().int().positive(), port: z.number().int().min(1).max(65535), token: z.string().min(32), code: z.string() });
type State = z.infer<typeof State>;
const stateFile = () => join(home(), ".locks", "studio.json"), logFile = () => join(home(), "cache", "studio.log");
const readState = () => readJson(stateFile(), State).catch(() => undefined);

/** Names the code on disk, so that a Studio started before an update is noticed. */
export async function codeId(): Promise<string> {
  const files = (await Promise.all(["src", "studio-ui"].map(async (d) => (await readdir(join(REPO, d), { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))))).flat()
    .filter((f) => !/\.test\.ts$|\/(dist|node_modules)\//.test(f)).concat(join(REPO, "package.json")).sort();
  const h = createHash("sha256");
  for (const body of await Promise.all(files.map((f) => readFile(f)))) h.update(`${body.length}:`).update(body);
  return h.digest("hex").slice(0, 16);
}

type Ping = { pid: number; code: string };
/** What answers on a port: a Studio for this folder, something else, or nothing. "silent" may be a Studio that hangs. */
async function ping(port: number): Promise<Ping | "other" | "silent" | "nothing"> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000), redirect: "error" }), p = await r.json() as { app?: string; home?: string } & Partial<Ping>;
    return p.app === APP && p.home === resolve(home()) && p.pid && p.code ? { pid: p.pid, code: p.code } : "other";
  } catch (e) {
    if ((e as Error).name === "TimeoutError") return "silent";
    return ((e as Error).cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED" ? "nothing" : "other";
  }
}
async function find(): Promise<(State & { running: string }) | undefined> {
  const s = await readState(), p = s && await ping(s.port);
  return p && typeof p === "object" && p.pid === s.pid ? { ...s, running: p.code } : undefined;
}

/** Set in the Studio process itself. */
let here: StudioAt | undefined;
/** The Studio for this folder. Starts one when none runs, and replaces one whose code is older than what is on disk. */
export async function ensureStudio(o: { port?: number } = {}): Promise<StudioAt & { started: boolean }> {
  if (here) return { ...here, started: false };
  const usable = async () => { const s = await find(); return s?.running === await codeId() ? { ...at(s.port), started: false } : undefined; };
  const quick = await usable();
  if (quick) return quick;
  const deadline = Date.now() + READY + 15_000;
  const release = await takeLock("studio", { pollMs: 100, onWait: () => { if (Date.now() > deadline) throw new Error("Another Cutroom process has been starting Studio for a long time. Try again."); } });
  try {
    const now = await usable();
    if (now) return now;
    // An older one gives up its port, so links that were handed out go on working, and ends once its renders are done.
    const old = await find();
    if (old) await ask(old, true).catch(() => {});
    return { ...at(await launch(o.port ?? old?.port ?? DEFAULT_PORT)), started: true };
  } finally { release(); }
}
async function launch(port: number): Promise<number> {
  mkdirSync(join(home(), "cache"), { recursive: true });
  const log = openSync(logFile(), "w", 0o600);
  let ended: string | undefined;
  // In its own session, away from the folder and terminal of whoever asked: closing those does not end it.
  const child = spawn(process.execPath, [join(REPO, "src/cli.ts"), "studio", "--foreground", "--no-open", "--port", String(port)], { cwd: REPO, detached: true, stdio: ["ignore", log, log],
    // Set only when it was set here: the user's own choice of a folder is read from the settings, and can change while Studio runs.
    env: { ...process.env, ...(fixedHome() && { CUTROOM_HOME: resolve(home()) }) } });
  closeSync(log);
  child.once("error", (e) => { ended = e.message; }).once("exit", () => { ended ??= ""; });
  child.unref();
  for (const limit = Date.now() + READY; ended === undefined && Date.now() < limit; await sleep(80)) {
    const s = await readState();
    if (s && s.pid === child.pid && (await find())?.pid === child.pid) return s.port;
  }
  const said = (ended || (await readFile(logFile(), "utf8").catch(() => ""))).trim().split("\n").slice(-3).join(" ").slice(0, 400);
  throw new Error(`${ended === undefined ? `it was not ready after ${READY / 1000}s` : "it ended at once"}${said ? `: ${said}` : ""}. Try "cutroom studio --foreground" to see more.`);
}

/** Asks a Studio to stop and waits until its port is free. */
async function ask(s: State, finish: boolean) {
  const r = await fetch(`http://127.0.0.1:${s.port}/api/stop`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: s.token, finish }), signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!r.ok) throw new Error(`Studio refused to stop (${r.status}).`);
  for (const limit = Date.now() + 10_000; Date.now() < limit; await sleep(50)) { const p = await ping(s.port); if (typeof p !== "object" || p.pid !== s.pid) return; }
  throw new Error("Studio did not stop within 10 seconds.");
}
/** Ends the Studio of this folder, with any render it is running. False when there is none. */
export async function stopStudio(): Promise<boolean> {
  const s = await readState();
  if (!s) return false;
  if (await ping(s.port) === "silent") throw new Error(`Something on port ${s.port} does not answer, probably a Studio that hangs. Cutroom does not end processes by force. If process ${s.pid} is "node ... cli.ts studio", end it in Activity Monitor.`);
  const found = await find();
  if (!found) { await rm(stateFile(), { force: true }); return false; }
  await ask(found, false);
  return true;
}

export type ServeOptions = Pick<StudioOptions, "port" | "onRender" | "appDir"> & { idleMs?: number; tickMs?: number };
/** Runs Studio in this process until it is asked to stop, or nobody has looked at it for a long time. `ended` says why. */
export async function serveStudio(o: ServeOptions): Promise<StudioAt & { ended: Promise<string>; stop: () => Promise<void> }> {
  const running = await find();
  if (running && running.running === await codeId()) throw new Error(`Studio is already running at ${at(running.port).url}. End it with: cutroom studio --stop`);
  if (running) await ask(running, true);
  const code = await codeId(), token = randomBytes(32).toString("hex"), idleMs = o.idleMs ?? IDLE_HOURS * 3_600_000, tickMs = o.tickMs ?? 30_000;
  const working = () => listJobs().filter((j) => j.status === "queued" || j.status === "running");
  let stopping: Promise<void> | undefined, say = (_: string) => {}, timer: NodeJS.Timeout | undefined;
  const ended = new Promise<string>((r) => { say = r; });
  const mineStill = async () => (await readState())?.pid === process.pid;
  const stop = (why: string, finish: boolean) => stopping ??= (async () => {
    clearInterval(timer);
    // First the file, then the port: whoever starts the next Studio waits for the port and then writes its own file.
    if (await mineStill()) await rm(stateFile(), { force: true });
    await studio.close();
    here = undefined;
    if (!finish) for (const j of working()) cancelJob(j.id);
    await Promise.all(working().map((j) => waitJob(j.id, finish ? 6 * 3_600_000 : 4000)));
    say(why);
  })();
  // The file that says where Studio is goes along when the folder moves, so links and other processes still find it.
  const moved = async (from: string) => { const old = join(from, ".locks", "studio.json"), s = await readJson(old, State).catch(() => undefined); if (stopping) return; await write(); if (s?.pid === process.pid) await rm(old, { force: true }); };
  const studio = await startStudio({ ...o, control: { code, token, stop: (finish) => void stop("asked to", finish), moved: (from) => void moved(from).catch(() => {}) } });
  here = at(studio.port);
  const write = async () => { await mkdir(join(home(), ".locks"), { recursive: true }); const tmp = `${stateFile()}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify({ pid: process.pid, port: studio.port, token, code } satisfies State), { mode: 0o600 }); await rename(tmp, stateFile()); };
  await write();

  let idle = 0, last = Date.now();
  timer = setInterval(() => void (async () => {
    // A tick that comes late means the computer slept, and that is not a user staying away.
    const now = Date.now(), passed = Math.min(now - last, tickMs * 2);
    last = now;
    idle = studio.viewers() || working().length || now - studio.lastRequest() < tickMs ? 0 : idle + passed;
    if (!existsSync(home())) return stop("its folder is gone", false);
    const s = await readState();
    if (s && s.pid !== process.pid) return stop("another Studio took over", true);
    if (!s && !stopping) await write();
    if (idle >= idleMs) await stop("nobody was watching", true);
  })().catch(() => {}), tickMs);
  return { ...here, ended, stop: () => stop("closed", false) };
}
