import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { FFMPEG, run } from "../core/ffmpeg.ts";
import { download } from "./net.ts";
import { cacheDir, hash, inPairs, loadPreview } from "./preview.ts";
import { findItem } from "./search.ts";
import type { StockResult } from "./types.ts";
import { verifyMedia } from "./verify.ts";

const FONT = ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"].find((f) => existsSync(f));
const W = 380, H = 300, LINE = 34;

/** One JPEG of numbered previews. Number n is results[n - 1]. Results whose preview cannot be loaded keep their number on a grey tile. */
export async function previewSheet(results: StockResult[], o: { signal?: AbortSignal } = {}): Promise<{ file: string; tiles: { n: number; ref: string }[]; missing: number[] }> {
  const shown = results.slice(0, 40), missing: number[] = [];
  if (!shown.length) throw new Error("There are no results to show. Search first.");
  await mkdir(cacheDir(), { recursive: true });
  const tmp = await mkdtemp(join(cacheDir(), "sheet-")), signal = o.signal ? { signal: o.signal } : {};
  const tile = async (r: StockResult, i: number) => {
    const raw = join(tmp, `raw-${i}`), out = join(tmp, `${String(i).padStart(3, "0")}.png`);
    const kind = ["image", "video", "gif", "meme"].includes(r.kind) ? r.kind : "image";
    const label = `${kind}${r.duration ? ` ${Math.round(Number(r.duration))}s` : ""}  ${Number(r.width)}x${Number(r.height)}`;
    const font = FONT ? `fontfile='${FONT}':` : "";
    const text = `drawtext=${font}text='${i + 1}':fontsize=34:fontcolor=white:box=1:boxcolor=black@0.8:boxborderw=8:x=10:y=10,drawtext=${font}text='${label}':fontsize=19:fontcolor=white:x=10:y=${H + 8}`;
    const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease,setsar=1,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x202020,pad=${W}:${H + LINE}:0:0:color=black`;
    try {
      let picture: string | undefined = raw;
      if (r.source === "giphy") { // may not be stored
        await download(r.previewUrl, raw, { maxBytes: 12e6, timeoutMs: 15_000, ...signal });
        await verifyMedia(raw, o.signal);
      } else picture = await loadPreview(r, await findItem(r.ref).catch(() => undefined), o.signal);
      if (!picture) throw new Error("no preview");
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", "-i", picture, "-frames:v", "1", "-vf", `${fit},format=rgb24,${text}`, out], signal);
    } catch {
      o.signal?.throwIfAborted();
      missing.push(i + 1);
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", `color=0x404040:s=${W}x${H + LINE}`, "-frames:v", "1", "-vf", `format=rgb24,drawtext=${font}text='no preview':fontsize=24:fontcolor=white:x=(w-tw)/2:y=(h-th)/2,${text}`, out], signal);
    }
    await rm(raw, { force: true });
  };
  try {
    await inPairs(shown, tile);
    const columns = Math.min(4, shown.length), part = join(tmp, "sheet.jpg"), file = join(cacheDir(), `sheet-${hash(shown.map((r) => r.ref).join("\n"))}.jpg`);
    await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-i", join(tmp, "%03d.png"), "-vf", `tile=${columns}x${Math.ceil(shown.length / columns)}:padding=6:margin=6`, "-frames:v", "1", "-q:v", "4", part], signal);
    await rename(part, file);
    return { file, tiles: shown.map((r, i) => ({ n: i + 1, ref: r.ref })), missing: missing.sort((a, b) => a - b) };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
