import { createReadStream, createWriteStream } from "node:fs";
import { open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { SAFE_INPUT, ffmpeg } from "../core/ffmpeg.ts";
import type { Media, Timeline, Transcript } from "../core/schema.ts";
import { outputWords, resolveAnchor } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import { num, safeFilter } from "./filter.ts";
import { trackGains } from "./probe.ts";
import type { Source } from "./probe.ts";
import { coverBoth, coverFile, coverSound, coverTimes } from "../repair/index.ts";
import type { Cover } from "../repair/index.ts";
import { RATE, SFX, mixScene, sfxFile } from "./sfx.ts";
import type { SceneSound } from "./sfx.ts";
import type { Layer } from "./video.ts";

const RAW = ["-f", "f32le", "-ar", String(RATE), "-ac", "2"];
/** Clicks at cuts are avoided outside the clip: it is heard at full level from its first sample to its last, while a little
 * of the source before and after it fades under its neighbours. The longer tail also saves word ends that were marked early. */
const LEAD = 0.012, TAIL = 0.03, EDGE = 0.004;
const FADE = 0.008;
/** What ducked music is multiplied by under speech. */
export const DUCK = 0.32;
/** Music levels are set against speech at this loudness. */
export const VOICE_LUFS = -16;
/** Leaves room for the overshoot AAC adds, so the finished file stays under -1 dBTP. */
const CEILING_DB = -1.8;
/** Where the loudest moment of an edit with nothing but effects is put. */
const ALONE_DB = -6;
const n6 = (v: number) => String(+num(v).toFixed(6));
const samples = (seconds: number) => Math.round(seconds * RATE);
/** The short window keeps word onsets within a few milliseconds; the default one smears them. */
const tempo = (speed: number) => speed === 1 ? [] : [`rubberband=tempo=${speed}:transients=crisp:window=short`];
/** afftdn delays its output by this much. */
const DENOISE_DELAY = 0.025;

/** The sounds of one scene, from second `at` of the edit. */
export type SceneTrack = { at: number; sounds: SceneSound[]; volume: number };
export type AudioContext = { /** Known once the scenes are drawn. */ scenes?: () => Promise<SceneTrack[]>; timeline: Timeline; spans: Span[]; sources: Map<string, Source>; transcripts: Map<string, Transcript>; media: Map<string, Media>; layers: Layer[]; dir: string; cacheDir: string; signal?: AbortSignal; warnings: string[] };

/** Filters that turn an input's audio tracks into one stream, ready for more filters. */
const soundOf = (input: number, src: Source) => {
  const tracks = trackGains(src);
  return tracks.length > 1 ? `${tracks.map(([t]) => `[${input}:a:${t}]`).join("")}amix=inputs=${tracks.length}:normalize=0:dropout_transition=0` : `[${input}:a:${tracks[0]?.[0] ?? 0}]anull`;
};

type Voice = { id: string; from: number; volume: number; tracks?: Record<string, number> };
/** The sources heard in a clip. trackVolumes belong to the clip's own media. In a voice-over the secondary is the picture, whatever the layout. */
const voices = (c: AudioContext, { clip }: Span): Voice[] => clip.freeze ? [] : [
  { id: clip.mediaId, from: clip.in, volume: clip.volume, tracks: clip.trackVolumes },
  ...(clip.secondary && (clip.layout.type === "split" || clip.layout.type === "pip" || clip.secondary.mediaId && !c.sources.get(clip.mediaId)!.video) ? [{ id: clip.secondary.mediaId ?? clip.mediaId, from: clip.secondary.in ?? clip.in, volume: clip.secondary.volume }] : []),
].filter((v) => v.volume > 0);
/** True when b simply carries on where a stops, so the cut cannot be heard. */
const continues = (c: AudioContext, a?: Span, b?: Span) => {
  if (!a || !b || a.clip.speed !== b.clip.speed) return false;
  const x = voices(c, a), y = voices(c, b), length = a.clip.out - a.clip.in;
  return x.length === y.length && x.every((v, i) => v.id === y[i]!.id && v.volume === y[i]!.volume && JSON.stringify(v.tracks) === JSON.stringify(y[i]!.tracks) && Math.abs(v.from + length - y[i]!.from) < 0.002);
};

type Piece = { file: string; lead: number; length: number; tail: number };
/** One clip's sound: exactly as long as its picture, plus a faded lead and tail for its neighbours to overlap. In samples. */
async function clipAudio(c: AudioContext, i: number, speaker: string | undefined, covers: Map<string, Cover[]>): Promise<Piece> {
  const span = c.spans[i]!, { clip } = span, { denoise } = c.timeline.audio, first = i === 0, last = i === c.spans.length - 1;
  const length = samples(span.end) - samples(span.start), file = join(c.dir, `a${i}.f32`), heard = voices(c, span).filter((v) => c.sources.get(v.id)!.audio);
  const inputs: string[] = [], chains: string[] = [], mix: string[] = [];
  const before = first || continues(c, c.spans[i - 1], span) ? 0 : samples(LEAD), after = last || continues(c, span, c.spans[i + 1]) ? 0 : samples(TAIL);
  for (const v of heard) {
    const src = c.sources.get(v.id)!, clean = denoise && v.id === (speaker ?? clip.mediaId), gains = trackGains(src, v.tracks, clean && src.voiceTrack !== undefined && src.voiceTrack !== src.tracks.mix);
    if (!gains.length) continue;
    const pre = Math.min(v.from, 0.5), n = inputs.filter((a) => a === "-i").length, ready: string[] = [];
    inputs.push("-ss", (v.from - pre).toFixed(6), "-t", (pre + clip.out - clip.in + 0.6 + TAIL * clip.speed).toFixed(6), ...SAFE_INPUT, "-i", src.soundPath);
    // Only the voice is cleaned: on game sound or music the filter does harm.
    const cleaned = (t: number) => clean && (src.voiceTrack === undefined || gains.length === 1 || t === src.voiceTrack);
    for (const [t, gain] of gains) {
      ready.push(`[t${n}_${t}]`);
      chains.push(`[${n}:a:${t}]${[`aresample=${RATE}:async=1:first_pts=0`, ...(cleaned(t) ? ["highpass=f=70", "afftdn=nr=14:nf=-38:tn=1", "apad=pad_dur=0.1", `atrim=start=${DENOISE_DELAY}`, "asetpts=PTS-STARTPTS"] : []), "aformat=sample_fmts=fltp:channel_layouts=stereo", `volume=${n6(gain * v.volume)}`].join(",")}[t${n}_${t}]`);
    }
    // The lead starts before the clip; at the very start of a file its missing part is silence.
    const start = samples(pre) - Math.round(before * clip.speed), silent = Math.max(0, -start);
    chains.push(`${ready.join("")}${ready.length > 1 ? `amix=inputs=${ready.length}:normalize=0:dropout_transition=0,` : ""}${[`atrim=start_sample=${Math.max(0, start)}`, "asetpts=PTS-STARTPTS", ...(silent ? [`adelay=${silent}S:all=1`] : []), ...tempo(clip.speed)].join(",")}[a${n}]`);
    mix.push(`[a${n}]`);
  }
  if (!mix.length) { await writeFile(file, new Uint8Array(length * 8)); return { file, lead: 0, length, tail: 0 }; }
  const whole = before + length + after, at = (n: number) => n6(n / RATE), edge = Math.min(samples(EDGE), Math.floor(length / 4));
  const fades = [
    ...(before ? [`afade=t=in:d=${at(before)}`] : first ? [`afade=t=in:d=${at(edge)}`] : []),
    ...(after ? [`afade=t=out:st=${at(whole - after)}:d=${at(after)}`] : last ? [`afade=t=out:st=${at(whole - edge)}:d=${at(edge)}`] : []),
  ];
  chains.push(`${mix.join("")}${mix.length > 1 ? `amix=inputs=${mix.length}:normalize=0,` : ""}${["apad", `atrim=end_sample=${whole}`, ...fades].join(",")}[out]`);
  await ffmpeg([...inputs, "-filter_complex", safeFilter(chains.join(";")), "-map", "[out]", ...RAW, file], { signal: c.signal });
  // Covered in the finished piece, so nothing of the word is left in any track, lead or tail.
  const hidden = heard.flatMap((v) => (covers.get(v.id) ?? []).map((m) => ({ sound: m.sound, start: before / RATE + (m.start - v.from) / clip.speed, end: before / RATE + (m.end - v.from) / clip.speed }))).filter((m) => m.end > 0 && m.start < whole / RATE);
  if (hidden.length) {
    const raw = await readFile(file), data = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
    const bleeps = hidden.filter((m) => m.sound === "bleep"), mutes = hidden.filter((m) => m.sound === "mute");
    // The same word in the clip's other recording is under the same bleep, which it makes as long as both need.
    for (const m of mutes) { const b = bleeps.find((x) => (m.start + m.end) / 2 > x.start && (m.start + m.end) / 2 < x.end); if (b) { b.start = Math.min(b.start, m.start); b.end = Math.max(b.end, m.end); } else coverSound(data, 2, RATE, [m], "mute"); }
    for (const b of bleeps) coverSound(data, 2, RATE, [b], "bleep");
    await writeFile(file, new Uint8Array(data.buffer));
  }
  return { file, lead: before, length, tail: after };
}

const FRAME = 8;
/** Lays the pieces end to end, then adds each lead and tail over the neighbouring clip. */
async function joinPieces(pieces: Piece[], out: string) {
  const overlaps: { at: number; data: Buffer }[] = [];
  let at = 0;
  await writeFile(out, "");
  for (const p of pieces) {
    const part = async (from: number, count: number) => { const f = await open(p.file); try { const data = Buffer.alloc(count * FRAME); await f.read(data, 0, data.length, from * FRAME); return data; } finally { await f.close(); } };
    if (p.lead) overlaps.push({ at: at - p.lead, data: await part(0, p.lead) });
    if (p.tail) overlaps.push({ at: at + p.length, data: await part(p.lead + p.length, p.tail) });
    await pipeline(createReadStream(p.file, { start: p.lead * FRAME, end: (p.lead + p.length) * FRAME - 1 }), createWriteStream(out, { flags: "a" }));
    await rm(p.file);
    at += p.length;
  }
  const f = await open(out, "r+");
  try {
    for (const o of overlaps) {
      const skip = Math.max(0, -o.at), count = Math.min(o.data.length / FRAME - skip, at - o.at - skip);
      if (count <= 0) continue;
      const under = Buffer.alloc(count * FRAME), pos = (o.at + skip) * FRAME;
      await f.read(under, 0, under.length, pos);
      for (let i = 0; i < under.length; i += 4) under.writeFloatLE(under.readFloatLE(i) + o.data.readFloatLE(skip * FRAME + i), i);
      await f.write(under, 0, under.length, pos);
    }
  } finally { await f.close(); }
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
  const words = outputWords(t, c.transcripts), speaker = new Map(words.map((w) => [w.clipId, w.mediaId]));
  let next = 0;
  const pieces: Piece[] = [], known = (id: string) => c.media.get(id), said = (id: string) => c.transcripts.get(id)?.words, covers = coverBoth(t, await coverTimes(t, known, async (id) => said(id), signal), known, said);
  await Promise.all([0, 1, 2].map(async () => { for (let i; (i = next++) < c.spans.length;) pieces[i] = await clipAudio(c, i, speaker.get(c.spans[i]!.clip.id), covers); }));
  await joinPieces(pieces, voice);

  type Item = { args: string[]; at: number; filters: string[]; duck?: boolean; src?: Source };
  const items: Item[] = [];
  /**
   * Footage laid over the edit, or used as music or a sound. Its covered words are taken out before it is placed or repeated, so that no repeat brings
   * one back, however long its sound is compared with its picture.
   */
  const laid = async (id: string, from: number, length: number, again = false): Promise<Pick<Item, "args" | "src">> => {
    const src = c.sources.get(id)!, spans = covers.get(id), part = ["-ss", String(from), "-t", String(length)], loop = again ? ["-stream_loop", "-1"] : [];
    if (!spans?.length) return { src, args: [...loop, ...part, ...SAFE_INPUT, "-i", src.soundPath] };
    const file = join(dir, `laid${++files}.f32`), make = (range: string[]) => ffmpeg([...range, ...SAFE_INPUT, "-i", src.soundPath, "-filter_complex", safeFilter(`${soundOf(0, src)},aresample=${RATE}:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo[out]`), "-map", "[out]", ...RAW, file], { signal });
    const whole = again && await make(part).then(() => stat(file)).then((s) => s.size / 8 / RATE < length - 0.05);
    if (!again) await make(part); else if (whole) await make([]);
    await coverFile(file, 2, RATE, whole ? spans : spans.map((s) => ({ ...s, start: s.start - from, end: s.end - from })));
    return { args: [...(whole ? [...loop, ...part] : []), ...read(file)] };
  };
  let files = 0;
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
    items.push({ at, duck: m.duck, ...await laid(m.mediaId, m.in, length + 0.5, true), filters: [`atrim=end=${length}`, ...(fade ? [`afade=t=in:d=${fade}`, `afade=t=out:st=${length - fade}:d=${fade}`] : []), `volume=${m.volume}`] });
  }
  for (const s of t.audio.sfx) {
    const at = place(`Sound "${s.id}"`, s.at);
    if (at === undefined) continue;
    const built = await sfxFile(s.sound, join(c.cacheDir, "sfx")), src = c.sources.get(s.sound);
    if (built) items.push({ at, args: ["-f", "f32le", "-ar", String(RATE), "-ac", "1", "-i", built], filters: ["pan=stereo|c0=c0|c1=c0", `volume=${s.volume}`] });
    else if (src?.audio) items.push({ at, ...await laid(s.sound, 0, total - at + 0.5), filters: [`volume=${s.volume}`] });
    else throw new Error(`Sound "${s.sound}" does not exist. Use ${SFX.join(", ")} or the id of an imported audio file.`);
  }
  for (const l of c.layers) {
    if (l.kind !== "media" || !l.overlay.volume || !c.sources.get(l.overlay.mediaId)!.audio) continue;
    const length = Math.min((l.endFrame - l.startFrame) / t.format.fps, total);
    items.push({ at: l.startFrame / t.format.fps, ...await laid(l.overlay.mediaId, l.overlay.in, length), filters: [`afade=t=in:d=${FADE}`, `afade=t=out:st=${Math.max(0, length - 0.05)}:d=0.05`, `volume=${l.overlay.volume}`] });
  }

  const effects = items.length === t.audio.sfx.length;
  const scenes = await c.scenes?.() ?? [];
  for (const [i, s] of scenes.entries()) {
    const data = mixScene(s.sounds, total - s.at, s.volume), file = join(dir, `scene${i}.f32`);
    if (data) { await writeFile(file, new Uint8Array(data.buffer)); items.push({ at: s.at, args: read(file), filters: [] }); }
  }

  let bus = voice, alone = false;
  if (items.length) {
    const { lufs } = await measureLoudness(read(voice), undefined, signal);
    // Clicks and pops by themselves have hardly any loudness to measure. Brought to the target like speech they would only be crushed.
    alone = lufs === undefined && effects && scenes.length > 0;
    const speech: { start: number; end: number }[] = [];
    // Words on a track that the editor muted are not heard, so nothing ducks for them.
    const muted = new Set(c.spans.filter(({ clip }) => { const v = c.sources.get(clip.mediaId)!.voiceTrack; return v !== undefined && clip.trackVolumes?.[v] === 0; }).map((s) => `${s.clip.id} ${s.clip.mediaId}`));
    for (const w of words) {
      if (muted.has(`${w.clipId} ${w.mediaId}`)) continue;
      const last = speech.at(-1); if (last && w.start - last.end < 0.7) last.end = Math.max(last.end, w.end); else speech.push({ start: w.start, end: w.end }); }
    const curve = join(dir, "duck.f32"), ducking = items.some((i) => i.duck);
    // When nothing audible has a transcript, any sound in the main clips counts as speech.
    const sidechain = ducking && !c.spans.some((s) => voices(c, s).some((v) => c.transcripts.has(v.id)));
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
      await ffmpeg([...args, "-filter_complex", safeFilter(chains.join(";")), "-map", "[out]", ...RAW, out], { signal });
      await rm(bus);
      bus = out;
    }
  }
  const before = await measureLoudness(read(bus), undefined, signal), target = t.audio.targetLufs;
  if (before.lufs === undefined) return read(bus);
  const chain = (db: number) => `volume=${db.toFixed(2)}dB,aresample=${RATE * 4},alimiter=limit=${(10 ** (CEILING_DB / 20)).toFixed(4)}:attack=4:release=90:level=disabled:latency=1,aresample=${RATE}`;
  let gain = Math.min(35, target - before.lufs, alone ? ALONE_DB - before.peak : 35);
  // Limiting lowers the loudness a little, so correct once from a measurement of the limited sound.
  if (before.peak + gain > CEILING_DB) { const after = await measureLoudness(read(bus), chain(gain), signal); if (after.lufs !== undefined) gain = Math.min(35, gain + target - after.lufs); }
  const out = join(dir, "final.f32");
  await ffmpeg([...read(bus), "-af", `${chain(gain)},apad,atrim=end_sample=${samples(total)}`, ...RAW, out], { signal });
  await rm(bus);
  return read(out);
}
