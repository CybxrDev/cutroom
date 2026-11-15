import { rename, rm } from "node:fs/promises";
import { ffmpeg, FFMPEG, FFPROBE, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";

type Progress = { signal?: AbortSignal | undefined; onProgress?: (f: number) => void };
export type Picture = { shots: number[]; motion: number[] };

/** Audio tracks to listen to, by index. */
export const tracksOf = (m: Media): number[] => !m.hasAudio ? [] : m.audioTracks?.length ? m.audioTracks.map((t) => t.index) : [0];

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
/** Fits inside the given short side without enlarging. */
export const scaled = (m: Media, short: number) => {
  const k = Math.min(1, short / Math.min(m.width!, m.height!));
  return { w: even(m.width! * k), h: even(m.height! * k) };
};
/** Converts HDR to ordinary colours, with the same curve as the final render; resizing happens first because the conversion is slow. */
export const toSdr = (hdr: boolean) => hdr ? "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.6:desat=0,zscale=t=bt709:m=bt709:r=tv," : "";

const TURN: Record<number, string> = { 90: "cclock", 180: "reversal", 270: "clock" };
/** turn: degrees the picture must turn, or undefined when it is also mirrored (then ffmpeg's own handling is used). */
async function pixels(file: string): Promise<{ turn: number | undefined; deep: boolean }> {
  const out = (await run(FFPROBE, ["-v", "error", ...SAFE_INPUT, "-select_streams", "V:0", "-show_entries", "stream=pix_fmt:stream_side_data=displaymatrix,rotation", "-of", "json", "--", file])).stdout.toString();
  const stream = (JSON.parse(out) as { streams?: { pix_fmt?: string; side_data_list?: { displaymatrix?: string; rotation?: number }[] }[] }).streams?.[0];
  const deep = /10|12|16/.test(stream?.pix_fmt ?? ""), data = stream?.side_data_list?.find((d) => d.displaymatrix);
  if (!data) return { turn: 0, deep };
  const [a, b, , c, d] = [...data.displaymatrix!.replace(/^\d+:/gm, "").matchAll(/-?\d+/g)].map(Number);
  return { turn: a! * d! - b! * c! < 0 ? undefined : ((data.rotation ?? 0) + 360) % 360, deep };
}

/** One decode gives the proxy, shot changes and motion (0.1s steps). */
export async function makeProxy(media: Media, file: string, o: Progress): Promise<Picture> {
  const { w, h } = scaled(media, 720), rate = media.fps ?? 30, { turn, deep } = await pixels(media.path);
  const fps = rate > 31 ? rate / Math.ceil(rate / 31) : rate, small = `320:${even((320 * h) / w)}`;
  const watch = "scdet=threshold=100,metadata=print:file=-[s]", start = `[0:V:0]fps=${fps}:start_time=0`;
  const split = `format=yuv420p,split[p][q];[q]scale=${small}:flags=bilinear,${watch}`;
  // Frames stay on the media engine: copying full-size frames to memory takes longer than everything else.
  const side = turn === 90 || turn === 270, resize = `${start},scale_vt=${side ? `${h}:${w}` : `${w}:${h}`}${TURN[turn!] ? `,transpose_vt=${TURN[turn!]}` : ""},setsar=1`;
  const fast = deep ? `${resize},hwdownload,format=p010le,${toSdr(media.hdr)}${split}`
    : `${resize},split[p][q];[q]scale_vt=${small},hwdownload,format=nv12,format=yuv420p,${watch}`;
  const safe = `${start},scale=${w}:${h}:flags=bilinear,setsar=1,${toSdr(media.hdr)}${split}`;
  const partial = `${file}.partial.mp4`;
  const hardware = ["-c:v", "h264_videotoolbox", "-b:v", "3500k"], software = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24"];
  const heard = tracksOf(media), level = "aresample=48000:async=1:first_pts=0";
  const mix = heard.length > 1 ? `;${heard.map((t, i) => `[0:a:${t}]${level}[t${i}]`).join(";")};${heard.map((_, i) => `[t${i}]`).join("")}amix=inputs=${heard.length}:normalize=0,alimiter=limit=0.95[a]` : "";
  const sound = [...(mix ? ["-map", "[a]"] : ["-map", `0:a:${heard[0]}`, "-af", level]), "-ac", "2", "-c:a", "aac", "-b:a", "128k"];
  const go = (input: string[], graph: string, encoder: string[]) => ffmpeg([
    ...input, ...SAFE_INPUT, "-i", media.path, "-filter_complex", graph + mix,
    "-map", "[p]", ...(heard.length ? sound : []),
    ...encoder, "-g", String(Math.max(1, Math.round(fps / 2))), "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-t", String(media.duration), "-map_metadata", "-1", "-movflags", "+faststart", partial,
    "-map", "[s]", "-f", "null", "-",
  ], { ...(o.signal && { signal: o.signal }), totalSeconds: media.duration, ...(o.onProgress && { onProgress: o.onProgress }) });
  const attempts = [
    ...(turn === undefined ? [] : [() => go(["-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld", "-display_rotation", "0"], fast, hardware)]),
    () => go([], safe, hardware),
    () => go([], safe, software), // no media engine, as in a virtual machine
  ];
  try {
    for (;;) try {
      const { stdout } = await attempts.shift()!();
      await rename(partial, file);
      return readPicture(stdout.toString());
    } catch (e) { if (o.signal?.aborted || !attempts.length) throw e; }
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
export const extractSound = (media: Media, track: number, file: string, signal?: AbortSignal) =>
  run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...SAFE_INPUT, "-i", media.path, "-map", `0:a:${track}`, "-af", "aresample=16000:async=1:first_pts=0,highpass=f=80",
    "-ac", "1", "-ar", "16000", "-t", String(media.duration), "-f", "s16le", file], signal ? { signal } : {});
