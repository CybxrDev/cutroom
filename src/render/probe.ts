import { stat } from "node:fs/promises";
import { FFMPEG, FFPROBE, run } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";

/** The picture of a preview copy with the sound of the original. */
export async function probeWithProxy(m: Media, proxy: string | undefined, signal?: AbortSignal): Promise<Source> {
  const original = await probeSource(m, signal);
  if (!proxy || !original.video || m.kind !== "video") return original;
  const small = await probeSource({ ...m, path: proxy }, signal).catch(() => undefined);
  return small?.video ? { ...small, duration: Math.min(small.duration, original.duration), soundPath: m.path, audio: original.audio, tracks: original.tracks, loops: false, key: `${original.key}|${small.key}` } : original;
}
export type Source = { id: string; path: string; /** The original file, even when `path` is a preview copy. */ soundPath: string; kind: Media["kind"]; width: number; height: number; duration: number; video: boolean; audio: boolean; /** Audio streams to mix, by position. */ tracks: number[]; /** Transfer curve of HDR footage. */ hdr?: "smpte2084" | "arib-std-b67"; loops: boolean; key: string };

const chosen = new Map<string, Promise<number[]>>();
/**
 * Which audio tracks make up the full sound. Recorders such as OBS can store microphone and game separately, sometimes
 * beside a track that already mixes them; that one is then enough, and adding the others would double every voice.
 */
export function soundTracks(path: string, count: number, duration: number, key = path): Promise<number[]> {
  const all = Array.from({ length: count }, (_, i) => i);
  if (count < 2) return Promise.resolve(all);
  let found = chosen.get(key);
  if (!found) chosen.set(key, found = (async () => {
    // Forty seconds from the middle are enough to tell a mix from its parts.
    const at = Math.max(0, duration / 2 - 20), RATE = 8000, SPAN = 40;
    const { stdout } = await run(FFMPEG, ["-v", "error", "-ss", String(at), "-t", String(SPAN), "-i", path, "-filter_complex", `${all.map((i) => `[0:a:${i}]aresample=${RATE}:async=1:first_pts=0,aformat=sample_fmts=flt:channel_layouts=mono,apad,atrim=end=${SPAN}[t${i}]`).join(";")};${all.map((i) => `[t${i}]`).join("")}amerge=inputs=${count}[o]`, "-map", "[o]", "-f", "f32le", "-"]);
    const d = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + (stdout.length - stdout.length % (4 * count))));
    const dot = (f: (k: number) => number, g: (k: number) => number) => { let n = 0; for (let k = 0; k < d.length; k += count) n += f(k) * g(k); return n; };
    const energy = all.map((i) => dot((k) => d[k + i]!, (k) => d[k + i]!)), i = energy.indexOf(Math.max(...energy));
    // The loudest track is a mix when it contains the others: independent recordings share almost nothing.
    const own = (k: number) => d[k + i]!, rest = (k: number) => { let n = 0; for (const j of all) if (j !== i) n += d[k + j]!; return n; };
    const others = dot(rest, rest), shared = dot(own, rest);
    if (others > 0 && (shared / others > 0.5 || shared > 0 && shared * shared / (energy[i]! * others) > 0.9)) return [i];
    return all;
  })().catch(() => { chosen.delete(key); return all; }));
  return found;
}

/** What the renderer must know about a file, read from the file itself so stale project data cannot break a render. */
export async function probeSource(m: Media, signal?: AbortSignal): Promise<Source> {
  const info = await stat(m.path).catch(() => { throw new Error(`The file for "${m.id}" is missing: ${m.path}. Put it back or import it again.`); });
  const { stdout } = await run(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", m.path], { signal });
  const data = JSON.parse(stdout.toString()) as { streams?: any[]; format?: any };
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic), a = streams.filter((s) => s.codec_type === "audio"), key = `${m.path}:${info.size}:${info.mtimeMs}`;
  if (!v && !a.length) throw new Error(`"${m.id}" (${m.path}) has no picture or sound.`);
  const turned = Math.abs(Number(v?.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
  const [w, h] = turned ? [v?.height, v?.width] : [v?.width, v?.height];
  const [sn, sd] = String(v?.sample_aspect_ratio ?? "1:1").split(":").map(Number);
  const sar = sn && sd ? (turned ? sd / sn : sn / sd) : 1;
  const duration = Number(v?.duration ?? 0) || Number(data.format?.duration ?? 0) || m.duration;
  return {
    id: m.id, path: m.path, soundPath: m.path, kind: m.kind, width: Math.round((w ?? 0) * sar), height: h ?? 0, duration, video: !!v, audio: a.length > 0, tracks: await soundTracks(m.path, a.length, duration, key),
    hdr: v?.color_transfer === "smpte2084" || v?.color_transfer === "arib-std-b67" ? v.color_transfer : undefined,
    loops: /gif|webp|apng/.test(String(data.format?.format_name)), key,
  };
}
