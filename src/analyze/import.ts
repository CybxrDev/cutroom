import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { FFMPEG, FFPROBE, run } from "../core/ffmpeg.ts";
import { Media } from "../core/schema.ts";
import { getProject, updateProject } from "../core/store.ts";

type Stream = {
  codec_type: string; codec_name?: string; width?: number; height?: number; sample_aspect_ratio?: string;
  avg_frame_rate?: string; r_frame_rate?: string; color_transfer?: string; duration?: string; nb_frames?: string;
  disposition?: { attached_pic?: number }; tags?: Record<string, string>; side_data_list?: { rotation?: number }[];
};
type Probe = { streams?: Stream[]; format?: { format_name?: string; duration?: string } };
export type Probed = Pick<Media, "kind" | "duration" | "width" | "height" | "fps" | "hasAudio" | "hdr" | "audioTracks">;

const ratio = (s?: string, sep = "/") => { const [a, b] = (s ?? "").split(sep).map(Number); return a && b ? a / b : undefined; };
const STILL = new Set(["png", "mjpeg", "webp", "bmp", "tiff", "jpegxl", "gif", "hevc", "av1", "jpeg2000"]);

/** Reads what the rest of Cutroom needs to know about a file. Sizes are as displayed: rotation and pixel shape applied. */
export async function probe(file: string): Promise<Probed> {
  let p: Probe;
  try {
    p = JSON.parse((await run(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", "--", file])).stdout.toString()) as Probe;
  } catch (e) {
    if (/is not installed/.test(String(e))) throw e;
    throw new Error(`Cannot read "${file}": it is damaged, still being written, or not a media file. Try playing it, or export it again.`);
  }
  const streams = p.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic && s.width && s.height);
  const hasAudio = streams.some((s) => s.codec_type === "audio" && s.codec_name && s.codec_name !== "unknown");
  if (!video && !hasAudio) throw new Error(`"${file}" has no picture or sound to edit.`);

  const name = p.format?.format_name ?? "";
  const frames = Number(video?.nb_frames ?? 0);
  const still = !!video && !hasAudio && (/image2|_pipe$/.test(name)
    || (STILL.has(video.codec_name ?? "") && (Number(p.format?.duration ?? 0) === 0 || frames === 1)));
  try {
    await run(FFMPEG, ["-v", "error", "-nostdin", "-i", file, "-map", video ? "0:V:0" : "0:a:0", "-frames", "1", "-f", "null", "-"]);
  } catch {
    throw new Error(`Cannot decode "${file}": the file is damaged or uses a format this ffmpeg does not support. Export it as H.264 MP4 and import that.`);
  }
  let duration = still ? 0 : Number(p.format?.duration ?? 0) || Math.max(0, ...streams.map((s) => Number(s.duration ?? 0) || 0));
  if (!still && !duration) duration = await measure(file); // browser recordings have no duration
  if (!still && !duration) throw new Error(`"${file}" is empty: it has no playable length.`);

  const audioTracks = await usableTracks(file, streams.filter((s) => s.codec_type === "audio"));
  const size = video && (() => {
    const w = Math.round(video.width! * (ratio(video.sample_aspect_ratio, ":") ?? 1)), h = video.height!;
    const turn = Math.abs(Math.round(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0)) % 180;
    return turn === 90 ? { width: h, height: w } : { width: w, height: h };
  })();
  const fps = !still && video ? ratio(video.avg_frame_rate) ?? ratio(video.r_frame_rate) : undefined;
  return {
    kind: still ? "image" : video ? "video" : "audio", duration, hasAudio, ...size,
    ...(audioTracks && { audioTracks }), ...(fps && { fps: Math.round(fps * 1000) / 1000 }),
    hdr: video?.color_transfer === "smpte2084" || video?.color_transfer === "arib-std-b67",
  };
}

/** The tracks of a file with several, leaving out any this ffmpeg cannot decode (iPhones add a spatial one). */
async function usableTracks(file: string, tracks: Stream[]): Promise<Media["audioTracks"]> {
  if (tracks.length < 2) return undefined;
  const found = await Promise.all(tracks.map(async (s, index) => {
    const works = await run(FFMPEG, ["-v", "error", "-nostdin", "-xerror", "-i", file, "-map", `0:a:${index}`, "-frames:a", "1", "-f", "null", "-"]).then(() => true, () => false);
    const title = [s.tags?.title, s.tags?.name, s.tags?.handler_name].find((t) => t && !/handler|core media|^sound/i.test(t));
    return works ? [{ index, ...(title && { title: title.slice(0, 80) }) }] : [];
  }));
  return found.flat();
}

async function measure(file: string): Promise<number> {
  const { stderr } = await run(FFMPEG, ["-nostdin", "-i", file, "-map", "0", "-c", "copy", "-f", "null", "-"]);
  const m = [...stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
  return m ? +m[1]! * 3600 + +m[2]! * 60 + +m[3]! : 0;
}

/** Registers a file, referenced in place. The same path returns the existing entry; a role given then replaces the old one. */
export async function importMedia(projectId: string, path: string, role?: Media["role"]): Promise<Media> {
  await getProject(projectId);
  const wanted = resolve(path.replace(/^~(?=\/|$)/, homedir()));
  let file: string;
  try {
    file = await realpath(wanted);
    if (!(await stat(file)).isFile()) throw new Error("directory");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") throw new Error(`No permission to read "${wanted}". Allow this app to access the folder in System Settings > Privacy & Security > Files and Folders.`);
    throw new Error(code === "ENOENT" ? `File not found: "${wanted}". Check the path; it must be absolute or start with ~.` : `"${wanted}" is not a file. Import each file by its own path.`);
  }
  const reuse = async () => {
    const known = (await getProject(projectId)).media.find((m) => m.path === file);
    if (!known || !role || known.role === role) return known;
    await updateProject(projectId, (p) => { p.media.find((m) => m.path === file)!.role = role; });
    return { ...known, role };
  };
  const known = await reuse();
  if (known) return known;
  const info = await probe(file);
  let result: Media | undefined;
  await updateProject(projectId, (p) => {
    result = p.media.find((m) => m.path === file);
    if (result) return;
    const n = Math.max(0, ...p.media.map((m) => Number(/^m(\d+)$/.exec(m.id)?.[1] ?? 0))) + 1;
    result = Media.parse({ id: `m${n}`, path: file, name: basename(file), ...info, ...(role && { role }) });
    p.media.push(result);
  });
  return result!;
}
