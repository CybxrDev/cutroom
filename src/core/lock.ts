import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { home } from "./paths.ts";

const BUSY = 5;
type Wait = { pollMs: number; signal?: AbortSignal | undefined; onWait?: (() => void) | undefined };
/** An SQLite lock on an empty file: the system frees it when its process ends, however it ends, so there is no stale lock to detect. */
async function hold(dir: string, name: string, shared: boolean, o: Wait): Promise<() => void> {
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${name.replace(/[^\w-]+/g, "_")}.db`), { timeout: 0 });
  for (;;) {
    try { o.signal?.throwIfAborted(); if (shared) { db.exec("BEGIN"); db.prepare("SELECT count(*) FROM sqlite_master").get(); } else db.exec("BEGIN EXCLUSIVE"); return () => db.close(); } catch (e) {
      if (((e as { errcode?: number }).errcode ?? 0) % 256 !== BUSY) { db.close(); throw e; }
      if (db.isTransaction) db.exec("ROLLBACK");
      try { o.onWait?.(); } catch (stop) { db.close(); throw stop; }
      await sleep(o.pollMs);
    }
  }
}
/** Everyone who writes for a moment passes this gate, many at a time. Moving the folder shuts it. Work that takes long does not: a move waits for "heavy" itself. */
const GATE = "gate", LONG = new Set(["heavy", "studio"]);
/** Takes a lock shared by every process on this Cutroom folder and returns its release. */
export async function takeLock(name: string, o: { pollMs: number; signal?: AbortSignal; onWait?: () => void }): Promise<() => void> {
  for (;;) {
    const at = home(), dir = join(at, ".locks"), pass = LONG.has(name) ? undefined : await hold(dir, GATE, true, o);
    let own: () => void;
    try { own = await hold(dir, name, false, o); } catch (e) { pass?.(); throw e; }
    let same = false;
    try { same = home() === at; } finally { if (!same) { own(); pass?.(); } }
    // The folder was moved while this waited: the lock that counts is in the new one.
    if (same) return () => { own(); pass?.(); };
  }
}
/** Shuts out everyone else who writes to a folder: with the gate, and with each lock there is, for versions of Cutroom that know no gate. */
export async function shut(folder: string, o: Wait): Promise<() => void> {
  const { readdir } = await import("node:fs/promises"), dir = join(folder, ".locks"), rank = (n: string) => n.startsWith("output_") ? 0 : n.startsWith("project_") ? 2 : n === "projects" ? 3 : 1, held: (() => void)[] = [];
  const free = () => held.splice(0).forEach((f) => f());
  try {
    held.push(await hold(dir, GATE, false, o));
    const names = [...new Set([...(await readdir(dir)).filter((n) => n.endsWith(".db")).map((n) => n.slice(0, -3)), "projects"])].filter((n) => n !== GATE && !LONG.has(n)).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
    for (const n of names) held.push(await hold(dir, n, false, o));
  } catch (e) { free(); throw e; }
  return free;
}
/** The lock for long work of a folder that need not be the one in use. */
export const holdHeavy = (folder: string, o: Wait) => hold(join(folder, ".locks"), "heavy", false, o);
