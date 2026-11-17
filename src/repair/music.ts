import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { worker } from "../analyze/index.ts";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";
import { readJson, serialize, writeJson } from "../core/store.ts";
import { place } from "./prepare.ts";

const Measured = z.object({
  duration: z.number(), bpm: z.number().nullable(), steady: z.number(), beats: z.array(z.number()), strong: z.array(z.number()), bars: z.number(), drift: z.number(),
  changes: z.array(z.object({ t: z.number(), kind: z.enum(["drop", "break"]), size: z.number() })),
});
export type Beats = {
  duration: number; /** Beats per minute. It can be half or double of what the label says. */ bpm?: number;
  /** "no": there is nothing to cut on; beats is empty. */
  steady: "yes" | "unsure" | "no";
  /** Source times in the music. */
  beats: number[];
  /** First beats of bars, when they could be told apart. */
  bars: number[];
  /** Where the music gets clearly fuller (drop) or thinner (break), with the size in dB. */
  changes: { t: number; kind: "drop" | "break"; size: number }[];
  note: string;
};

export function readBeats(m: z.infer<typeof Measured>): Beats {
  const steady = m.steady >= 0.5 ? "yes" as const : m.steady >= 0.28 ? "unsure" as const : "no" as const, known = steady !== "no" && m.bars > 0.12;
  return {
    duration: m.duration, ...(m.bpm && steady !== "no" && { bpm: Math.round(m.bpm * 10) / 10 }), steady, beats: steady === "no" ? [] : m.beats, bars: known ? m.strong : [], changes: m.changes,
    note: steady === "no" ? "No steady beat was found: this is speech, a free or very soft piece, or silence. Cut on the picture or on the changes instead."
      : `${steady === "yes" ? "Steady beat" : "The beat is faint or irregular, so check a cut or two by ear"}. ${known ? "Bars are likely right." : "Which beat starts a bar could not be told."}`,
  };
}
/** Tempo, beats and drops of a music file. Takes about a second for a song and is kept. */
export async function findBeats(projectId: string, media: Media, o: { signal?: AbortSignal; track?: number } = {}): Promise<Beats> {
  if (!media.hasAudio) throw new Error(`"${media.name}" has no sound.`);
  const track = o.track ?? 0, file = join(await place(projectId, media, "beats", String(track)), "beats.json");
  return serialize(`repair:${file}`, async () => {
    const old = await readJson(file, Measured).catch(() => undefined);
    if (old) return readBeats(old);
    const tmp = await mkdtemp(join(tmpdir(), "cutroom-beats-"));
    try {
      const pcm = join(tmp, "sound.s16");
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...SAFE_INPUT, "-i", media.path, "-map", `0:a:${track}`, "-af", "aresample=22050:async=1:first_pts=0", "-ac", "1", "-t", "1800", "-f", "s16le", pcm], { signal: o.signal });
      const made = Measured.parse(await worker("beats", [pcm], { signal: o.signal }));
      await writeJson(file, made);
      return readBeats(made);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });
}

export type Shot = { /** Wished length in seconds. */ length: number; /** Longest possible, from the footage left. */ max?: number; /** Leave its length alone, such as a clip with speech. */ fixed?: boolean };
export type Snapped = { length: number; /** Seconds the cut after this shot moved. */ moved: number; on: "bar" | "beat" | "drop" | "none" };
/**
 * Lengths that put each cut on a beat. `music` is the music's own time when the edit starts. Drops and bars are preferred when they are near. A cut never
 * moves by more than half its shot, and shots with speech keep their length.
 */
export function snapCuts(shots: Shot[], b: Pick<Beats, "beats" | "bars" | "changes">, o: { music?: number; fps: number; shortest?: number }): Snapped[] {
  const from = o.music ?? 0, shortest = o.shortest ?? 0.35, bars = new Set(b.bars), drops = new Set(b.changes.filter((c) => c.kind === "drop").map((c) => c.t));
  // Drops lie on beats already, unless the beat is unknown.
  const marks = [...new Set([...b.beats, ...drops])].sort((x, y) => x - y).map((t) => ({ t: t - from, on: drops.has(t) ? "drop" as const : bars.has(t) ? "bar" as const : "beat" as const }));
  let at = 0;
  return shots.map((s) => {
    const wish = at + s.length, free = Math.min(s.length / 2, 1.5);
    // A beat of preference: a bar may be a little further away than a plain beat, a drop more so.
    const fits = s.fixed ? [] : marks.filter((m) => m.t - at >= shortest && m.t - at <= (s.max ?? Infinity) + 1e-6 && Math.abs(m.t - wish) <= free);
    const cost = (m: (typeof marks)[number]) => Math.abs(m.t - wish) - (m.on === "drop" ? 0.8 : m.on === "bar" ? 0.2 : 0);
    const best = fits.length ? fits.reduce((x, y) => cost(y) < cost(x) ? y : x) : undefined;
    // On the frame that shows as the beat sounds, never later than half a frame.
    const end = best ? Math.max(1, Math.round(best.t * o.fps - 0.1)) / o.fps : Math.round(wish * o.fps) / o.fps, length = Math.max(1 / o.fps, end - at);
    at += length;
    return { length: Math.round(length * 1e6) / 1e6, moved: Math.round((at - wish) * 1000) / 1000, on: best?.on ?? "none" };
  });
}
