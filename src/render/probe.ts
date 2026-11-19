import { stat } from "node:fs/promises";
import { FFMPEG, FFPROBE, SAFE_INPUT, run } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";

/** The picture of a preview copy with the sound of the original. */
export async function probeWithProxy(m: Media, proxy: string | undefined, signal?: AbortSignal): Promise<Source> {
  const original = await probeSource(m, signal);
  if (!proxy || !original.video || m.kind !== "video") return original;
  const small = await probeSource({ ...m, path: proxy }, signal).catch(() => undefined);
  return small?.video ? { ...small, duration: Math.min(small.duration, original.duration), soundPath: m.path, audio: original.audio, tracks: original.tracks, voiceTrack: original.voiceTrack, loops: false, key: `${original.key}|${small.key}` } : original;
}
export type Source = { id: string; path: string; /** The original file, even when `path` is a preview copy. */ soundPath: string; kind: Media["kind"]; width: number; height: number; duration: number; /** Source time of the first frame, for a file that holds a stretch of the source. */ starts?: number; video: boolean; audio: boolean; tracks: SoundTracks; /** Where analysis heard the speech. */ voiceTrack?: number; /** Transfer curve of HDR footage. */ hdr?: "smpte2084" | "arib-std-b67"; loops: boolean; key: string };

/**
 * count: audio tracks in the file. usable: those this ffmpeg can decode; iPhones add a spatial one it cannot. mix: the track that already contains others, if any. levels: how loud each other
 * track is inside it, when together they make up all of it; absent when it also holds sound found nowhere else.
 */
export type SoundTracks = { count: number; usable: number[]; mix?: number; levels?: Map<number, number> };
/** Least squares: the weights that rebuild track `i` from the others, given every pairwise product. */
function rebuild(products: number[][], i: number): Map<number, number> {
  const others = products.map((_, j) => j).filter((j) => j !== i && products[j]![j]! > 0), m = others.map((j) => [...others.map((k) => products[j]![k]! + (j === k ? products[j]![j]! * 1e-6 : 0)), products[j]![i]!]);
  for (let c = 0; c < m.length; c++) for (let r = 0; r < m.length; r++) if (r !== c) { const f = m[r]![c]! / m[c]![c]!; for (let k = c; k <= m.length; k++) m[r]![k]! -= f * m[c]![k]!; }
  return new Map(others.map((j, r) => [j, m[r]![m.length]! / m[r]![r]!]));
}
const known = new Map<string, Promise<SoundTracks>>();
/** Recorders such as OBS can store microphone and game separately, sometimes beside a track that already mixes them. */
export function soundTracks(path: string, count: number, duration: number, key = path): Promise<SoundTracks> {
  if (!count) return Promise.resolve({ count, usable: [] });
  let found = known.get(key);
  if (!found) known.set(key, found = (async () => {
    const works = (i: number) => run(FFMPEG, ["-v", "error", "-nostdin", "-xerror", ...SAFE_INPUT, "-i", path, "-map", `0:a:${i}`, "-frames:a", "1", "-f", "null", "-"]).then(() => true, () => false);
    const tried = await Promise.all(Array.from({ length: count }, (_, i) => works(i))), all = tried.flatMap((ok, i) => ok ? [i] : []);
    return { usable: all, ...(all.length > 1 ? await findMix(path, all, duration).catch(() => ({})) : {}), count };
  })());
  return found;
}
/** The numbers in `all` are track indexes; places in the arrays below follow the order of `all`. */
async function findMix(path: string, all: number[], duration: number): Promise<Pick<SoundTracks, "mix" | "levels">> {
    // Forty seconds from the middle are enough to tell a mix from its parts.
    const count = all.length, at = Math.max(0, duration / 2 - 20), RATE = 8000, SPAN = 40;
    const { stdout } = await run(FFMPEG, ["-v", "error", "-ss", String(at), "-t", String(SPAN), ...SAFE_INPUT, "-i", path, "-filter_complex", `${all.map((i) => `[0:a:${i}]aresample=${RATE}:async=1:first_pts=0,aformat=sample_fmts=flt:channel_layouts=mono,apad,atrim=end=${SPAN}[t${i}]`).join(";")};${all.map((i) => `[t${i}]`).join("")}amerge=inputs=${count}[o]`, "-map", "[o]", "-f", "f32le", "-"]);
    const d = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + (stdout.length - stdout.length % (4 * count))));
    const products = all.map((_, i) => all.map((_, j) => { let n = 0; for (let k = 0; k < d.length; k += count) n += d[k + i]! * d[k + j]!; return n; }));
    const energy = products.map((row, i) => row[i]!), mix = energy.indexOf(Math.max(...energy)), levels = rebuild(products, mix);
    // Independent recordings share almost nothing; a mix contains the others at a clear level.
    if (![...levels.values()].some((v) => v > 0.3)) return {};
    const left = 1 - [...levels].reduce((n, [j, v]) => n + v * products[j]![mix]!, 0) / energy[mix]!;
    return { mix: all[mix]!, ...(left < 0.08 && { levels: new Map([...levels].map(([j, v]) => [all[j]!, v])) }) };
}
/** The tracks to add up, with their gains, so that every sound is heard once. `volumes` are the editor's wishes per track. */
export function trackGains(src: Source, volumes?: Record<string, number>, apart = false): [track: number, gain: number][] {
  const { usable: all, mix, levels } = src.tracks, wish = (i: number) => volumes?.[i] ?? 1;
  const unknown = Object.keys(volumes ?? {}).find((k) => !all.includes(+k));
  if (unknown !== undefined) throw new Error(`"${src.id}" has no usable audio track ${unknown}. Usable: ${all.join(", ") || "none"}.`);
  const gains = (): [number, number][] => {
    if (mix === undefined || volumes && Object.hasOwn(volumes, mix)) return all.map((i) => [i, wish(i)]);
    // With the parts at hand the mix can be left out. `apart` keeps the balance it had.
    if (levels && (volumes || apart)) return all.filter((i) => i !== mix).map((i) => [i, volumes ? wish(i) : levels.get(i) ?? 0]);
    // Some of its sound exists nowhere else, so it stays, and a raised track adds only what the mix lacks.
    return all.map((i) => [i, i === mix ? 1 : Math.max(0, volumes?.[i] === undefined ? 0 : wish(i) - 1)]);
  };
  return gains().filter(([, g]) => g > 0);
}

/** What the renderer must know about a file, read from the file itself so stale project data cannot break a render. */
export async function probeSource(m: Media, signal?: AbortSignal): Promise<Source> {
  const info = await stat(m.path).catch(() => { throw new Error(`The file for "${m.id}" is missing: ${m.path}. Put it back or import it again.`); });
  const { stdout } = await run(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", ...SAFE_INPUT, m.path], { signal });
  const data = JSON.parse(stdout.toString()) as { streams?: any[]; format?: any };
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic), a = streams.filter((s) => s.codec_type === "audio"), key = `${m.path}:${info.size}:${info.mtimeMs}`;
  if (!v && !a.length) throw new Error(`"${m.id}" (${m.path}) has no picture or sound.`);
  const turned = Math.abs(Number(v?.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
  const [w, h] = turned ? [v?.height, v?.width] : [v?.width, v?.height];
  const [sn, sd] = String(v?.sample_aspect_ratio ?? "1:1").split(":").map(Number);
  const sar = sn && sd ? (turned ? sd / sn : sn / sd) : 1;
  const duration = Number(v?.duration ?? 0) || Number(data.format?.duration ?? 0) || m.duration;
  const tracks = await soundTracks(m.path, a.length, duration, key);
  return {
    id: m.id, path: m.path, soundPath: m.path, kind: m.kind, width: Math.round((w ?? 0) * sar), height: h ?? 0, duration, video: !!v, audio: tracks.usable.length > 0, tracks, voiceTrack: m.voiceTrack,
    hdr: v?.color_transfer === "smpte2084" || v?.color_transfer === "arib-std-b67" ? v.color_transfer : undefined,
    loops: /gif|webp|apng/.test(String(data.format?.format_name)), key,
  };
}
