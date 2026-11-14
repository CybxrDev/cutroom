/** Finds media files in what the user pointed at. */
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";

const KNOWN = new Set("mp4 mov m4v mkv webm avi mts m2ts mpg mpeg mp3 wav m4a aac flac ogg opus aif aiff jpg jpeg png webp heic heif gif tiff bmp".split(" ").map((e) => `.${e}`));
const MOST = 60, DEEPEST = 3;

export async function mediaFiles(paths: string[]): Promise<{ files: string[]; skipped: string[] }> {
  const files: string[] = [], skipped: string[] = [];
  const walk = async (dir: string, depth: number) => {
    for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      if (e.name.startsWith(".")) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) { if (depth < DEEPEST) await walk(path, depth + 1); }
      else if (KNOWN.has(extname(e.name).toLowerCase())) files.push(path);
    }
  };
  for (const raw of paths) {
    // Paths dragged into a chat often arrive quoted, escaped or as a file link.
    const clean = raw.trim().replace(/^(['"])(.*)\1$/, "$2"), path = resolve((clean.startsWith("file://") ? decodeURIComponent(new URL(clean).pathname) : clean).replace(/^~(?=\/|$)/, homedir()));
    const s = await stat(path).catch(() => undefined) ?? await stat(path.replace(/\\(.)/g, "$1")).catch(() => undefined);
    if (s?.isDirectory()) { const before = files.length; await walk(path, 0); if (files.length === before) skipped.push(`${path}: no media files in this folder`); }
    else files.push(s && !(await stat(path).catch(() => undefined)) ? path.replace(/\\(.)/g, "$1") : path);
  }
  if (files.length > MOST) throw new Error(`That is ${files.length} files. Import at most ${MOST} at a time: choose a smaller folder, or list the files.`);
  return { files: [...new Set(files)], skipped };
}
