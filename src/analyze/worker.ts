import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { REPO } from "../core/paths.ts";
import { run } from "../core/ffmpeg.ts";

const DIR = join(REPO, "worker");
const PYTHON = join(DIR, ".venv/bin/python");
// Apps started from the Dock do not have Homebrew on PATH.
export const UV = ["/opt/homebrew/bin/uv", "/usr/local/bin/uv", join(homedir(), ".local/bin/uv"), join(homedir(), ".cargo/bin/uv")].find((f) => existsSync(f)) ?? "uv";

let ready: Promise<void> | undefined;
/** Voice work and repairs have programs of their own; speech recognition and faces share the third. */
const PROGRAM: Record<string, string> = {
  speak: "cutroom_voice.py", words: "cutroom_voice.py",
  ...Object.fromEntries(["colours", "motion", "warp", "people", "key", "beats"].map((c) => [c, "cutroom_repair.py"])),
};
/** Creates or updates the locked Python environment. The first run downloads about 350MB. */
export function setupWorker(): Promise<void> {
  ready ??= run(UV, ["sync", "--frozen", "--quiet", "--project", DIR]).then(() => {}, (e: unknown) => {
    ready = undefined;
    throw new Error(`Could not set up the speech worker. Install uv ("brew install uv"), check the internet connection, then retry. ${e instanceof Error ? e.message : e}`);
  });
  return ready;
}

export async function worker<T>(command: string, args: string[], o: { signal?: AbortSignal | undefined; onProgress?: (f: number) => void } = {}): Promise<T> {
  await setupWorker();
  try {
    const { stdout } = await run(PYTHON, ["-I", join(DIR, PROGRAM[command] ?? "cutroom_worker.py"), command, ...args], {
      ...(o.signal && { signal: o.signal }),
      onStderr: (line) => { const m = /^progress ([\d.]+)/.exec(line); if (m) o.onProgress?.(+m[1]!); },
    });
    return JSON.parse(stdout.toString()) as T;
  } catch (e) {
    if (o.signal?.aborted) throw e;
    // The last line of a Python traceback is the message; the rest is noise to an agent.
    const last = (e instanceof Error ? e.message : String(e)).trim().split("\n").filter((l) => !l.startsWith("progress ")).at(-1);
    throw new Error(`The ${command} worker failed: ${last}`);
  }
}
