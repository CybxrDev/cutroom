/** Finds music that competes with the voice. */
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SAFE_INPUT } from "../core/ffmpeg.ts";
import { home } from "../core/paths.ts";
import type { Media, Project, Timeline, Transcript } from "../core/schema.ts";
import { readJson, writeJson } from "../core/store.ts";
import { outputDuration, resolveAnchor } from "../core/time.ts";
import type { OutputWord } from "../core/time.ts";
import { DUCK, measureLoudness, VOICE_LUFS } from "../render/audio.ts";
import { plural } from "./text.ts";

/** Below the voice by less than this, music makes words hard to follow. */
const LEAST = 6, GOOD = 15;
const Measured = z.object({ lufs: z.number().min(-70).max(20).nullable() });
/** The two minutes that play first stand for the rest. Kept, because the same music is reviewed again with every revision. */
async function loudnessOf(m: Media, from: number): Promise<number | undefined> {
  const s = await stat(m.path), key = createHash("sha256").update(JSON.stringify([m.path, s.size, s.mtimeMs, from])).digest("hex").slice(0, 20), file = join(home(), "cache", "loudness", `${key}.json`);
  const had = await readJson(file, Measured).catch(() => undefined);
  if (had) return had.lufs ?? undefined;
  const { lufs } = await measureLoudness(["-ss", String(from), "-t", "120", ...SAFE_INPUT, "-i", m.path]);
  await writeJson(file, { lufs: lufs ?? null } satisfies z.infer<typeof Measured>);
  return lufs;
}
/** The render brings speech to a fixed loudness, so music can be compared with it before anything is rendered. */
export async function loudMusic(project: Project, t: Timeline, words: OutputWord[], transcripts: Map<string, Transcript>): Promise<string[]> {
  const total = outputDuration(t), out: string[] = [];
  for (const m of t.audio.music) {
    const at = resolveAnchor(t, m.at, transcripts), media = project.media.find((x) => x.id === m.mediaId);
    if (at === undefined || !media || !m.volume) continue;
    const under = words.filter((w) => w.end > at && w.start < at + (m.duration ?? total)).length;
    const lufs = under ? await loudnessOf(media, m.in).catch(() => undefined) : undefined;
    if (lufs === undefined) continue;
    const below = VOICE_LUFS - (lufs + 20 * Math.log10(m.volume * (m.duck ? DUCK : 1)));
    if (below >= LEAST) continue;
    const better = Math.max(0.01, m.volume * 10 ** ((below - GOOD) / 20));
    out.push(`Music ${m.id} is ${below < 0 ? `${(-below).toFixed(0)} dB louder than` : below < 1 ? "as loud as" : `only ${below.toFixed(0)} dB quieter than`} the speech over it (${plural(under, "word")}). Set its volume to about ${+better.toPrecision(2)}${m.duck ? "" : ", or turn duck on"}.`);
  }
  return out;
}
