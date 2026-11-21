/** The voices that come with macOS, for drafts and for other languages. */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpeg, run } from "../../core/ffmpeg.ts";
import { RATE, respelled } from "../engine.ts";
import type { Engine } from "../engine.ts";
import { listen } from "../sound.ts";

export const mac: Engine = {
  id: "mac", prefix: "say", kind: "voice of this Mac", model: "macos-say",
  tell: "This is a voice of macOS. Apple allows it for personal, non-commercial use only: fine for a draft, not for posting. Tell the user.",
  async choose(voice) {
    if (!/^say(:|$)/i.test(voice)) return undefined;
    if (process.platform !== "darwin") throw new Error('Voices that start with "say" are those of macOS. Use one of Kokoro\'s, such as af_heart.');
    const name = voice.replace(/^say:?/i, "").trim(), known = [...(await run("/usr/bin/say", ["-v", "?"])).stdout.toString().matchAll(/^(.+?)\s+([a-z]{2,3}_\w+)\s+#/gm)].map((m) => ({ name: m[1]!.trim(), language: m[2]! }));
    if (!name) return "say";
    const hit = known.find((v) => v.name.toLowerCase() === name.toLowerCase()) ?? known.find((v) => v.name.toLowerCase().startsWith(name.toLowerCase()));
    if (!hit) throw new Error(`This Mac has no voice "${name}". It has: ${known.filter((v) => !v.name.includes("(")).slice(0, 45).map((v) => `${v.name} [${v.language}]`).join(", ")}, among others.`);
    return `say:${hit.name}`;
  },
  async speak(takes, v, c) {
    const name = v.voice.replace(/^say:?/, ""), sounds: Buffer[] = [];
    for (const [i, lines] of takes.entries()) {
      const text = join(c.dir, "line.txt"), wav = join(c.dir, "line.wav"), raw = join(c.dir, "line.s16");
      // "[[" starts a command of the speech program.
      await writeFile(text, lines.map((l) => respelled(l.text, v.say).join(" ")).join(" ").replace(/\[\[|\]\]/g, " "));
      await run("/usr/bin/say", [...(name ? ["-v", name] : []), "-r", String(Math.round(180 * v.speed)), "-f", text, "-o", wav, "--file-format=WAVE", `--data-format=LEI16@${RATE}`], { ...(c.signal && { signal: c.signal }) });
      await ffmpeg(["-i", wav, "-ar", String(RATE), "-ac", "1", "-f", "s16le", raw]);
      sounds.push(await readFile(raw));
      c.report(0.05 + 0.5 * (i + 1) / takes.length, "Speaking");
    }
    return listen(takes, sounds, c);
  },
  credit: () => ({ source: "macOS voice", license: "not licensed for publishing: Apple allows its voices for personal, non-commercial use only", creditRequired: false }),
};
