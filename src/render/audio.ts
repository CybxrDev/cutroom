import { createReadStream, createWriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ffmpeg } from "../core/ffmpeg.ts";
import type { Timeline, Transcript } from "../core/schema.ts";
import { outputWords, resolveAnchor } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import type { Source } from "./probe.ts";
import { RATE, SFX, sfxFile } from "./sfx.ts";
import type { Layer } from "./video.ts";

const RAW = ["-f", "f32le", "-ar", String(RATE), "-ac", "2"];
const FADE = 0.008, DUCK = 0.32;
/** Music levels are set against speech at this loudness. */
const VOICE_LUFS = -16;
/** Leaves room for the overshoot AAC adds, so the finished file stays under -1 dBTP. */
const CEILING_DB = -1.8;
const samples = (seconds: number) => Math.round(seconds * RATE);
/** The short window keeps word onsets within a few milliseconds; the default one smears them. */
const tempo = (speed: number) => speed === 1 ? [] : [`rubberband=tempo=${speed}:transients=crisp:window=short`];
/** afftdn delays its output by this much. */
const DENOISE_DELAY = 0.025;

export type AudioContext = { timeline: Timeline; spans: Span[]; sources: Map<string, Source>; transcripts: Map<string, Transcript>; layers: Layer[]; dir: string; cacheDir: string; signal?: AbortSignal; warnings: string[] };

/** Filters that turn an input's audio tracks into one stream, ready for more filters. */
const soundOf = (input: number, src: Source) => src.tracks.length > 1
  ? `${src.tracks.map((t) => `[${input}:a:${t}]`).join("")}amix=inputs=${src.tracks.length}:normalize=0:dropout_transition=0`
  : `[${input}:a:${src.tracks[0] ?? 0}]anull`;

/** One clip's sound: exactly as long as its picture, with short fades wherever the source jumps. */
async function clipAudio(c: AudioContext, i: number): Promise<string> {
  const span = c.spans[i]!, { clip } = span, { denoise } = c.timeline.audio;
  const length = samples(span.end) - samples(span.start), out = join(c.dir, `a${i}.f32`);
  const inputs: string[] = [], chains: string[] = [], mix: string[] = [];
  const add = (id: string, at: number, volume: number, clean: boolean) => {
    const src = c.sources.get(id)!;
    if (!src.audio || !volume) return;
    const pre = Math.min(at, 0.5), n = mix.length;
    inputs.push("-ss", (at - pre).toFixed(6), "-t", (pre + (clip.out - clip.in) + 0.5).toFixed(6), "-i", src.soundPath);
    chains.push(`${soundOf(n, src)},${[`aresample=${RATE}:async=1:first_pts=0`, `atrim=start_sample=${samples(pre)}`, "asetpts=PTS-STARTPTS", ...(clean ? ["highpass=f=70", "afftdn=nr=14:nf=-38:tn=1", "apad=pad_dur=0.1", `atrim=start=${DENOISE_DELAY}`, "asetpts=PTS-STARTPTS"] : []), ...tempo(clip.speed), "aformat=sample_fmts=fltp:channel_layouts=stereo", `volume=${volume}`].join(",")}[a${n}]`);
    mix.push(`[a${n}]`);
  };
  add(clip.mediaId, clip.in, clip.volume, denoise);
  if (clip.secondary && (clip.layout.type === "split" || clip.layout.type === "pip")) add(clip.secondary.mediaId ?? clip.mediaId, clip.secondary.in ?? clip.in, clip.secondary.volume, false);
  if (!mix.length) { await writeFile(out, new Uint8Array(length * 8)); return out; }
  const joins = (a?: Span, b?: Span) => !!a && !!b && a.clip.mediaId === b.clip.mediaId && a.clip.speed === b.clip.speed && a.clip.volume === b.clip.volume && Math.abs(a.clip.out - b.clip.in) < 0.002;
  const fade = Math.min(FADE, length / RATE / 4), ends = length / RATE - fade;
  const fades = [...(joins(c.spans[i - 1], span) ? [] : [`afade=t=in:d=${fade}`]), ...(joins(span, c.spans[i + 1]) ? [] : [`afade=t=out:st=${ends}:d=${fade}`])];
  chains.push(`${mix.join("")}${mix.length > 1 ? `amix=inputs=${mix.length}:normalize=0,` : ""}${["apad", `atrim=end_sample=${length}`, ...fades].join(",")}[out]`);
  await ffmpeg([...inputs, "-filter_complex", chains.join(";"), "-map", "[out]", ...RAW, out], { signal: c.signal });
  return out;
}

/** Integrated loudness in LUFS and true peak in dBTP. Loudness is undefined for silence. */
export async function measureLoudness(input: string[], filter = "anull", signal?: AbortSignal): Promise<{ lufs?: number; peak: number }> {
  const { stderr } = await ffmpeg([...input, "-map", "0:a:0", "-af", `${filter},ebur128=peak=true:framelog=quiet`, "-f", "null", "-"], { signal });
  const summary = stderr.slice(stderr.lastIndexOf("Summary:")), lufs = Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]), peak = Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1] ?? -Infinity);
  return { lufs: lufs > -69 ? lufs : undefined, peak };
}

/** A 1kHz gain curve that dips music shortly before speech and recovers after it. */
async function duckCurve(speech: { start: number; end: number }[], duration: number, file: string) {
  const HZ = 1000, curve = new Float32Array(Math.ceil((duration + 1) * HZ)).fill(1);
  const ramp = (x: number) => x * x * (3 - 2 * x), IN = 0.25, OUT = 0.6;
  for (const s of speech) {
    for (let i = Math.max(0, Math.floor((s.start - IN) * HZ)); i < Math.min(curve.length, (s.end + OUT) * HZ); i++) {
      const t = i / HZ, amount = t < s.start ? ramp((t - s.start + IN) / IN) : t > s.end ? ramp(1 - (t - s.end) / OUT) : 1;
      curve[i] = Math.min(curve[i]!, 1 - (1 - DUCK) * Math.max(0, Math.min(1, amount)));
    }
  }
  await writeFile(file, new Uint8Array(curve.buffer));
}

/** Mixes everything to one file at the target loudness. Returns the ffmpeg input arguments that read it. */
export async function renderAudio(c: AudioContext): Promise<string[]> {
  const { timeline: t, signal, dir } = c, total = c.spans.at(-1)!.end, read = (file: string) => [...RAW, "-i", file];
  const voice = join(dir, "voice.f32");
  let next = 0;
  const files: string[] = [];
  await Promise.all([0, 1, 2].map(async () => { for (let i; (i = next++) < c.spans.length;) { files[i] = await clipAudio(c, i); } }));
  await writeFile(voice, "");
  for (const f of files) { await pipeline(createReadStream(f), createWriteStream(voice, { flags: "a" })); await rm(f); }

  type Item = { args: string[]; at: number; filters: string[]; duck?: boolean; src?: Source };
  const items: Item[] = [];
  const place = (label: string, at: Parameters<typeof resolveAnchor>[1]) => {
    const s = resolveAnchor(t, at, c.transcripts);
    if (s === undefined) c.warnings.push(`${label} was left out: the clip or word it is attached to is no longer in the edit.`);
    else if (s >= total) c.warnings.push(`${label} was left out: it starts after the end of the edit.`);
    else return s;
  };
  for (const m of t.audio.music) {
    const at = place(`Music "${m.id}"`, m.at);
    if (at === undefined) continue;
    const src = c.sources.get(m.mediaId)!;
    if (!src.audio) { c.warnings.push(`Music "${m.id}" was left out: "${m.mediaId}" has no sound.`); continue; }
    const length = Math.min(m.duration ?? Infinity, total - at), fade = Math.min(m.fade, length / 2);
    items.push({ at, src, duck: m.duck, args: ["-stream_loop", "-1", "-ss", String(m.in), "-t", String(length + 0.5), "-i", src.soundPath], filters: [`atrim=end=${length}`, ...(fade ? [`afade=t=in:d=${fade}`, `afade=t=out:st=${length - fade}:d=${fade}`] : []), `volume=${m.volume}`] });
  }
  for (const s of t.audio.sfx) {
    const at = place(`Sound "${s.id}"`, s.at);
    if (at === undefined) continue;
    const built = await sfxFile(s.sound, join(c.cacheDir, "sfx")), src = c.sources.get(s.sound);
    if (built) items.push({ at, args: ["-f", "f32le", "-ar", String(RATE), "-ac", "1", "-i", built], filters: ["pan=stereo|c0=c0|c1=c0", `volume=${s.volume}`] });
    else if (src?.audio) items.push({ at, src, args: ["-i", src.soundPath], filters: [`volume=${s.volume}`] });
    else throw new Error(`Sound "${s.sound}" does not exist. Use ${SFX.join(", ")} or the id of an imported audio file.`);
  }
  for (const l of c.layers) {
    if (l.kind !== "media" || !l.overlay.volume || !c.sources.get(l.overlay.mediaId)!.audio) continue;
    const length = Math.min((l.endFrame - l.startFrame) / t.format.fps, total);
    items.push({ at: l.startFrame / t.format.fps, src: c.sources.get(l.overlay.mediaId)!, args: ["-ss", String(l.overlay.in), "-t", String(length), "-i", c.sources.get(l.overlay.mediaId)!.soundPath], filters: [`afade=t=in:d=${FADE}`, `afade=t=out:st=${Math.max(0, length - 0.05)}:d=0.05`, `volume=${l.overlay.volume}`] });
  }

  let bus = voice;
  if (items.length) {
    const { lufs } = await measureLoudness(read(voice), undefined, signal);
    const words = outputWords(t, c.transcripts), speech: { start: number; end: number }[] = [];
    for (const w of words) { const last = speech.at(-1); if (last && w.start - last.end < 0.7) last.end = Math.max(last.end, w.end); else speech.push({ start: w.start, end: w.end }); }
    const curve = join(dir, "duck.f32"), ducking = items.some((i) => i.duck);
    // When nothing audible has a transcript, any sound in the main clips counts as speech.
    const heard = ({ clip }: Span) => clip.volume > 0 && c.transcripts.has(clip.mediaId) || !!clip.secondary?.volume && c.transcripts.has(clip.secondary.mediaId ?? clip.mediaId);
    const sidechain = ducking && !c.spans.some(heard);
    if (ducking) await duckCurve(speech, total, curve);
    const gain = lufs === undefined ? 0 : Math.max(-20, Math.min(30, VOICE_LUFS - lufs));
    // Many effects are mixed in batches, so the number of open files stays small.
    for (let from = 0, first = true; from < items.length; from += 24, first = false) {
      const batch = items.slice(from, from + 24), out = join(dir, `mix${from}.f32`), ducked = batch.filter((i) => i.duck);
      const args = read(bus), chains = [`[0:a]${first ? `volume=${gain.toFixed(2)}dB` : "anull"}${sidechain && ducked.length ? ",asplit[main][key]" : "[main]"}`], plain = ["[main]"], down: string[] = [];
      batch.forEach((item, i) => {
        args.push(...item.args);
        chains.push(`${item.src ? soundOf(i + 1, item.src) : `[${i + 1}:a:0]anull`},${[`aresample=${RATE}:async=1:first_pts=0`, "aformat=sample_fmts=fltp:channel_layouts=stereo", ...item.filters, `adelay=${samples(item.at)}S:all=1`].join(",")}[i${i}]`);
        (item.duck ? down : plain).push(`[i${i}]`);
      });
      if (down.length) {
        chains.push(`${down.join("")}amix=inputs=${down.length}:normalize=0,apad,atrim=end=${total}[music]`);
        if (sidechain) chains.push("[music][key]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=450:detection=rms[ducked]");
        else {
          args.push("-f", "f32le", "-ar", "1000", "-ac", "1", "-i", curve);
          chains.push(`[${batch.length + 1}:a]aresample=${RATE},pan=stereo|c0=c0|c1=c0,aformat=sample_fmts=fltp[curve];[music][curve]amultiply[ducked]`);
        }
        plain.push("[ducked]");
      }
      chains.push(`${plain.join("")}amix=inputs=${plain.length}:normalize=0:duration=first,atrim=end_sample=${samples(total)}[out]`);
      await ffmpeg([...args, "-filter_complex", chains.join(";"), "-map", "[out]", ...RAW, out], { signal });
      await rm(bus);
      bus = out;
    }
  }
  const before = await measureLoudness(read(bus), undefined, signal), target = t.audio.targetLufs;
  if (before.lufs === undefined) return read(bus);
  const chain = (db: number) => `volume=${db.toFixed(2)}dB,aresample=${RATE * 4},alimiter=limit=${(10 ** (CEILING_DB / 20)).toFixed(4)}:attack=4:release=90:level=disabled:latency=1,aresample=${RATE}`;
  let gain = Math.min(35, target - before.lufs);
  // Limiting lowers the loudness a little, so correct once from a measurement of the limited sound.
  if (before.peak + gain > CEILING_DB) { const after = await measureLoudness(read(bus), chain(gain), signal); if (after.lufs !== undefined) gain = Math.min(35, gain + target - after.lufs); }
  const out = join(dir, "final.f32");
  await ffmpeg([...read(bus), "-af", `${chain(gain)},apad,atrim=end_sample=${samples(total)}`, ...RAW, out], { signal });
  await rm(bus);
  return read(out);
}
