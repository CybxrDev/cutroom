import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";

const FONT = ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"].find((f) => existsSync(f));
/** filter takes the raw frame. cwd is where a colour table named in the filter lies. extra inputs follow as [1:v], [2:v] when `graph` is used instead. */
export type Tile = { file: string; t: number; label: string; filter?: string; cwd?: string };
/** Rows of tiles as one JPEG, for an assistant to compare by eye: the same moments before and after. */
export async function tileSheet(out: string, rows: Tile[][], o: { height?: number; signal?: AbortSignal } = {}): Promise<string> {
  const high = o.height ?? 300;
  await mkdir(dirname(out), { recursive: true });
  const tmp = await mkdtemp(join(dirname(out), "tiles-"));
  const draw = async (tile: Tile, at: string) => {
    const label = `drawtext=${FONT ? `fontfile='${FONT}':` : ""}text='${tile.label.replace(/[^\w .+-]/g, " ")}':fontsize=20:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=5:x=6:y=6`;
    for (const back of [0, 0.2, 1]) {
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", /* Still images cannot be searched, not even for their start. */ ...(tile.t > back ? ["-ss", (tile.t - back).toFixed(4)] : []), ...SAFE_INPUT, "-i", tile.file, "-map", "0:V:0", "-frames:v", "1",
        "-vf", `${tile.filter ? `${tile.filter},` : ""}scale=-2:${high}:flags=area,setsar=1,${label},pad=iw+4:ih+4,format=yuvj420p`, at], { signal: o.signal, cwd: tile.cwd });
      if (existsSync(at)) return at;
    }
    throw new Error(`No picture at ${tile.t}s for the comparison.`);
  };
  try {
    const all = rows.flatMap((r, y) => r.map((t, x) => ({ t, at: join(tmp, `${y}-${String(x).padStart(2, "0")}.png`) })));
    for (let i = 0; i < all.length; i += 3) await Promise.all(all.slice(i, i + 3).map((x) => draw(x.t, x.at)));
    const partial = join(tmp, "sheet.jpg"), names = rows.map((r, y) => r.map((_, x) => join(tmp, `${y}-${String(x).padStart(2, "0")}.png`)));
    // Rows may hold tiles of different shapes, so each tile is placed by the sizes of those before it.
    const tiles = names.flat(), first = rows.map((_, y) => rows.slice(0, y).reduce((k, r) => k + r.length, 0));
    const layout = rows.flatMap((r, y) => r.map((_, x) => `${r.slice(0, x).map((_, k) => `w${first[y]! + k}`).join("+") || "0"}_${first.slice(0, y).map((k) => `h${k}`).join("+") || "0"}`));
    await run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...tiles.flatMap((f) => ["-i", f]), "-filter_complex", tiles.length > 1 ? `${tiles.map((_, k) => `[${k}:v]`).join("")}xstack=inputs=${tiles.length}:layout=${layout.join("|")}:fill=black[o]` : "[0:v]null[o]",
      "-map", "[o]", "-frames:v", "1", "-q:v", "3", partial], { signal: o.signal });
    await rename(partial, out);
    return out;
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
