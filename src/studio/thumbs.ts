/** Small preview pictures from rendered videos, kept in memory and made one at a time. */
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import type { RenderFile } from "./view.ts";

const cache = new Map<string, Promise<Buffer>>();
let tail: Promise<unknown> = Promise.resolve();

function cached(key: string, args: string[]): Promise<Buffer> {
  const hit = cache.get(key);
  if (hit) return hit;
  const made = tail.catch(() => {}).then(() => run(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-threads", "2", ...args, "-f", "image2pipe", "pipe:1"]))
    .then(({ stdout }) => { if (!stdout.length) throw new Error("No frame could be read from the video."); return stdout; });
  tail = made;
  cache.set(key, made);
  made.catch(() => cache.delete(key));
  if (cache.size > 60) cache.delete(cache.keys().next().value!);
  return made;
}
const id = (f: RenderFile) => `${f.path}:${f.mtimeMs}:${f.size}`;

export const poster = (f: RenderFile, duration: number) =>
  cached(`poster:${id(f)}`, ["-ss", String(Math.min(1, duration / 3)), ...SAFE_INPUT, "-i", f.path, "-frames:v", "1", "-vf", "scale=-2:192", "-c:v", "mjpeg", "-q:v", "4"]);

/** Evenly spaced frames in one grid. Long videos decode key frames only. */
export const strip = (f: RenderFile, duration: number, s: { count: number; columns: number; rows: number }) =>
  cached(`strip:${id(f)}:${s.count}`, [...(duration > 180 ? ["-skip_frame", "nokey"] : []), ...SAFE_INPUT, "-i", f.path, "-an",
    "-vf", `fps=${s.count}/${duration.toFixed(4)},scale=-2:180,tile=${s.columns}x${s.rows}`, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "5"]);

/** The sound as one grey picture on nothing. Longer videos get a wider one, so zooming in still shows separate hits. */
export const wave = (f: RenderFile, duration: number) =>
  cached(`wave:${id(f)}`, [...SAFE_INPUT, "-i", f.path, "-filter_complex", `[0:a]aformat=channel_layouts=mono,showwavespic=s=${Math.round(Math.min(16_000, Math.max(2000, duration * 100)))}x144:colors=0x8d9293:scale=sqrt`, "-frames:v", "1", "-c:v", "png"]);
