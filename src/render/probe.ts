import { stat } from "node:fs/promises";
import { FFPROBE, run } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";

/** The picture of a preview copy with the sound of the original. */
export async function probeWithProxy(m: Media, proxy: string | undefined, signal?: AbortSignal): Promise<Source> {
  const original = await probeSource(m, signal);
  if (!proxy || !original.video || m.kind !== "video") return original;
  const small = await probeSource({ ...m, path: proxy }, signal).catch(() => undefined);
  return small?.video ? { ...small, duration: Math.min(small.duration, original.duration), soundPath: m.path, audio: original.audio, loops: false, key: `${original.key}|${small.key}` } : original;
}
export type Source = { id: string; path: string; /** The original file, even when `path` is a preview copy. */ soundPath: string; kind: Media["kind"]; width: number; height: number; duration: number; video: boolean; audio: boolean; /** Transfer curve of HDR footage. */ hdr?: "smpte2084" | "arib-std-b67"; loops: boolean; key: string };

/** What the renderer must know about a file, read from the file itself so stale project data cannot break a render. */
export async function probeSource(m: Media, signal?: AbortSignal): Promise<Source> {
  const info = await stat(m.path).catch(() => { throw new Error(`The file for "${m.id}" is missing: ${m.path}. Put it back or import it again.`); });
  const { stdout } = await run(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", m.path], { signal });
  const data = JSON.parse(stdout.toString()) as { streams?: any[]; format?: any };
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic), a = streams.find((s) => s.codec_type === "audio");
  if (!v && !a) throw new Error(`"${m.id}" (${m.path}) has no picture or sound.`);
  const turned = Math.abs(Number(v?.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
  const [w, h] = turned ? [v?.height, v?.width] : [v?.width, v?.height];
  const [sn, sd] = String(v?.sample_aspect_ratio ?? "1:1").split(":").map(Number);
  const sar = sn && sd ? (turned ? sd / sn : sn / sd) : 1;
  const duration = Number(v?.duration ?? 0) || Number(data.format?.duration ?? 0) || m.duration;
  return {
    id: m.id, path: m.path, soundPath: m.path, kind: m.kind, width: Math.round((w ?? 0) * sar), height: h ?? 0, duration, video: !!v, audio: !!a,
    hdr: v?.color_transfer === "smpte2084" || v?.color_transfer === "arib-std-b67" ? v.color_transfer : undefined,
    loops: /gif|webp|apng/.test(String(data.format?.format_name)), key: `${m.path}:${info.size}:${info.mtimeMs}`,
  };
}
