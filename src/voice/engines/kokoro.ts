/** Small, on this computer, the default: Kokoro-82M. It knows when it says each word, so nothing has to be listened to. */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { worker } from "../../analyze/index.ts";
import { BYTES, englishOnly, RATE } from "../engine.ts";
import type { Engine } from "../engine.ts";

/** The better voices of Kokoro-82M by its authors' own grades, best first. All 28 English ones work. */
export const VOICES: Record<string, string> = {
  af_heart: "woman, American, warm", af_bella: "woman, American, lively", bf_emma: "woman, British", af_nicole: "woman, American, whispering, slow",
  am_michael: "man, American, calm", am_fenrir: "man, American, deep", am_puck: "man, American, quick", bm_george: "man, British", bm_fable: "man, British", af_kore: "woman, American", af_sarah: "woman, American",
};
const OTHERS = "af_alloy af_aoede af_jessica af_nova af_river af_sky am_adam am_echo am_eric am_liam am_onyx am_santa bf_alice bf_isabella bf_lily bm_daniel bm_lewis".split(" ");
const Said = z.object({ takes: z.array(z.object({ start: z.number(), end: z.number() })), lines: z.array(z.object({ words: z.array(z.tuple([z.number(), z.number()]).nullable()) })) });

export const kokoro: Engine = {
  id: "kokoro", prefix: "", kind: "small local voice, Kokoro-82M", model: "kokoro-82m",
  async choose(voice, lines) {
    const ids = [...Object.keys(VOICES), ...OTHERS], v = voice.toLowerCase().replace(/^kokoro:?\s*/, "").replace(/[\s-]+/g, "_") || "af_heart", id = ids.includes(v) ? v : ids.find((x) => x.split("_")[1] === v);
    if (id) englishOnly(id, lines);
    return id;
  },
  async speak(takes, v, c) {
    const job = join(c.dir, "job.json"), out = join(c.dir, "voice.s16"), lines = takes.flat();
    let i = 0;
    await writeFile(job, JSON.stringify({ ...v, lines: lines.map((l) => l.text), numbers: lines.map((l) => l.n), takes: takes.map((t) => t.map(() => i++)) }));
    c.report(0.02, "Loading the voice");
    const said = Said.parse(await worker("speak", [job, out], { signal: c.signal, onProgress: (f) => c.report(0.05 + 0.9 * f, "Speaking") })), sound = await readFile(out);
    let k = 0;
    return { language: "en", takes: takes.map((t, n) => {
      const { start, end } = said.takes[n]!;
      return { sound: sound.subarray(Math.round(start * RATE) * BYTES, Math.round(end * RATE) * BYTES), lines: t.map((l) => ({ n: l.n, words: said.lines[k++]!.words.map((w): [number, number] | null => w && [w[0] - start, w[1] - start]) })) };
    }) };
  },
  credit: (voice) => ({ source: `Kokoro-82M voice ${voice}`, license: "synthetic voice, free to publish (model Apache-2.0)", creditRequired: false }),
};
