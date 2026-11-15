import { existsSync } from "node:fs";
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";
import type { ContactSheet } from "./types.ts";
import { toSdr } from "./video.ts";

const FONT = ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"].find((f) => existsSync(f));
export const sheetTimes = (start: number, end: number, count: number) =>
  Array.from({ length: count }, (_, i) => Math.round((start + ((i + 0.5) * (end - start)) / count) * 100) / 100);

/** Tiles with their source time in seconds, read left to right, top to bottom. */
export async function makeSheet(media: Media, source: string, dir: string, out: string, times: number[], signal?: AbortSignal): Promise<ContactSheet> {
  const portrait = media.height! > media.width!, columns = Math.min(times.length, portrait ? 6 : 4), rows = Math.ceil(times.length / columns);
  const w = portrait ? 260 : 390, h = Math.round((w * media.height!) / media.width! / 2) * 2;
  const tmp = await mkdtemp(join(dir, "tiles-"));
  const frame = async (t: number, i: number) => {
    const file = join(tmp, `${String(i).padStart(3, "0")}.png`);
    const label = `drawtext=${FONT ? `fontfile='${FONT}':` : ""}text='${t.toFixed(1)}s':fontsize=26:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=6:x=8:y=8`;
    // The last frame can sit a little before the stated end.
    for (const back of media.kind === "image" ? [0] : [0, 0.2, 1]) {
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...(media.kind === "image" ? [] : ["-ss", String(Math.max(0, t - back))]), ...SAFE_INPUT, "-i", source,
        "-map", "0:V:0", "-frames:v", "1", "-vf", `scale=${w}:${h},setsar=1,${toSdr(media.hdr && source === media.path)}format=rgb24,${label}`, file], signal ? { signal } : {});
      if (existsSync(file)) return;
    }
    throw new Error(`No picture at ${t}s in "${media.name}".`);
  };
  try {
    for (let i = 0; i < times.length; i += 3) await Promise.all(times.slice(i, i + 3).map((t, k) => frame(t, i + k)));
    if ((await readdir(tmp)).length !== times.length) throw new Error("Some frames could not be read.");
    const partial = join(tmp, "sheet.jpg");
    await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-i", join(tmp, "%03d.png"), "-vf", `tile=${columns}x${rows}:padding=4`, "-frames:v", "1", "-q:v", "4", partial], signal ? { signal } : {});
    await rename(partial, out);
    return { file: out, times, columns, rows };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
