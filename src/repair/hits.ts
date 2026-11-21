/** Moments that should fall on the music: the user's marks, and frames close enough together to mark one exactly. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { toSdr } from "../analyze/video.ts";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import { projectDir } from "../core/paths.ts";
import type { Media, Timeline } from "../core/schema.ts";
import { getMedia, getProject, getTimeline, readJson, serialize, writeJson } from "../core/store.ts";
import { clipSpans, outputToSource, sourceToOutput } from "../core/time.ts";

const Marks = z.array(z.object({ id: z.string(), mediaId: z.string(), /** Source seconds. */ at: z.number().nonnegative(), strong: z.boolean().optional() }));
/** A hit the user marked. It belongs to the footage, so it holds in every edit that shows that moment. */
export type UserHit = z.infer<typeof Marks>[number];
const file = (projectId: string) => join(projectDir(projectId), "hits.json");
export const userHits = async (projectId: string): Promise<UserHit[]> => (await readJson(file(projectId), Marks)) ?? [];

/** Marks closer than this are the same moment. */
const SAME = 0.05;
export type HitChange = { /** Output seconds of the version, as the player shows them. */ add: number; strong?: boolean } | { remove: string } | { /** The mark to move. */ move: string; to: number; strong?: boolean };
/**
 * The user's marks as they fall in one version, in output order: `t` is where to draw it. With a change, stores it first. A mark next to an old one
 * takes its place. Marks on footage that this version does not show are kept, but not listed.
 */
export async function hitMarks(projectId: string, outputId: string, version: number, change?: HitChange): Promise<(UserHit & { t: number; clip: string })[]> {
  const t = await getTimeline(projectId, outputId, version);
  if (change) {
    const project = await getProject(projectId);
    await serialize(`hits:${projectId}`, async () => {
      const marks = await userHits(projectId);
      if ("remove" in change) return writeJson(file(projectId), marks.filter((m) => m.id !== change.remove));
      const old = "move" in change ? marks.find((m) => m.id === change.move) : undefined, time = "move" in change ? change.to : change.add;
      if ("move" in change && !old) throw new Error("That mark no longer exists.");
      const spans = clipSpans(t), s = spans.find((x) => time >= x.start - 1e-6 && time < x.end);
      if (!s) throw new Error(`Nothing plays at ${time}s in version ${version}.`);
      if (s.clip.freeze || getMedia(project, s.clip.mediaId).kind !== "video") throw new Error("Nothing moves there, so there is no hit to mark. Mark it in moving footage.");
      // The player shows a whole frame at a time: the moment is when that frame came up.
      const { fps } = t.format, at = Math.round(outputToSource(s, Math.max(s.start, Math.floor(time * fps + 0.01) / fps)) * 1e4) / 1e4, near = old ?? marks.find((m) => m.mediaId === s.clip.mediaId && Math.abs(m.at - at) < SAME);
      // Never a used name again: another window may still show the mark that had it.
      const id = near?.id ?? `h${randomUUID().slice(0, 8)}`, strong = change.strong ?? near?.strong;
      await writeJson(file(projectId), Marks.parse([...marks.filter((m) => m !== near && !(m.mediaId === s.clip.mediaId && Math.abs(m.at - at) < 0.002)), { id, mediaId: s.clip.mediaId, at, ...(strong && { strong }) }]));
    });
  }
  return hitsShown(t, await userHits(projectId));
}
/** Where marks fall in an edit. Footage that plays twice shows its marks twice. */
export const hitsShown = (t: Timeline, marks: UserHit[]) => clipSpans(t).flatMap((s) => s.clip.freeze ? [] : marks.filter((m) => m.mediaId === s.clip.mediaId && m.at >= s.clip.in - 1e-3 && m.at < s.clip.out - 1e-3).map((m) => ({ ...m, clip: s.clip.id, t: Math.max(s.start, sourceToOutput(s, m.at)) }))).sort((a, b) => a.t - b.t);

const FONT = ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Helvetica.ttc"].find((f) => existsSync(f));
/** The longest stretch that is shown frame by frame. */
export const CLOSE = 2;
export type Close = { /** JPEG. */ image: Buffer; times: number[]; sound?: { rise: number; loudest: number } };
/** Frames of a short stretch with their exact source times, evenly spaced, and where the sound jumps up. */
export async function closeFrames(media: Media, start: number, end: number, count: number, signal?: AbortSignal): Promise<Close> {
  const tall = media.height! > media.width!, w = tall ? 260 : 390, h = Math.round(w * media.height! / media.width! / 2) * 2, columns = tall ? 6 : 4, o = signal ? { signal } : {};
  const dir = await mkdtemp(join(tmpdir(), "cutroom-close-"));
  try {
    await mkdir(join(dir, "f"));
    // Times are the frames' own, counted from the start of the file as everywhere else.
    const pick = Math.max(1, Math.round((end - start) * (media.fps ?? 30) / count)), from = Math.max(0, start - 0.001), ms = `round((t+${from.toFixed(6)})*1000)`;
    const { stderr } = await run(FFMPEG, ["-v", "info", "-nostdin", "-y", "-ss", from.toFixed(6), "-t", (end - from).toFixed(6), ...SAFE_INPUT, "-i", media.path, "-map", "0:V:0", "-fps_mode", "passthrough", "-frames:v", String(count),
      "-vf", `select='not(mod(n,${pick}))',showinfo,scale=${w}:${h},setsar=1,${toSdr(media.hdr)}format=rgb24,drawtext=${FONT ? `fontfile='${FONT}':` : ""}text='%{eif\\:floor(${ms}/1000)\\:d}.%{eif\\:mod(${ms}\\,1000)\\:d\\:3}':fontsize=24:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=6:x=8:y=8`, join(dir, "f", "%03d.png")], o);
    const times = [...stderr.matchAll(/Parsed_showinfo.*?pts_time:\s*(-?[\d.]+)/g)].map((m) => Math.round((Number(m[1]) + from) * 1000) / 1000).slice(0, count);
    if (!times.length) throw new Error(`No picture from ${start}s to ${end}s in "${media.name}".`);
    await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-i", join(dir, "f", "%03d.png"), "-vf", `tile=${Math.min(columns, times.length)}x${Math.ceil(times.length / columns)}:padding=4`, "-frames:v", "1", "-q:v", "3", join(dir, "sheet.jpg")], o);
    const image = await readFile(join(dir, "sheet.jpg")), sound = media.hasAudio ? await loudest(media, start, end, signal) : undefined;
    return { image, times, ...(sound && { sound }) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
/** Where the sound rises most and where it is loudest. Undefined when nothing stands out. */
async function loudest(media: Media, start: number, end: number, signal?: AbortSignal): Promise<Close["sound"]> {
  const RATE = 8000, STEP = 40, from = Math.max(0, start - 0.2);
  const { stdout } = await run(FFMPEG, ["-v", "error", "-nostdin", "-ss", from.toFixed(6), "-t", (end - from).toFixed(6), ...SAFE_INPUT, "-i", media.path, "-map", "0:a:0", "-af", `aresample=${RATE}:async=1:first_pts=0`, "-ac", "1", "-f", "s16le", "-"], signal ? { signal } : {});
  const level: number[] = [];
  for (let i = 0; i + STEP * 2 <= stdout.length; i += STEP * 2) { let n = 0; for (let k = 0; k < STEP; k++) n += (stdout.readInt16LE(i + 2 * k) / 32768) ** 2; level.push(10 * Math.log10(n / STEP + 1e-7)); }
  const mean = (a: number, b: number) => { const xs = level.slice(Math.max(0, a), b); return xs.reduce((n, x) => n + x, 0) / Math.max(1, xs.length); }, at = (i: number) => Math.round((from + i * STEP / RATE) * 1000) / 1000;
  const first = Math.round((start - from) * RATE / STEP);
  let rise = { i: -1, by: 0 }, top = { i: -1, level: -Infinity };
  for (let i = first; i < level.length - 3; i++) {
    const by = mean(i, i + 4) - mean(i - 16, i);
    if (by > rise.by) rise = { i, by };
    if (level[i]! > top.level) top = { i, level: level[i]! };
  }
  return rise.by > 5 && top.level > -50 ? { rise: at(rise.i), loudest: at(top.i) } : undefined;
}
