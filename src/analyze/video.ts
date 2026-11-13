import { rename, rm } from "node:fs/promises";
import { ffmpeg, FFMPEG, run } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";

type Progress = { signal?: AbortSignal | undefined; onProgress?: (f: number) => void };
export type Picture = { shots: number[]; motion: number[] };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
/** Fits inside the given short side without enlarging. */
export const scaled = (m: Media, short: number) => {
  const k = Math.min(1, short / Math.min(m.width!, m.height!));
  return { w: even(m.width! * k), h: even(m.height! * k) };
};
/** Converts HDR to ordinary colours; resizing happens first because the conversion is slow. */
export const toSdr = (hdr: boolean) => hdr ? "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv," : "";

/** One decode gives the proxy, shot changes and motion (0.1s steps). */
export async function makeProxy(media: Media, file: string, o: Progress): Promise<Picture> {
  const { w, h } = scaled(media, 720), rate = media.fps ?? 30;
  const fps = rate > 31 ? rate / Math.ceil(rate / 31) : rate;
  const graph = `[0:V:0]fps=${fps}:start_time=0,scale=${w}:${h}:flags=bilinear,setsar=1,${toSdr(media.hdr)}format=yuv420p,split[p][q];`
    + `[q]scale=320:-2:flags=bilinear,scdet=threshold=100,metadata=print:file=-[s]`;
  const partial = `${file}.partial.mp4`;
  const go = (hardware: boolean) => ffmpeg([
    ...(hardware ? ["-hwaccel", "videotoolbox"] : []), "-i", media.path, "-filter_complex", graph,
    "-map", "[p]", ...(media.hasAudio ? ["-map", "0:a:0", "-af", "aresample=48000:async=1:first_pts=0", "-ac", "2", "-c:a", "aac", "-b:a", "128k"] : []),
    ...(hardware ? ["-c:v", "h264_videotoolbox", "-b:v", "3500k"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24"]),
    "-g", String(Math.max(1, Math.round(fps / 2))), "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-t", String(media.duration), "-map_metadata", "-1", "-movflags", "+faststart", partial,
    "-map", "[s]", "-f", "null", "-",
  ], { ...(o.signal && { signal: o.signal }), totalSeconds: media.duration, ...(o.onProgress && { onProgress: o.onProgress }) });
  try {
    let done;
    try { done = await go(true); } catch (e) { if (o.signal?.aborted) throw e; done = await go(false); }
    await rename(partial, file);
    return readPicture(done.stdout.toString());
  } finally { await rm(partial, { force: true }); }
}

export function readPicture(log: string): Picture {
  const shots: number[] = [], motion: number[] = [];
  let t = 0, before = 0;
  for (const line of log.split("\n")) {
    const time = /pts_time:([\d.]+)/.exec(line);
    if (time) { t = +time[1]!; continue; }
    const m = /scd\.(mafd|score)=([\d.]+)/.exec(line);
    if (!m) continue;
    const v = +m[2]!;
    if (m[1] === "mafd") { const i = Math.floor(t * 10); motion[i] = Math.max(motion[i] ?? 0, v); before = v; }
    else if (v >= 9 && before >= 9 && t > 0.1 && t - (shots.at(-1) ?? -1) >= 0.25) shots.push(Math.round(t * 1000) / 1000);
  }
  return { shots, motion: Array.from(motion, (v) => Math.round((v ?? 0) * 100) / 100) };
}

/** 16kHz mono samples whose first sample is source time 0, even when the sound starts late or has holes. */
export const extractSound = (media: Media, file: string, signal?: AbortSignal) =>
  run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-i", media.path, "-map", "0:a:0", "-af", "aresample=16000:async=1:first_pts=0,highpass=f=80",
    "-ac", "1", "-ar", "16000", "-t", String(media.duration), "-f", "s16le", file], signal ? { signal } : {});
