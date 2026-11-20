// Copies of footage in which chosen words cannot be heard, for an editor that would otherwise play the original sound.
import { open, rm } from "node:fs/promises";
import { SAFE_INPUT, ffmpeg } from "../core/ffmpeg.ts";
import type { Media, Timeline, Transcript } from "../core/schema.ts";
import type { Source } from "../render/probe.ts";
import { coverSound, maskSpans } from "../repair/index.ts";
import type { MaskSound } from "../repair/words.ts";

export type Cover = { start: number; end: number; sound: MaskSound };
/** Where words must not be heard, by media, in source time. */
export async function covers(t: Timeline, sources: Map<string, Source>, media: (id: string) => Media, words: (id: string) => Promise<Transcript["words"] | undefined>, signal?: AbortSignal): Promise<Map<string, Cover[]>> {
  const out = new Map<string, Cover[]>();
  for (const ms of Map.groupBy(t.audio.masks ?? [], (m) => `${m.sound} ${m.mediaId}`).values()) {
    const { mediaId, sound } = ms[0]!;
    if (!sources.get(mediaId)?.audio) continue;
    const said = await words(mediaId);
    if (!said) throw new Error(`Words of "${mediaId}" are to be covered, but it has no transcript to find them in. Import the file again, or remove the mask.`);
    out.set(mediaId, [...out.get(mediaId) ?? [], ...(await maskSpans(media(mediaId), said, ms.map((m) => m.word), signal ? { signal } : {})).map((s) => ({ start: s.start, end: s.end, sound }))]);
  }
  return out;
}

const RATE = 48_000;
/**
 * Writes one stretch of a file with the words covered in every audio track, and the tracks in their old order. Frame n of the copy is the
 * frame of the source at `from` plus n frames, so `from` should lie on a frame. Returns the file.
 */
export async function coveredCopy(src: Source, spans: Cover[], o: { from: number; to: number; channels: number[]; /** Frames per second as a fraction, for footage with a picture. */ rate?: string; frame?: number; tenBit?: boolean; out: string; signal?: AbortSignal | undefined }): Promise<string> {
  const stop = o.signal ? { signal: o.signal } : {}, length = o.to - o.from, count = Math.round(length * RATE), raw = o.channels.map((_, i) => `${o.out}.${i}.f32`);
  try {
    for (const [i, n] of o.channels.entries()) {
      const input = src.tracks.usable.includes(i) ? ["-ss", o.from.toFixed(6), "-t", (length + 0.1).toFixed(6), ...SAFE_INPUT, "-i", src.soundPath, "-map", `0:a:${i}`] : ["-f", "lavfi", "-i", `anullsrc=r=${RATE}:cl=${n === 1 ? "mono" : "stereo"}`];
      await ffmpeg([...input, "-af", `aresample=${RATE}:async=1:first_pts=0,apad,atrim=end_sample=${count}`, "-ac", String(n), "-ar", String(RATE), "-f", "f32le", raw[i]!], stop);
      const f = await open(raw[i]!, "r+");
      try {
        for (const s of spans) {
          const a = Math.max(0, Math.round((s.start - o.from) * RATE)), b = Math.min(count, Math.round((s.end - o.from) * RATE));
          if (b <= a) continue;
          const data = new Float32Array((b - a) * n), bytes = new Uint8Array(data.buffer), at = a * n * 4;
          await f.read(bytes, 0, bytes.length, at);
          coverSound(data, n, RATE, [{ start: 0, end: (b - a) / RATE }], s.sound);
          await f.write(bytes, 0, bytes.length, at);
        }
      } finally { await f.close(); }
    }
    const sound = raw.flatMap((r, i) => ["-f", "f32le", "-ar", String(RATE), "-ac", String(o.channels[i]), "-i", r]), first = o.rate ? 1 : 0;
    // Starting a third of a frame early makes sure that the frame at `from` is the first one, whatever the rounding in the file.
    const early = Math.min(o.from, (o.frame ?? 0) * 0.3), picture = o.rate ? ["-ss", (o.from - early).toFixed(6), "-t", (length + 0.2).toFixed(6), ...SAFE_INPUT, "-i", src.path] : [];
    await ffmpeg([...picture, ...sound, ...(o.rate ? ["-map", "0:V:0", "-vf", `fps=${o.rate}:start_time=0,scale='trunc(iw/2)*2':'trunc(ih/2)*2'`, "-frames:v", String(Math.max(1, Math.round(length / o.frame!))), ...(o.tenBit ? ["-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "13", "-g", "30", "-pix_fmt", "yuv420p"])] : []),
      ...raw.flatMap((_, i) => ["-map", `${i + first}:a:0`]), "-c:a", "pcm_s24le", "-map_metadata", "-1", o.out], stop);
    return o.out;
  } finally { await Promise.all(raw.map((r) => rm(r, { force: true }))); }
}
