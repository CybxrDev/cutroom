/** Larger, on this computer, optional: Chatterbox Turbo by Resemble AI, in a Python environment of its own. */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UV } from "../../analyze/worker.ts";
import { ffmpeg, run } from "../../core/ffmpeg.ts";
import { REPO } from "../../core/paths.ts";
import { BYTES, englishOnly, RATE, respelled } from "../engine.ts";
import type { Engine } from "../engine.ts";
import { listen } from "../sound.ts";

const DIR = join(REPO, "worker/larger"), PYTHON = join(DIR, ".venv/bin/python"), PROGRAM = join(DIR, "cutroom_larger.py");
export const LARGER = { model: "ResembleAI/chatterbox-turbo", file: "s3gen_meanflow.safetensors", python: PYTHON, fix: "cutroom setup --larger-voice (about 850 MB of programs and 3 GB of model)" };
/** Only `cutroom setup --larger-voice` calls this: nothing is downloaded because a voice was named. */
export async function installLarger() {
  await run(UV, ["sync", "--frozen", "--quiet", "--project", DIR]);
  await run(PYTHON, ["-I", PROGRAM, "download"]);
}
export const chatterbox: Engine = {
  id: "chatterbox", prefix: "chatterbox", kind: "larger local voice, Chatterbox Turbo", model: "chatterbox-turbo",
  async choose(voice, lines) {
    const m = /^chatterbox(?:[-_ ]turbo)?(?::\s*(.*))?$/i.exec(voice);
    if (!m) return undefined;
    if (m[1]) throw new Error(`Chatterbox has one voice here, the one that comes with the model: write only "chatterbox". Cutroom does not copy a voice from a recording.`);
    if (!existsSync(PYTHON)) throw new Error(`The larger voice is not installed. The user can add it with: ${LARGER.fix}. It wants a Mac with 16 GB of memory or more. Until then use a small voice, such as af_heart.`);
    englishOnly("chatterbox", lines);
    return "chatterbox";
  },
  async speak(takes, v, c) {
    const job = join(c.dir, "job.json"), out = join(c.dir, "voice.s16"), slow = join(c.dir, "speed.s16");
    await writeFile(job, JSON.stringify({ texts: takes.map((t) => t.map((l) => respelled(l.text, v.say).join(" ")).join(" ")) }));
    c.report(0.02, "Loading the larger voice");
    const { stdout } = await run(PYTHON, ["-I", PROGRAM, "speak", job, out], { ...(c.signal && { signal: c.signal }), onStderr: (l) => { const m = /^progress ([\d.]+)/.exec(l); if (m) c.report(0.02 + 0.55 * Number(m[1]), "Speaking"); } })
      .catch((e: Error) => { if (c.signal?.aborted) throw e; throw new Error(`The larger voice failed: ${e.message.trim().split("\n").filter((l) => !l.startsWith("progress ")).at(-1)}`); });
    const { texts } = JSON.parse(stdout.toString()) as { texts: [number, number][] }, all = await readFile(out), sounds: Buffer[] = [];
    for (const [a, b] of texts) {
      const sound = all.subarray(Math.round(a * RATE) * BYTES, Math.round(b * RATE) * BYTES);
      if (v.speed === 1) { sounds.push(sound); continue; }
      // The model has no speed of its own.
      await writeFile(out, sound); await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", out, "-af", `atempo=${v.speed}`, "-f", "s16le", slow]); sounds.push(await readFile(slow));
    }
    return listen(takes, sounds, c);
  },
  credit: () => ({ source: "Chatterbox Turbo by Resemble AI", license: "synthetic voice, free to publish (model MIT); carries Resemble AI's inaudible watermark", creditRequired: false }),
};
