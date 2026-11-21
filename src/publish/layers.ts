import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { faceTrack } from "../analyze/index.ts";
import type { FaceTrack } from "../analyze/types.ts";
import { ffmpeg } from "../core/ffmpeg.ts";
import { hideInProps } from "../core/masks.ts";
import { renderCacheDir } from "../core/paths.ts";
import type { Timeline, Transcript } from "../core/schema.ts";
import { getMedia, getProject } from "../core/store.ts";
import { outputWords, resolveAnchor } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import { captureAll } from "../render/capture.ts";
import type { CaptureRequest } from "../render/capture.ts";
import type { SceneSound } from "../render/sfx.ts";
import type { Source } from "../render/probe.ts";
import { clipView, faceBox, rational } from "../render/video.ts";
import type { Layer, VideoContext } from "../render/video.ts";
import { captionBand, captionPages, loadFormat, loadScene, loadStyle, resolveProps, sceneFiles, sceneFormat, sceneInput, soundLevel, speechDuring } from "../scenes/index.ts";
import type { Scene, Surroundings } from "../scenes/index.ts";

/** One picture with transparency, in output frames. order: what lies above has the higher number. */
export type Drawn = { name: string; kind: "graphic" | "captions"; file: string; startFrame: number; endFrame: number; order: number };
/** Pieces of 90 frames, as in the renderer, so that a finished render has already drawn them all. */
const CHUNK = 90, CAPTIONS = 10_000;
/** What a graphic wants to be heard, from its first frame on. */
export type Heard = { id: string; scene: string; startFrame: number; sounds: SceneSound[]; volume: number };
type Placed = { heard?: number; id: string; scene: Scene; given: Record<string, unknown>; startFrame: number; endFrame: number; layer: number; clip?: number; whole?: boolean; field?: boolean };

/** Finds faces in the parts of the footage that the edit uses. */
export async function facesIn(projectId: string, t: Timeline, sources: Map<string, Source>, find: typeof faceTrack, signal?: AbortSignal): Promise<Map<string, FaceTrack>> {
  const project = await getProject(projectId), wanted = new Map<string, { start: number; end: number }[]>(), found = new Map<string, FaceTrack>();
  const want = (id: string, from: number, length: number) => { const s = sources.get(id); if (s?.video && s.kind === "video" && !["gameplay", "screen"].includes(getMedia(project, id).role)) wanted.set(id, [...(wanted.get(id) ?? []), { start: from, end: from + length }]); };
  for (const clip of t.main) {
    const view = clipView(sources, clip), length = clip.out - clip.in;
    if (!view) continue;
    want(view.id, view.from, length);
    if (view.layout.type === "split" || view.layout.type === "pip") want(clip.secondary?.mediaId ?? clip.mediaId, clip.secondary?.in ?? clip.in, length);
  }
  for (const [id, ranges] of wanted) {
    const merged: { start: number; end: number }[] = [];
    for (const r of ranges.sort((a, b) => a.start - b.start)) { const last = merged.at(-1); if (last && r.start - last.end < 30) last.end = Math.max(last.end, r.end); else merged.push({ ...r }); }
    const parts: FaceTrack[] = [];
    for (const r of merged) parts.push(await find(projectId, id, { ...r, ...(signal && { signal }) }));
    if (parts.length) found.set(id, { ...parts[0]!, samples: parts.flatMap((p) => p.samples), cuts: parts.flatMap((p) => p.cuts) });
  }
  return found;
}

/**
 * Every graphic, and the captions of every main clip, as a ProRes 4444 file with transparency. This follows `prepare` in render.ts, which
 * is not exported; the test compares its pictures with a normal render.
 */
export async function drawLayers(projectId: string, t: Timeline, x: { spans: Span[]; transcripts: Map<string, Transcript>; sources: Map<string, Source>; faces: Map<string, FaceTrack>; dir: string; signal?: AbortSignal | undefined; onProgress?: (f: number) => void }): Promise<{ drawn: Drawn[]; heard: Heard[]; warnings: string[] }> {
  const { format } = t, { spans, transcripts, sources, faces } = x, total = spans.at(-1)!.endFrame, warnings: string[] = [], project = await getProject(projectId);
  const style = await loadStyle(t.style), info = format.id ? await loadFormat(format.id).catch(() => undefined) : undefined, size = sceneFormat(format, info), stop = x.signal ? { signal: x.signal } : {};
  const scenes: Placed[] = [], covers: { startFrame: number; endFrame: number; layer?: number }[] = [], hidden: [number, number][] = [], pages: [number, number][] = [], under: Layer[] = [];
  for (const o of t.overlays) {
    const at = resolveAnchor(t, o.at, transcripts), startFrame = Math.round((at ?? Infinity) * format.fps);
    if (startFrame >= total) continue;
    let endFrame = Math.min(total, startFrame + Math.max(1, Math.round(o.duration * format.fps)));
    if (o.type === "media") { under.push({ kind: "media", overlay: o, layer: o.layer, startFrame, endFrame }); if (!o.rect) covers.push({ startFrame, endFrame }); continue; }
    if (o.layer <= 0) endFrame = spans.find((s) => Math.abs(s.endFrame - endFrame) === 1)?.endFrame ?? endFrame;
    const scene = await loadScene(o.scene);
    if (scene.captions === "hide") hidden.push([startFrame, endFrame]);
    scenes.push({ id: o.id, scene, given: o.props, startFrame, endFrame, layer: o.layer, heard: soundLevel(scene, style, o.volume) });
    if (scene.stage && o.props.set !== "none") covers.push({ startFrame, endFrame });
  }
  const graphics = [...scenes];
  if (t.captions.enabled && transcripts.size) {
    const scene = await loadScene(t.captions.preset);
    for (const p of captionPages(t, transcripts, style.caption.meaning)) {
      const startFrame = Math.round(p.start * format.fps), endFrame = Math.min(total, Math.max(startFrame + 1, Math.round(p.end * format.fps))), mid = (startFrame + endFrame) / 2;
      if (startFrame >= total || hidden.some(([a, b]) => mid >= a && mid < b)) continue;
      const { position } = t.captions;
      pages.push([startFrame, endFrame]);
      scenes.push({ id: "captions", scene, given: { words: p.words, ...(scene.props.position ? { position: position === "upper" && !scene.props.position.options?.includes("upper") ? "top" : position } : {}) }, startFrame, endFrame, layer: CAPTIONS, clip: Math.max(0, spans.findLastIndex((s) => s.startFrame <= startFrame)) });
    }
  }
  const kind = (id: string | undefined) => project.media.find((m) => m.id === id)?.kind, during = (a: { startFrame: number; endFrame: number }, b: { startFrame: number; endFrame: number }) => Math.min(a.endFrame, b.endFrame) - Math.max(a.startFrame, b.startFrame);
  const empty = spans.filter((s) => kind(s.clip.mediaId) === "audio" && (!s.clip.secondary?.mediaId || kind(s.clip.secondary.mediaId) === "audio"));
  for (const g of graphics) {
    if (g.scene.stage) continue;
    const length = g.endFrame - g.startFrame, below = [...graphics.filter((y) => y !== g && (y.layer < g.layer || y.layer === g.layer && y.startFrame < g.startFrame)), ...covers];
    g.whole = empty.reduce((n, s) => n + Math.max(0, during(g, s)), 0) >= length - 1 && !below.some((y) => during(g, y) > Math.min(length * 0.3, 10));
    if (!g.whole && (g.scene.backdrop || style.backdrop.everywhere && g.scene.tags.includes("full-screen"))) g.whole = g.field = true;
  }
  const context: VideoContext = { timeline: t, width: format.width, height: format.height, fps: rational(format.fps), rate: format.fps, background: `0x${style.colors.bg.slice(1)}`, sources, faces, layers: under };
  const words = scenes.some((s) => s.scene.usesSpeech) ? outputWords(t, transcripts) : [], requests: CaptureRequest[] = [], parts = new Map<Placed, number[]>();
  for (const s of scenes) {
    const face = s.scene.usesFace ? faceBox(context, spans, s.startFrame, s.endFrame) : undefined, captioned = s.layer !== CAPTIONS && pages.some(([a, b]) => a < s.endFrame && b > s.startFrame);
    const around: Surroundings | undefined = s.scene.usesFace || s.scene.usesSpeech || s.whole ? { face: face ?? null, captions: captioned ? captionBand(style, size, t.captions.position) : null, ...(s.scene.usesSpeech && { speech: speechDuring(t, words, s.startFrame, s.endFrame) }), ...(s.whole && { whole: true }) } : undefined;
    const props = resolveProps(s.scene, hideInProps(s.given, s.scene.props, t.audio.hidden)), { images, key: imageKey } = await sceneFiles(s.scene, props, (id) => getMedia(project, id)), length = s.endFrame - s.startFrame;
    const input = sceneInput(style, size, props, Math.round(length / format.fps * 1000) / 1000, around), mine: number[] = [];
    for (let f = 0; f < length; f += CHUNK) { mine.push(requests.length); requests.push({ scene: s.scene, style, input, images, imageKey, scale: 1, from: f, to: Math.min(length, f + CHUNK) }); }
    parts.set(s, mine);
  }
  const fields = graphics.filter((g) => g.field), loop: number[] = [];
  let loopFrames = 1;
  if (fields.length) {
    const scene = await loadScene(style.backdrop.scene), props = resolveProps(scene, style.backdrop.props);
    loopFrames = Math.max(1, Math.round(scene.duration * format.fps));
    const input = sceneInput(style, size, props, loopFrames / format.fps);
    for (let f = 0; f < loopFrames; f += CHUNK) { loop.push(requests.length); requests.push({ scene, style, input, images: {}, imageKey: "", scale: 1, from: f, to: Math.min(loopFrames, f + CHUNK), loop: true }); }
  }
  const { captured } = await captureAll(requests, join(renderCacheDir(projectId), "overlays"), { ...stop, onProgress: (f) => x.onProgress?.(f * 0.6) });
  await mkdir(x.dir, { recursive: true });

  const lists: string[] = [], blanks = new Map<string, Promise<string>>();
  /** An empty picture. All pictures of one input must have one size: at a change ffmpeg starts its filters afresh and loses count of time. */
  const blank = (size: string) => { let b = blanks.get(size); if (!b) { const file = join(x.dir, `.${randomUUID()}.png`); lists.push(file); blanks.set(size, b = ffmpeg(["-f", "lavfi", "-i", `color=black@0:s=${size}:d=0.1,format=rgba`, "-frames:v", "1", "-update", "1", file], stop).then(() => file)); } return b; };
  /** A picture for each frame, as an ffmpeg input. Pieces of a scene may sit in different places, so each is laid on the full frame. */
  const encode = async (runs: { file?: string; frames: number; x: number; y: number; size: string }[], out: string, backdrop?: { files: string[]; x: number; y: number }) => {
    const inputs: string[] = [], chains: string[] = [], frames = runs.reduce((n, r) => n + r.frames, 0);
    const input = async (some: { file: string; frames: number }[]) => {
      const list = join(x.dir, `.${randomUUID()}.txt`); lists.push(list);
      const q = (f: string) => `file '${f.replace(/'/g, "'\\''")}'`;
      await writeFile(list, ["ffconcat version 1.0", ...some.flatMap((r) => [q(r.file), "option framerate 90000", `duration ${(r.frames / format.fps).toFixed(6)}`]), q(some.at(-1)!.file), "option framerate 90000"].join("\n"));
      inputs.push("-protocol_whitelist", "file", "-format_whitelist", "concat,image2,png_pipe,jpeg_pipe", "-f", "concat", "-safe", "0", "-i", list);
      return inputs.filter((a) => a === "-i").length - 1;
    };
    const place = (n: number, px: number, py: number) => `[${n}:v]settb=1/90000,setpts=PTS-${(0.25 / format.fps).toFixed(6)}/TB,format=rgba,fps=${context.fps}:round=up:start_time=0[v${n}];[base${n}][v${n}]overlay=${px}:${py}:format=auto:eof_action=repeat`;
    const base = (n: number) => `color=black@0:s=${format.width}x${format.height}:r=${context.fps},format=rgba,trim=end_frame=${frames}[base${n}]`;
    // Runs at one place become one input; blank ones keep the clock going.
    const spots = [...new Set(runs.filter((r) => r.file).map((r) => `${r.x} ${r.y} ${r.size}`))];
    let last = "";
    if (backdrop) {
      const n = await input(Array.from({ length: frames }, (_, i) => ({ file: backdrop.files[i % backdrop.files.length]!, frames: 1 })));
      chains.push(base(n), `${place(n, backdrop.x, backdrop.y)}[o${n}]`); last = `[o${n}]`;
    }
    for (const spot of spots) {
      const [px, py, size] = spot.split(" ") as [string, string, string], empty = await blank(size), n = await input(runs.map((r) => ({ file: r.file && `${r.x} ${r.y} ${r.size}` === spot ? r.file : empty, frames: r.frames })));
      chains.push(last ? `${last}null[base${n}]` : base(n), `${place(n, +px, +py)}[o${n}]`); last = `[o${n}]`;
    }
    const d = Math.min(0.24, frames / format.fps / 4), fade = backdrop ? `,fade=t=in:st=0:d=${d}:alpha=1,fade=t=out:st=${frames / format.fps - d}:d=${d}:alpha=1` : "";
    // Nothing but blanks: the frame itself.
    if (!last) { chains.push(base(0)); last = "[base0]"; }
    chains.push(`${last}trim=end_frame=${frames},setpts=N/(${context.fps})/TB${fade},scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le[out]`);
    await ffmpeg([...inputs, "-filter_complex", chains.join(";"), "-map", "[out]", "-frames:v", String(frames), "-r", context.fps, "-c:v", "prores_ks", "-profile:v", "4444", "-alpha_bits", "16", "-qscale:v", "9", "-vendor", "apl0", "-pix_fmt", "yuva444p10le", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-video_track_timescale", String(Number(context.fps.split("/")[0])), out], stop);
  };
  /** Long rows of captions sit in many places. They are encoded a few places at a time and joined without encoding again, which every frame of ProRes allows. */
  const encodeLong = async (runs: Parameters<typeof encode>[0], out: string) => {
    const pieces: (typeof runs)[] = [[]];
    for (const r of runs) { const p = pieces.at(-1)!; if (r.file && new Set([...p, r].filter((q) => q.file).map((q) => `${q.x} ${q.y} ${q.size}`)).size > 3) pieces.push([r]); else p.push(r); }
    if (pieces.length === 1) return encode(runs, out);
    const files = pieces.map(() => join(x.dir, `.${randomUUID()}.mov`)), list = join(x.dir, `.${randomUUID()}.txt`); lists.push(...files, list);
    for (const [i, p] of pieces.entries()) await encode(p, files[i]!);
    await writeFile(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
    await ffmpeg(["-protocol_whitelist", "file", "-format_whitelist", "concat,mov", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-video_track_timescale", context.fps.split("/")[0]!, out], stop);
  };
  const runsOf = (s: Placed) => parts.get(s)!.flatMap((i) => { const c = captured[i]!; return c.runs.map((r) => ({ ...(r.file && { file: join(c.dir, r.file) }), frames: r.frames, x: c.x, y: c.y, size: `${c.w}x${c.h}` })); });
  const loops = loop.flatMap((i) => { const c = captured[i]!; return c.runs.flatMap((r) => Array<string | undefined>(r.frames).fill(r.file && join(c.dir, r.file))); }), some = loops.find((f) => f);
  const drawn: Drawn[] = [], jobs: (() => Promise<void>)[] = [];
  for (const [i, g] of graphics.entries()) {
    const runs = runsOf(g), file = join(x.dir, `graphic-${String(i + 1).padStart(2, "0")}-${g.scene.id}.mov`);
    if (!runs.some((r) => r.file)) { warnings.push(`Graphic "${g.id}" is empty and was left out.`); continue; }
    drawn.push({ name: `${g.scene.id} (${g.id})`, kind: "graphic", file, startFrame: g.startFrame, endFrame: g.endFrame, order: g.layer });
    jobs.push(() => encode(runs, file, g.field && some ? { files: loops.map((f) => f ?? some), x: captured[loop[0]!]!.x, y: captured[loop[0]!]!.y } : undefined));
  }
  // Captions stay with the clip whose words they show, so moving or deleting that clip takes them along.
  for (const [clip] of spans.entries()) {
    const mine = scenes.filter((s) => s.clip === clip), first = mine[0]?.startFrame;
    if (first === undefined) continue;
    let at = first;
    const runs = mine.flatMap((s) => { const gap = s.startFrame - at, r = runsOf(s); at = s.endFrame; return [...(gap > 0 ? [{ frames: gap, x: 0, y: 0, size: "" }] : []), ...r]; }), file = join(x.dir, `captions-${String(clip + 1).padStart(3, "0")}.mov`);
    if (!runs.some((r) => "file" in r && r.file)) continue;
    drawn.push({ name: "Captions", kind: "captions", file, startFrame: first, endFrame: at, order: CAPTIONS });
    jobs.push(() => encodeLong(runs, file));
  }
  try {
    let next = 0, done = 0;
    await Promise.all([0, 1].map(async () => { for (let j; (j = jobs[next++]);) { x.signal?.throwIfAborted(); await j(); x.onProgress?.(0.6 + 0.4 * ++done / jobs.length); } }));
  } finally { await Promise.all(lists.map((f) => rm(f, { force: true }))); }
  const heard = graphics.flatMap((g): Heard[] => { const sounds = captured[parts.get(g)![0]!]!.sounds; return g.heard && sounds ? [{ id: g.id, scene: g.scene.id, startFrame: g.startFrame, sounds, volume: g.heard }] : []; });
  return { drawn, heard, warnings };
}
