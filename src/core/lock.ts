import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { home } from "./paths.ts";

const BUSY = 5;
/** Takes a lock shared by every process on this Cutroom folder and returns its release. An SQLite lock on an empty file:
 * the system frees it when its process ends, however it ends, so there is no stale lock to detect. */
export async function takeLock(name: string, o: { pollMs: number; signal?: AbortSignal; onWait?: () => void }): Promise<() => void> {
  const dir = join(home(), ".locks");
  await mkdir(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${name.replace(/[^\w-]+/g, "_")}.db`), { timeout: 0 });
  for (;;) {
    try { o.signal?.throwIfAborted(); db.exec("BEGIN EXCLUSIVE"); return () => db.close(); } catch (e) {
      if (((e as { errcode?: number }).errcode ?? 0) % 256 !== BUSY) { db.close(); throw e; }
      try { o.onWait?.(); } catch (stop) { db.close(); throw stop; }
      await sleep(o.pollMs);
    }
  }
}
