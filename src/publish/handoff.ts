import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { faceTrack } from "../analyze/index.ts";
import type { FaceTrack } from "../analyze/types.ts";
import { FFPROBE, SAFE_INPUT, ffmpeg, run } from "../core/ffmpeg.ts";
import { hideIn } from "../core/masks.ts";
import { renderCacheDir } from "../core/paths.ts";
import type { Clip, Media, Note, Rect, Timeline, Transcript } from "../core/schema.ts";
import { getMedia, getProject, getTranscript } from "../core/store.ts";
import { clipSpans, outputWords, resolveAnchor } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import { checkCovered, coverBoth, coverTimes } from "../repair/index.ts";
import { DUCK, VOICE_LUFS, measureLoudness } from "../render/audio.ts";
import { renderStill } from "../render/index.ts";
import { probeSource, trackGains } from "../render/probe.ts";
import type { Source } from "../render/probe.ts";
import { cameraAt, cameraPath } from "../render/reframe.ts";
import { RATE, mixScene, sfxFile } from "../render/sfx.ts";
import { clipView, fitSize } from "../render/video.ts";
import type { Chapter } from "./chapters.ts";
import { coveredCopy } from "./covered.ts";
import { VERSION, add, decimal, document, fileUrl, frameLength, inOrder, nearest, node, over, pose, seconds, time, times, volume, write } from "./fcpxml.ts";
import type { Node, Pose, Time } from "./fcpxml.ts";
import { drawLayers, facesIn } from "./layers.ts";

/** Containers that editors cannot read. */
const FOREIGN = /matroska|webm|avi|ogg|flv|asf|flac/;
type Facts = { frame?: Time; start: Time; frames: number; length: number; channels: number[]; rate: number; format: string; codec?: string; hdr?: string; tenBit?: boolean };
/** Timecode of the first frame, counted in frames. Drop-frame timecode, written with a semicolon, skips numbers but no frames. */
export function timecodeFrames(tc: string, fps: number): number {
  const m = /^(\d+):(\d+):(\d+)([:;.])(\d+)$/.exec(tc);
  if (!m) return 0;
  const [h, min, s, f] = [m[1], m[2], m[3], m[5]].map(Number) as [number, number, number, number], base = Math.round(fps), minutes = h * 60 + min, drop = m[4] === ":" || base % 30 ? 0 : base / 15;
  return (minutes * 60 + s) * base + f - drop * (minutes - Math.floor(minutes / 10));
}
const STANDARD = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48000 / 1001, 48, 50, 60000 / 1001, 60, 100, 120000 / 1001, 120];
async function factsOf(path: string, signal?: AbortSignal): Promise<Facts> {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", ...SAFE_INPUT, path], signal ? { signal } : {});
  const data = JSON.parse(stdout.toString()) as { streams?: any[]; format?: any }, streams = data.streams ?? [], v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic), a = streams.filter((s) => s.codec_type === "audio");
  const ratio = (s: unknown) => { const [n, d] = String(s ?? "").split("/").map(Number); return n && d ? n / d : 0; }, average = ratio(v?.avg_frame_rate) || ratio(v?.r_frame_rate), near = STANDARD.reduce((x, y) => (Math.abs(y - average) < Math.abs(x - average) ? y : x));
  // Phones record at a rate that drifts; editors show such a file at the nearest standard rate.
  const fps = average ? (Math.abs(near - average) / average < 0.02 ? near : Math.round(average * 1000) / 1000) : 0, frame = fps ? frameLength(fps) : undefined;
  const tc = [v, ...streams, data.format].map((s) => s?.tags?.timecode).find((x) => typeof x === "string") as string | undefined, length = Number(v?.duration ?? 0) || Number(data.format?.duration ?? 0);
  return {
    ...(frame && { frame }), start: frame && tc ? times(time(timecodeFrames(tc, fps)), frame) : time(0), frames: frame ? Math.max(1, Math.floor(length / seconds(frame) + 0.01)) : 0, length, channels: a.map((s) => Number(s.channels) || 2), rate: Number(a[0]?.sample_rate) || RATE, format: String(data.format?.format_name ?? ""), codec: v?.codec_name, tenBit: /p01[02]|1[02][lb]e/.test(String(v?.pix_fmt ?? "")),
    ...(v?.color_transfer === "arib-std-b67" ? { hdr: "9-18-9 (Rec. 2020 HLG)" } : v?.color_transfer === "smpte2084" ? { hdr: "9-16-9 (Rec. 2020 PQ)" } : {}),
  };
}

/** `offset`: the source time at which a copy of part of a file begins. */
type Asset = { id: string; facts: Facts; format?: string; still: boolean; length: number; offset?: number };
type Panel = { src: Source; from: number; x: number; y: number; w: number; h: number; crop?: Rect | undefined; focus?: { x: number; y: number } | undefined; zoom?: Clip["zoom"]; whole?: boolean; close?: boolean };
const topLeft = (v: number, size: number, window: number) => Math.min(size - window, Math.max(0, v * size - window / 2));
/** The parts of the frame a clip fills, as the renderer divides it. */
function panels(sources: Map<string, Source>, clip: Clip, W: number, H: number): Panel[] {
  const view = clipView(sources, clip);
  if (!view) return [];
  const l = view.layout, main = { src: sources.get(view.id)!, from: view.from, zoom: clip.zoom }, second = () => ({ src: sources.get(clip.secondary?.mediaId ?? clip.mediaId)!, from: clip.secondary?.in ?? clip.in });
  if (l.type === "fill") return [{ ...main, x: 0, y: 0, w: W, h: H, focus: l.focus === "auto" ? undefined : l.focus }];
  if (l.type === "split") {
    const tall = H >= W, first = (tall ? H : W) * l.ratio, rest = (tall ? H : W) - first;
    return [{ ...main, x: 0, y: 0, w: tall ? W : first, h: tall ? first : H, crop: l.primaryCrop }, { ...second(), x: tall ? 0 : first, y: tall ? first : 0, w: tall ? W : rest, h: tall ? rest : H, crop: l.secondaryCrop }];
  }
  if (l.type === "pip") return [{ ...main, x: 0, y: 0, w: W, h: H, crop: l.primaryCrop }, { ...second(), x: l.rect.x * W, y: l.rect.y * H, w: Math.min(W, l.rect.w * W), h: Math.min(H, l.rect.h * H), crop: l.secondaryCrop, close: l.radius >= 0.5 && !l.secondaryCrop }];
  let { w, h } = fitSize(main.src, W, H, l.amount);
  // On the style's backdrop the picture is a window a little smaller than the frame.
  if (l.background === "style" && (w < W || h < H)) { const k = Math.min(1, 0.92 * W / w, 0.86 * H / h); w *= k; h *= k; }
  return [{ ...main, x: (W - w) / 2, y: (H - h) / 2, w, h, ...(l.amount ? { focus: l.focus === "auto" ? undefined : l.focus } : { whole: true }) }];
}
type Seen = { x: number; y: number; scale: number; left: number; top: number; right: number; bottom: number };
/** Where a panel's picture lies at an output frame, and the frames at which its movement changes. */
function motion(p: Panel, clip: Clip, span: Span, track: FaceTrack | undefined, W: number, H: number, fps: number) {
  const { width: sw, height: sh } = p.src, region = p.crop ?? { x: 0, y: 0, w: 1, h: 1 }, z = p.zoom, still = z && !p.whole ? Math.min(z.from, z.to) : 1, frames = span.endFrame - span.startFrame, length = clip.out - clip.in;
  let fit = p.whole ? sw / p.w : Math.min(region.w * sw / p.w, region.h * sh / p.h) / still;
  if (p.close) { const seen = track?.samples.filter((s) => s.t >= p.from - 1 && s.t <= p.from + length + 1).map((s) => s.h).sort((a, b) => a - b) ?? []; if (seen.length) fit = Math.min(fit, Math.max(fit * 0.3, seen[seen.length >> 1]! * sh / 0.4 / p.h)); }
  const cw = Math.min(sw, p.w * fit), ch = Math.min(sh, p.h * fit), fixed = p.whole ? { x: 0.5, y: 0.5 } : p.focus ?? (p.crop && { x: region.x + region.w / 2, y: region.y + region.h / 2 });
  const keys = fixed ? [{ t: 0, move: 0, ...fixed }] : cameraPath(track, p.from, p.from + length, cw / sw, ch / sh), pin = track && !fixed ? { x: 0.5, y: 0.42 } : { x: 0.5, y: 0.5 };
  const at = (f: number): Seen => {
    const cam = cameraAt(keys, p.from + (f / fps) * clip.speed), x0 = topLeft(cam.x, sw, cw), y0 = topLeft(cam.y, sh, ch), q = Math.min(1, Math.max(0, f / Math.max(1, frames - 1))), secondsLong = frames / fps;
    const eased = !z ? 0 : z.ease === "linear" ? q : z.ease === "smooth" ? q * q * (3 - 2 * q) : 1 - (1 - Math.min(1, q * secondsLong / 0.35)) ** 3, k = z ? (z.from + (z.to - z.from) * eased) / still : 1;
    const X = (v: number) => p.x + p.w * (pin.x + ((v - x0) / cw - pin.x) * k), Y = (v: number) => p.y + p.h * (pin.y + ((v - y0) / ch - pin.y) * k), l = x0 + cw * pin.x * (1 - 1 / k), t = y0 + ch * pin.y * (1 - 1 / k);
    return { x: (X(sw / 2) - W / 2) / H * 100, y: -(Y(sh / 2) - H / 2) / H * 100, scale: p.w / cw * k / Math.min(W / sw, H / sh), left: l / sh * 100, top: t / sh * 100, right: (sw - l - cw / k) / sh * 100, bottom: (sh - t - ch / k) / sh * 100 };
  };
  const moves = new Set([0, frames]), local = (t: number) => Math.round((t - p.from) / clip.speed * fps);
  if (z && z.from !== z.to) { if (z.ease === "smooth") for (const q of [0.25, 0.5, 0.75]) moves.add(Math.round(frames * q)); if (z.ease === "snap") for (const s of [0.1, 0.2, 0.35]) moves.add(Math.round(s * fps)); }
  // One frame before a hard camera cut the old place still counts.
  for (const [i, k] of keys.entries()) if (i) for (const f of k.move ? [local(k.t), local(k.t + k.move / 2), local(k.t + k.move)] : [local(k.t) - 1, local(k.t)]) moves.add(f);
  return { at, moves: [...moves].filter((f) => f >= 0 && f <= frames).sort((a, b) => a - b), full: !p.whole && (p.w < W - 1 || p.h < H - 1) };
}

export type Handoff = { file: string; lost: string[]; warnings: string[] };
type Item = { startFrame: number; endFrame: number; order: number; make: (lane: number, offset: Time) => Node };

/** Writes a Final Cut Pro XML file and the media it needs beyond the user's own footage, which is referred to where it is. */
export async function handoff(projectId: string, t: Timeline, x: { transcripts: Map<string, Transcript>; title: string; name: string; dir: string; chapters?: Chapter[]; notes?: Note[]; faces?: typeof faceTrack | undefined; signal?: AbortSignal | undefined; report?: (f: number, stage?: string) => void }): Promise<Handoff> {
  const unsure = await checkCovered(projectId, t), project = await getProject(projectId), { transcripts, signal } = x, stop = signal ? { signal } : {}, { width: W, height: H, fps } = t.format, F = frameLength(fps), spans = clipSpans(t), total = spans.at(-1)!.endFrame, find = x.faces ?? faceTrack;
  const lost = new Set<string>(["Captions are pictures: they can be moved, trimmed or deleted, but their words and look cannot be edited there. The .srt file has them as text."]), warnings: string[] = [...unsure], bleeped = (s: string) => hideIn(s, t.audio.hidden), media = join(x.dir, "media"), at = (frames: number) => times(time(frames), F);
  await mkdir(media, { recursive: true });
  x.report?.(0, "Reading footage for the editor file");

  const sources = new Map<string, Source>();
  for (const id of new Set([...t.main.flatMap((c) => [c.mediaId, ...(c.secondary?.mediaId ? [c.secondary.mediaId] : [])]), ...t.overlays.flatMap((o) => (o.type === "media" ? [o.mediaId] : [])), ...t.audio.music.map((m) => m.mediaId), ...t.audio.sfx.map((s) => s.sound).filter((s) => project.media.some((m) => m.id === s))])) sources.set(id, await probeSource(getMedia(project, id), signal));
  const faces = await facesIn(projectId, t, sources, find, signal).catch((e) => { signal?.throwIfAborted(); warnings.push(`Faces were not tracked, so clips are framed on the centre. (${(e as Error).message.split("\n")[0]})`); return new Map<string, FaceTrack>(); });

  // Resources. Every file becomes one asset, and formats are shared.
  const formats = new Map<string, string>(), resources: Node[] = [], assets = new Map<string, Asset>();
  let next = 1;
  const formatOf = (frame: Time | undefined, w: number, h: number, space = "1-1-1 (Rec. 709)") => {
    const key = `${frame ? write(frame) : ""} ${w} ${h} ${space}`;
    if (!formats.has(key)) { formats.set(key, `r${next++}`); resources.push(node("format", { id: formats.get(key), ...(frame ? { frameDuration: write(frame) } : { name: "FFVideoFormatRateUndefined" }), width: w, height: h, colorSpace: space })); }
    return formats.get(key)!;
  };
  const sequenceFormat = formatOf(F, W, H);
  const asset = async (key: string, path: string, name: string, o: { still?: boolean; width?: number; height?: number }) => {
    let a = assets.get(key);
    if (a) return a;
    const facts = await factsOf(path, signal), still = !!o.still, sound = facts.channels.length > 0 && !still, format = o.width && o.height ? formatOf(still ? undefined : facts.frame, o.width, o.height, still ? undefined : facts.hdr) : undefined;
    const length = still ? time(0) : o.width && facts.frame ? times(time(facts.frames), facts.frame) : time(Math.floor(facts.length * facts.rate), facts.rate);
    a = { id: `r${next++}`, facts, still, length: seconds(length), ...(format && { format }) };
    assets.set(key, a);
    resources.push(node("asset", { id: a.id, name, start: write(facts.start), duration: write(length), ...(format && { hasVideo: 1, format, videoSources: 1 }), ...(sound && { hasAudio: 1, audioSources: facts.channels.length, audioChannels: Math.max(...facts.channels), audioRate: facts.rate }) }, [node("media-rep", { kind: "original-media", src: fileUrl(path) })]));
    return a;
  };
  let copies = 0;
  /** The user's own file where editors can read it, otherwise a copy in another container beside the XML. */
  const ownAsset = async (m: Media, needed = 0) => {
    const s = sources.get(m.id)!, key = s.loops ? `${m.id} loop` : m.id, ready = assets.get(key);
    if (ready) return ready;
    const facts = await factsOf(m.path, signal), ext = extname(m.path).toLowerCase(), copy = (kind: string) => join(media, `${m.id}-${bleeped(basename(m.name, extname(m.name))).replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 60)}-${++copies}.${kind}`), q = stop;
    const size = s.video ? { width: s.width, height: s.height } : {};
    if (m.kind === "image" && (!s.loops || ext === ".webp" && s.duration < 0.05)) {
      if ([".jpg", ".jpeg", ".png", ".heic", ".tif", ".tiff"].includes(ext)) return asset(key, m.path, m.name, { still: true, ...size });
      const out = copy("png"); await ffmpeg([...SAFE_INPUT, "-i", m.path, "-frames:v", "1", "-update", "1", out], q); return asset(key, out, m.name, { still: true, ...size });
    }
    if (s.loops) { const out = copy("mov"); await ffmpeg(["-stream_loop", "-1", ...SAFE_INPUT, "-i", m.path, "-t", String(Math.max(needed, s.duration) + 1), "-an", "-vf", `fps=${F.d}/${F.n},scale='trunc(iw/2)*2':'trunc(ih/2)*2',format=yuva444p10le`, "-c:v", "prores_ks", "-profile:v", "4444", out], q); return asset(key, out, m.name, size); }
    const picture = s.video;
    if (FOREIGN.test(facts.format)) {
      const keep = picture && /^(h264|hevc|prores)$/.test(facts.codec ?? ""), out = copy(picture ? "mov" : "wav");
      if (picture && !keep && facts.length > 1200) { warnings.push(`"${m.name}" is a ${facts.codec} file that Final Cut Pro cannot read, and too long to convert here. DaVinci Resolve may open it.`); return asset(key, m.path, m.name, size); }
      x.report?.(0.05, `Making a copy of ${m.name} that editors can read`);
      await ffmpeg([...SAFE_INPUT, "-i", m.path, ...(picture ? ["-map", "0:V:0", "-map", "0:a?", ...(keep ? ["-c:v", "copy", ...(facts.codec === "hevc" ? ["-tag:v", "hvc1"] : [])] : ["-c:v", "prores_ks", "-profile:v", "2", "-pix_fmt", "yuv422p10le"])] : ["-map", "0:a:0"]), "-c:a", "pcm_s16le", out], q);
      return asset(key, out, m.name, size);
    }
    return asset(key, m.path, m.name, size);
  };
  const known = (id: string) => project.media.find((m) => m.id === id), hidden = coverBoth(t, await coverTimes(t, known, async (id) => (transcripts.get(id) ?? await getTranscript(projectId, id))?.words, signal), known, (id) => transcripts.get(id)?.words), clean: { id: string; from: number; to: number; asset: Asset }[] = [];
  if (hidden.size) lost.add("Bleeped and muted words cannot be brought back there: their clips use copies of the footage, in the media folder, whose sound is covered for good.").add("A clip that plays your own file and not such a copy has the whole sound behind it. Lengthening it, or laying more of that file in the timeline, can bring a bleeped word back: listen again after such a change.");
  /** The file for one stretch of source time. Where a word must not be heard it is a copy without that word, picture included, so nothing in the editor leads to the original sound. */
  const assetFor = async (m: Media, from: number, to: number, needed = 0): Promise<Asset> => {
    const spans = hidden.get(m.id), src = sources.get(m.id)!, near = 0.1, spare = 1;
    // A copy in another container would hold the whole sound, so there only the stretch that plays is copied, covered.
    if (!spans?.some((s) => s.start < to + near && s.end > from - near) && !(spans?.length && FOREIGN.test((await factsOf(m.path, signal)).format))) return ownAsset(m, needed);
    const end = Math.min(src.duration, to), ready = clean.find((c) => c.id === m.id && c.from <= from && c.to >= end);
    if (ready) return ready.asset;
    x.report?.(0.08, `Covering words in ${m.name}`);
    const facts = await factsOf(m.path, signal), frame = facts.frame ?? F, begin = Math.max(0, from - spare), start = src.video ? Math.floor(begin / seconds(frame) + 1e-6) * seconds(frame) : begin, stopAt = Math.min(src.duration, to + spare);
    const out = join(media, `${m.id}-covered-${clean.length + 1}.${src.video || facts.channels.length > 1 ? "mov" : "wav"}`);
    await coveredCopy(src, spans!, { from: start, to: stopAt, channels: facts.channels, ...(src.video && { rate: `${frame.d}/${frame.n}`, frame: seconds(frame) }), tenBit: facts.tenBit, out, signal });
    const made: Asset = { ...await asset(out, out, `${m.name} (words covered)`, src.video ? { width: src.width, height: src.height } : {}), offset: start };
    clean.push({ id: m.id, from: start, to: stopAt, asset: made });
    return made;
  };
  const RATES: [number, string][] = [[24000 / 1001, "23.98"], [24, "24"], [25, "25"], [30000 / 1001, "29.97"], [30, "30"], [60, "60"], [48000 / 1001, "47.95"], [48, "48"], [50, "50"], [60000 / 1001, "59.94"]];
  /** Plays part of an asset at a speed. from is its source time. Real time is kept: a file of another rate is sampled, not slowed. */
  const timing = (a: Asset, from: number, speed: number, frames: number) => {
    from -= a.offset ?? 0;
    const v = decimal(speed), start = over(a.facts.start, v);
    if (a.still) return { start: at(0), local: at(0), nodes: [] as Node[] };
    const last = Math.floor((seconds(a.facts.start) + a.length) / speed / seconds(F) + 1e-6), first = Math.ceil(seconds(start) / seconds(F) - 1e-6);
    // Rounding to a frame must not ask for a frame past the end of the file.
    const begin = Math.max(first, Math.min(nearest((seconds(a.facts.start) + from) / speed, F), last - frames)), nodes: Node[] = [];
    const rate = a.facts.frame && RATES.find(([r]) => Math.abs(r - 1 / seconds(a.facts.frame!)) < 0.005)?.[1];
    if (a.facts.frame && write(a.facts.frame) !== write(F)) nodes.push(node("conform-rate", { scaleEnabled: 0, srcFrameRate: rate }));
    if (speed !== 1) { const end = at(Math.max(last, begin + frames)); nodes.push(node("timeMap", {}, [node("timept", { time: write(start), value: write(times(start, v)), interp: "linear" }), node("timept", { time: write(end), value: write(times(end, v)), interp: "linear" })])); }
    return { start: at(begin), local: at(begin), nodes };
  };

  x.report?.(0.1, "Measuring the voice");
  // The render brings the voice to one loudness and everything else in step with it. Here that is a level on each clip.
  let energy = 0, length = 0;
  for (const s of spans.slice(0, 60)) { const src = sources.get(s.clip.mediaId)!; if (!src.audio || !s.clip.volume || s.clip.out - s.clip.in < 0.5) continue; const { lufs } = await measureLoudness(["-ss", String(s.clip.in), "-t", String(s.clip.out - s.clip.in), ...SAFE_INPUT, "-i", src.soundPath], undefined, signal).catch(() => { signal?.throwIfAborted(); return { lufs: undefined }; }); if (lufs === undefined) continue; const d = s.end - s.start; energy += d * 10 ** ((lufs + 20 * Math.log10(s.clip.volume)) / 10); length += d; }
  const { targetLufs } = t.audio, voiceGain = length ? 10 ** (Math.max(-20, Math.min(30, targetLufs - 10 * Math.log10(energy / length))) / 20) : 1, otherGain = length ? 10 ** ((targetLufs - VOICE_LUFS) / 20) : 1;
  if (t.audio.denoise) lost.add("Noise reduction is not in the file. Use the editor's own voice isolation.");
  lost.add("The final limiter is not in the file. Levels match the render by measurement; check the loudness before exporting.");

  const items: Item[] = [], sounds: Item[] = [], spine: { span: Span; local: Time; build: (inner: Node[], offset: Time) => Node; inner: Node[] }[] = [], markers = spans.map(() => [] as Node[]);
  const trackNodes = (src: Source, clip: Clip, a: { facts: Facts }): { nodes: Node[]; gain: number } => {
    const { channels } = a.facts;
    if (channels.length < 2) return { nodes: [], gain: 1 };
    const gains = new Map(trackGains(src, clip.trackVolumes)); let ch = 1;
    return { gain: 1, nodes: channels.map((n, i) => { const g = gains.get(i) ?? 0, list = Array.from({ length: n }, () => ch++).join(", "); return node("audio-channel-source", { srcCh: list, role: `dialogue.dialogue-${i + 1}`, enabled: g > 0 ? undefined : 0 }, g > 0 ? volume(g) : []); }) };
  };
  /** One picture source as a clip of the editor, posed the way the renderer places it. */
  const picture = async (p: Panel, clip: Clip, span: Span, o: { frames: number; sound?: number; after?: boolean; opacity?: [number, number][]; name: string }) => {
    const m = getMedia(project, p.src.id), shift = o.after ? span.endFrame - span.startFrame : 0, first = p.from + shift / fps * clip.speed, a = await assetFor(m, first, first + o.frames / fps * clip.speed, clip.out - clip.in), track = faces.get(p.src.id), mo = motion(p, clip, span, track, W, H, fps);
    const tm = timing(a, first, clip.speed, o.frames), steps = o.after ? [0, o.frames] : mo.moves, fade = o.opacity ?? [[0, 1]];
    const opacity = (f: number) => { const b = fade.findIndex(([x]) => x >= f); if (b < 0) return fade.at(-1)![1]; if (!b) return fade[0]![1]; const [x0, v0] = fade[b - 1]!, [x1, v1] = fade[b]!; return v0 + (v1 - v0) * (f - x0) / (x1 - x0); };
    const poses: Pose[] = [...new Set([...steps, ...(o.opacity ?? []).map(([f]) => f)])].sort((x, y) => x - y).map((f) => ({ at: add(tm.local, at(f)), ...mo.at(o.after ? shift : f), opacity: opacity(f) }));
    const still = a.still, hears = !still && o.sound !== undefined && o.sound > 0 && p.src.audio, extra = hears && p.src.id === clip.mediaId ? trackNodes(p.src, clip, a) : { nodes: [], gain: 1 }, mid = mo.at(Math.round(o.frames / 2));
    const crop = mo.full ? [node("adjust-crop", { mode: "trim" }, [node("trim-rect", Object.fromEntries((["left", "top", "right", "bottom"] as const).map((k) => [k, +Math.max(0, mid[k]).toFixed(3)])))])] : [];
    return { local: tm.local, make: (attrs: Node["attrs"], inner: Node[] = []) => node(still ? "video" : "asset-clip", { ref: a.id, ...attrs, name: o.name, start: write(tm.start), duration: write(at(o.frames)), ...(still ? {} : { format: a.format, tcFormat: "NDF", srcEnable: hears || !p.src.audio ? undefined : "video", audioRole: hears ? "dialogue" : undefined }) }, inOrder([...tm.nodes, ...crop, ...pose(poses), ...(hears ? volume(o.sound! * extra.gain) : []), ...extra.nodes, ...inner])) };
  };
  const soundClip = async (m: Media, from: number, frames: number, role: string, levels: (local: Time) => Node[], speed = 1, clip?: Clip) => {
    const a = await assetFor(m, from, from + frames / fps * speed), tm = timing(a, from, speed, frames), src = sources.get(m.id)!, tracks = clip ? trackNodes(src, clip, a).nodes : [];
    return (lane: number, offset: Time) => node("asset-clip", { ref: a.id, lane, offset: write(offset), name: m.name, start: write(tm.start), duration: write(at(frames)), srcEnable: src.video ? "audio" : undefined, audioRole: role }, inOrder([...tm.nodes.filter((n) => n.tag !== "conform-rate" || src.video), ...levels(tm.local), ...tracks]));
  };

  if (t.overlays.some((o) => o.behind)) lost.add("Titles and pictures that lie behind a person are in front of them in the file.");
  let backdropStill: string | undefined;
  const frozen = new Map<number, Asset>();
  for (const [i, span] of spans.entries()) {
    const { clip } = span, frames = span.endFrame - span.startFrame, view = panels(sources, clip, W, H), own = sources.get(clip.mediaId)!, voiceOver = !own.video, name = getMedia(project, clip.mediaId).name, fromBlack = i === 0 && clip.transitionIn;
    const split = clip.layout.type === "split" || clip.layout.type === "pip", into = clip.transitionIn, long = into ? Math.max(1, Math.min(frames, Math.round(into.duration * fps))) : 0;
    const still = async (file: string, only: Clip) => { const { transitionIn: _, ...plain } = only; await renderStill(projectId, { ...t, main: [plain], overlays: [], captions: { ...t.captions, enabled: false }, audio: { ...t.audio, music: [], sfx: [] } }, (only.out - only.in) / only.speed / 2, { outFile: file, quality: "final", ...stop, ...(x.faces && { faces: x.faces }) }); return asset(file, file, "Background", { still: true, width: W, height: H }); };
    if (clip.freeze) {
      const held = await still(join(media, `frozen-${String(i + 1).padStart(3, "0")}.jpg`), clip);
      frozen.set(i, held);
      spine.push({ span, local: time(0), inner: [], build: (inner, offset) => node("video", { ref: held.id, offset: write(offset), name: "Frozen picture", start: "0s", duration: write(at(frames)) }, inOrder(inner)) });
    } else if (view[0]) {
      const secondVolume = clip.secondary?.volume ?? 0, first = await picture(view[0], clip, span, { frames, name, sound: voiceOver ? secondVolume * otherGain : clip.volume * voiceGain, ...(fromBlack && into!.type === "fade" && { opacity: [[0, 0], [long, 1]] as [number, number][] }) });
      spine.push({ span, local: first.local, inner: [], build: (inner, offset) => first.make({ offset: write(offset) }, inner) });
      if (view[1]) { const same = view[1].src.id === clip.mediaId && !clip.secondary?.mediaId, inset = await picture(view[1], { ...clip, zoom: undefined }, span, { frames, name: getMedia(project, view[1].src.id).name, sound: same ? 0 : secondVolume * voiceGain }); items.push({ startFrame: span.startFrame, endFrame: span.endFrame, order: -2e6, make: (lane, offset) => inset.make({ lane, offset: write(offset) }) }); if (clip.layout.type === "pip" && (clip.layout.radius || clip.layout.border)) lost.add("Small pictures over a clip lose their round corners and ring."); }
      if (view[0].whole || clip.layout.type === "fit" && (view[0].w < W - 1 || view[0].h < H - 1)) if (view[0].w < W - 1 || view[0].h < H - 1) {
        const back = await still(join(media, `background-${String(i + 1).padStart(3, "0")}.jpg`), clip);
        sounds.push({ startFrame: span.startFrame, endFrame: span.endFrame, order: -1, make: (lane, offset) => node("video", { ref: back.id, lane, offset: write(offset), name: "Background", start: "0s", duration: write(at(frames)) }) });
        lost.add("The blurred or styled background behind fitted footage is a still picture.");
      }
    } else {
      backdropStill ??= join(media, "backdrop.jpg");
      const back = await still(backdropStill, clip);
      spine.push({ span, local: time(0), inner: [], build: (inner, offset) => node("video", { ref: back.id, offset: write(offset), name: "Background", start: "0s", duration: write(at(frames)) }, inOrder(inner)) });
      lost.add("The moving background behind narration is a still picture.");
    }
    const mended = [clip.repair, clip.secondary?.repair].flatMap((r) => r && !clip.freeze ? [r.grade && "colour", r.steady && "steadying", r.cut && "a new background"].filter(Boolean) : []).join(", ");
    if (mended) { markers[i]!.push(node("marker", { start: write(spine[i]!.local), duration: write(F), value: `As filmed. The render has: ${mended}` })); lost.add("Colour corrections, steadying and cut-out backgrounds are not in the file: those clips are as filmed, each with a marker."); }
    if (voiceOver && !clip.freeze && clip.volume > 0 && own.audio) sounds.push({ startFrame: span.startFrame, endFrame: span.endFrame, order: 0, make: await soundClip(getMedia(project, clip.mediaId), clip.in, frames, "dialogue", () => volume(clip.volume * voiceGain), clip.speed, clip) });
    if (into) {
      const before = spans[i - 1], old = before && panels(sources, before.clip, W, H);
      const more = old?.[0] && (old[0].src.kind === "image" || old[0].src.duration - (old[0].from + before!.clip.out - before!.clip.in) > long / fps * before!.clip.speed);
      const held = frozen.get(i - 1);
      if (into.type === "fade" && held) {
        // The picture that stood still goes on standing still while it disappears.
        const gone = pose([{ at: at(0), x: 0, y: 0, scale: 1, opacity: 1 }, { at: at(long), x: 0, y: 0, scale: 1, opacity: 0 }]);
        items.push({ startFrame: span.startFrame, endFrame: span.startFrame + long, order: -1e6, make: (lane, offset) => node("video", { ref: held.id, lane, offset: write(offset), name: "Frozen picture (fade)", start: "0s", duration: write(at(long)) }, inOrder(gone)) });
      } else if (into.type === "fade" && before && old!.length === 1 && more && !old![0]!.whole) {
        // The clip before goes on for the length of the fade, above the new one, and disappears.
        const tail = await picture(old![0]!, before.clip, before, { frames: long, after: true, name: `${getMedia(project, before.clip.mediaId).name} (fade)`, opacity: [[0, 1], [long, 0]] });
        items.push({ startFrame: span.startFrame, endFrame: span.startFrame + long, order: -1e6, make: (lane, offset) => tail.make({ lane, offset: write(offset) }) });
      } else if (!(fromBlack && into.type === "fade")) { markers[i]!.push(node("marker", { start: write(spine[i]!.local), duration: write(F), value: `Transition here: ${into.type}, ${into.duration}s` })); lost.add(`Transitions other than a simple fade are plain cuts, each with a marker that names it.`); }
    }
    if (split) lost.add("Split and inset pictures hold still instead of following the face, and stay cropped to their part of the frame.");
  }

  // Footage, pictures and sounds laid over the main clips.
  const ENTER = 0.28;
  for (const [i, o] of t.overlays.entries()) {
    const when = resolveAnchor(t, o.at, transcripts), startFrame = Math.round((when ?? Infinity) * fps);
    if (startFrame >= total) { warnings.push(`Overlay "${o.id}" is not in the editor file: its place is no longer in the edit.`); continue; }
    if (o.type !== "media") continue;
    const endFrame = Math.min(total, startFrame + Math.max(1, Math.round(o.duration * fps))), frames = endFrame - startFrame, src = sources.get(o.mediaId)!, box = o.rect ?? { x: 0, y: 0, w: 1, h: 1 }, bw = box.w * W, bh = box.h * H, m = getMedia(project, o.mediaId);
    const k = o.fit === "cover" ? Math.max(bw / src.width, bh / src.height) : Math.min(bw / src.width, bh / src.height), w = o.fit === "cover" ? bw : src.width * k, h = o.fit === "cover" ? bh : src.height * k, d = Math.max(1, Math.floor(Math.min(ENTER, frames / fps / 2) * fps + 0.5));
    const zoom = o.motion === "push-in" ? { from: 1, to: 1.12, ease: "linear" as const } : o.motion === "pull-out" ? { from: 1.12, to: 1, ease: "linear" as const } : undefined;
    const p: Panel = { src, from: o.in, x: box.x * W + (bw - w) / 2, y: box.y * H + (bh - h) / 2, w, h, focus: { x: 0.5, y: 0.5 }, ...(zoom && { zoom }) }, fake: Clip = { id: "x", mediaId: o.mediaId, in: o.in, out: o.in + frames / fps, speed: 1, volume: 1, layout: { type: "fill", focus: "auto" }, ...(zoom && { zoom }) };
    const mo = motion(p, fake, { clip: fake, index: 0, start: 0, end: frames / fps, startFrame: 0, endFrame: frames }, undefined, W, H, fps), a = await assetFor(m, o.in, o.in + frames / fps, o.in + frames / fps), tm = timing(a, o.in, 1, frames), fades = (kind: string) => kind === "fade" || kind === "pop", rise = (q: number) => (H - p.y) * (1 - Math.min(1, Math.max(0, q))) ** 3 / H * 100;
    const steps = new Set([0, frames]); for (const q of [0.25, 0.5, 1]) { if (o.enter !== "cut") steps.add(Math.round(d * q)); if (o.exit !== "cut") steps.add(Math.round(frames - d * q)); }
    const poses = [...steps].sort((x, y) => x - y).map((f): Pose => {
      const s = mo.at(f), pan = o.motion === "pan" ? { scale: 1 / 0.88, dx: -(0.12 * f / Math.max(1, frames - 1) - 0.06) / 0.88 * w / H * 100 } : { scale: 1, dx: 0 };
      return { at: add(tm.local, at(f)), x: s.x + pan.dx, y: s.y - (o.enter === "slide" ? rise(f / d) : 0) - (o.exit === "slide" ? rise((frames - f) / d) : 0), scale: s.scale * pan.scale, opacity: Math.min(1, fades(o.enter) ? f / d : 1, fades(o.exit) ? (frames - f) / d : 1) };
    }).filter((q, j, all) => !j || write(q.at) !== write(all[j - 1]!.at));
    if (o.enter === "pop" || o.exit === "pop") lost.add("Pictures that pop in or out fade instead.");
    const now = mo.at(0), trims = mo.full && o.fit === "cover" ? [node("adjust-crop", { mode: "trim" }, [node("trim-rect", { left: +Math.max(0, now.left).toFixed(3), top: +Math.max(0, now.top).toFixed(3), right: +Math.max(0, now.right).toFixed(3), bottom: +Math.max(0, now.bottom).toFixed(3) })])] : [], hears = src.audio && o.volume > 0 && !a.still;
    items.push({ startFrame, endFrame, order: o.layer * 1000 + i, make: (lane, offset) => node(a.still ? "video" : "asset-clip", { ref: a.id, lane, offset: write(offset), name: m.name, start: write(tm.start), duration: write(at(frames)), ...(a.still ? {} : { format: a.format, tcFormat: "NDF", srcEnable: hears || !src.audio ? undefined : "video", audioRole: hears ? "effects" : undefined }) }, inOrder([...tm.nodes, ...trims, ...pose(poses), ...(hears ? volume(o.volume * otherGain) : [])])) });
  }

  // Music dips under speech with keyframes the user can change.
  const speech: { start: number; end: number }[] = [];
  for (const w of outputWords(t, transcripts)) { const last = speech.at(-1); if (last && w.start - last.end < 0.7) last.end = Math.max(last.end, w.end); else speech.push({ start: w.start, end: w.end }); }
  const ramp = (v: number) => v * v * (3 - 2 * v), ducked = (s: number) => Math.min(1, ...speech.map((w) => 1 - (1 - DUCK) * (s < w.start ? ramp(Math.max(0, (s - w.start + 0.25) / 0.25)) : s > w.end ? ramp(Math.max(0, 1 - (s - w.end) / 0.6)) : 1)));
  for (const m of t.audio.music) {
    const when = resolveAnchor(t, m.at, transcripts), from = Math.round((when ?? Infinity) * fps), info = getMedia(project, m.mediaId), src = sources.get(m.mediaId)!;
    if (from >= total || !src.audio) { warnings.push(`Music "${m.id}" is not in the editor file.`); continue; }
    const until = Math.min(total, m.duration ? from + Math.round(m.duration * fps) : total), fade = Math.round(Math.min(m.fade, (until - from) / fps / 2) * fps);
    for (let f = from, source = m.in; f < until;) {
      const a = await assetFor(info, 0, src.duration), frames = Math.min(until - f, Math.max(1, Math.floor((a.length - source) * fps))), begin = f, end = f + frames, moments = [...new Set([begin, end, ...(m.duck ? speech.flatMap((w) => [w.start - 0.25, w.start, w.end, w.end + 0.6].map((s) => Math.round(s * fps))) : [])])].filter((q) => q >= begin && q <= end).sort((x, y) => x - y);
      sounds.push({ startFrame: begin, endFrame: end, order: 1, make: await soundClip(info, source, frames, "music", (local) => volume(m.volume * otherGain, moments.map((q) => ({ at: add(local, at(q - begin)), gain: m.duck ? ducked(q / fps) : 1 })), { in: begin === from && fade ? at(fade) : undefined, out: end === until && fade ? at(fade) : undefined })) });
      f = end; source = 0;
      if (a.length * fps < 2) break;
    }
  }
  for (const s of t.audio.sfx) {
    const when = resolveAnchor(t, s.at, transcripts), from = Math.round((when ?? Infinity) * fps);
    if (from >= total) { warnings.push(`Sound "${s.id}" is not in the editor file: its place is no longer in the edit.`); continue; }
    const raw = await sfxFile(s.sound, join(renderCacheDir(projectId), "sfx")), wav = join(media, `sound-${s.sound}.wav`);
    if (raw && !assets.has(wav)) await ffmpeg(["-f", "f32le", "-ar", String(RATE), "-ac", "1", "-i", raw, "-ac", "2", "-af", "pan=stereo|c0=c0|c1=c0", "-c:a", "pcm_s24le", wav], stop);
    const a = raw ? await asset(wav, wav, `Sound ${s.sound}`, {}) : await assetFor(getMedia(project, s.sound), 0, sources.get(s.sound)!.duration), frames = Math.min(total - from, Math.max(1, Math.floor(a.length * fps)));
    if (raw) sounds.push({ startFrame: from, endFrame: from + frames, order: 2, make: (lane, offset) => node("asset-clip", { ref: a.id, lane, offset: write(offset), name: `Sound ${s.sound}`, start: "0s", duration: write(at(frames)), audioRole: "effects" }, volume(s.volume * otherGain)) });
    else sounds.push({ startFrame: from, endFrame: from + frames, order: 2, make: await soundClip(getMedia(project, s.sound), 0, frames, "effects", () => volume(s.volume * otherGain)) });
  }

  x.report?.(0.2, "Drawing graphics with transparency");
  const { drawn, heard, warnings: more } = await drawLayers(projectId, t, { spans, transcripts, sources, faces, dir: media, signal, onProgress: (f) => x.report?.(0.2 + f * 0.75, "Drawing graphics with transparency") });
  warnings.push(...more);
  if (drawn.some((d) => d.kind === "graphic")) lost.add("Titles and graphics are pictures too: to change their text, change the edit in Cutroom and publish again.");
  for (const [i, d] of drawn.entries()) { const a = await asset(d.file, d.file, d.name, { width: W, height: H }); items.push({ startFrame: d.startFrame, endFrame: d.endFrame, order: d.order * 1000 + 500 + i, make: (lane, offset) => node("asset-clip", { ref: a.id, lane, offset: write(offset), name: d.name, start: "0s", duration: write(at(d.endFrame - d.startFrame)), format: a.format, tcFormat: "NDF", videoRole: d.kind === "captions" ? "titles.captions" : "titles" }) }); }

  // The sounds of a graphic are one file under it: hundreds of key presses would bury the timeline.
  for (const h of heard) {
    const data = mixScene(h.sounds, (total - h.startFrame) / fps, h.volume);
    if (!data) continue;
    const raw = join(media, `.${h.id}.f32`), wav = join(media, `sound-${h.scene}-${h.id}.wav`), name = `Sound of ${h.scene} (${h.id})`;
    try { await writeFile(raw, new Uint8Array(data.buffer)); await ffmpeg(["-f", "f32le", "-ar", String(RATE), "-ac", "2", "-i", raw, "-c:a", "pcm_s24le", wav], stop); } finally { await rm(raw, { force: true }); }
    const a = await asset(wav, wav, name, {}), frames = Math.min(total - h.startFrame, Math.max(1, Math.floor(a.length * fps)));
    sounds.push({ startFrame: h.startFrame, endFrame: h.startFrame + frames, order: 2, make: (lane, offset) => node("asset-clip", { ref: a.id, lane, offset: write(offset), name, start: "0s", duration: write(at(frames)), audioRole: "effects" }, volume(otherGain)) });
  }

  // Lanes: whatever overlaps in time gets lanes in stacking order, and captions share the one on top.
  const parent = (f: number) => spine[Math.max(0, spans.findLastIndex((s) => s.startFrame <= f))]!, placed: { item: Item; lane: number }[] = [], overlap = (a: Item, b: Item) => a.startFrame < b.endFrame && b.startFrame < a.endFrame;
  const attach = (item: Item, lane: number) => { placed.push({ item, lane }); const p = parent(item.startFrame); p.inner.push(item.make(lane, add(p.local, at(item.startFrame - p.span.startFrame)))); };
  const isCaption = (i: Item) => i.order >= 1e7;
  for (const item of items.filter((i) => !isCaption(i)).sort((a, b) => a.order - b.order || a.startFrame - b.startFrame)) attach(item, 1 + Math.max(0, ...placed.filter((p) => overlap(p.item, item)).map((p) => p.lane)));
  const top = 1 + Math.max(0, ...placed.map((p) => p.lane)); for (const item of items.filter(isCaption)) attach(item, top);
  const low: typeof placed = [];
  for (const item of sounds.sort((a, b) => a.order - b.order || a.startFrame - b.startFrame)) { let lane = item.order < 0 ? -1 : low.some((p) => p.item.order < 0) ? -2 : -1; while (low.some((p) => p.lane === lane && (overlap(p.item, item) || p.item.order !== item.order))) lane--; low.push({ item, lane }); attach(item, lane); placed.pop(); }

  const mark = (s: number, make: (start: string) => Node) => { const f = Math.min(total - 1, Math.max(0, Math.round(s * fps))), i = Math.max(0, spans.findLastIndex((q) => q.startFrame <= f)); markers[i]!.push(make(write(add(spine[i]!.local, at(f - spans[i]!.startFrame))))); };
  for (const c of x.chapters ?? []) mark(c.at, (start) => node("chapter-marker", { start, duration: write(F), value: c.title, posterOffset: "0s" }));
  for (const n of x.notes ?? []) if (n.status === "open") mark(n.start, (start) => node("marker", { start, duration: write(F), value: n.text.replace(/\s+/g, " ").slice(0, 200), completed: 0 }));

  const clips = spine.map((s, i) => s.build([...s.inner, ...markers[i]!], at(s.span.startFrame)));
  const root = node("fcpxml", { version: VERSION }, [node("resources", {}, resources), node("event", { name: `Cutroom ${x.title}` }, [node("project", { name: x.title }, [node("sequence", { format: sequenceFormat, duration: write(at(total)), tcStart: "0s", tcFormat: "NDF", audioLayout: "stereo", audioRate: "48k" }, [node("spine", {}, clips)])])])]);
  const file = join(x.dir, `${x.name}.fcpxml`);
  const hush = (n: Node): Node => ({ ...n, attrs: { ...n.attrs, ...(typeof n.attrs.name === "string" && n.tag !== "param" && { name: bleeped(n.attrs.name) }), ...(/marker$/.test(n.tag) && { value: bleeped(String(n.attrs.value)) }) }, children: n.children.map(hush) });
  await writeFile(file, document(t.audio.hidden ? hush(root) : root), { flag: "wx" });
  x.report?.(1, "Editor file ready");
  lost.add("Sound at cuts has no short fades, and clips start on whole frames, up to half a frame from where Cutroom cuts.");
  return { file, lost: [...lost], warnings };
}

