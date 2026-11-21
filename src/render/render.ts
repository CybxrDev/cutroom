import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { faceTrack, getProxy } from "../analyze/index.ts";
import type { FaceTrack } from "../analyze/types.ts";
import { FFPROBE, ffmpeg, run } from "../core/ffmpeg.ts";
import { hideInProps } from "../core/masks.ts";
import { renderCacheDir } from "../core/paths.ts";
import type { Rect, Timeline, Transcript } from "../core/schema.ts";
import { Timeline as TimelineSchema } from "../core/schema.ts";
import { getMedia, getProject, getTranscript } from "../core/store.ts";
import { clipSpans, outputWords, resolveAnchor } from "../core/time.ts";
import type { Span } from "../core/time.ts";
import { captionBand, captionPages, hashOf, loadFormat, loadScene, loadStyle, resolveProps, sceneFiles, sceneFormat, sceneInput, soundLevel, speechDuring } from "../scenes/index.ts";
import type { Scene, Surroundings } from "../scenes/index.ts";
import { checkCovered } from "../repair/index.ts";
import { renderAudio } from "./audio.ts";
import type { SceneTrack } from "./audio.ts";
import { WARNINGS, backdropCache, captureAll, startsWith } from "./capture.ts";
import type { CaptureRequest } from "./capture.ts";
import { prepareFixes, tablesDir } from "./fixes.ts";
import { probeWithProxy } from "./probe.ts";
import type { Source } from "./probe.ts";
import { PICTURE_LAYER, canGoBehind, clipView, faceBox, planSegments, rational, segmentGraph } from "./video.ts";
import type { Layer, Segment, VideoContext } from "./video.ts";

export type FaceLookup = (projectId: string, mediaId: string, range: { start: number; end: number; signal?: AbortSignal }) => Promise<FaceTrack | undefined>;
export type RenderOptions = { quality?: "draft" | "final"; signal?: AbortSignal; report?: (progress: number, stage?: string) => void; faces?: FaceLookup };
export type RenderResult = { file: string; duration: number; warnings: string[] };

/** Overlays longer than this are drawn in pieces, which spreads the work over the pages and keeps each cache entry small. */
const CHUNK_FRAMES = 90;
const CAPTION_LAYER = 10_000;
const CACHE_BYTES = 4e9;
/** A third encoder at full size adds a third more memory and no speed. */
const SEGMENTS_AT_ONCE = { draft: 3, final: 2 };

/** Everything the picture and sound passes need. `only` limits graphics to one output frame. */
async function prepare(projectId: string, input: Timeline, o: RenderOptions & { scale: number; only?: number; /** Hears about slow repairs of the footage. */ fixing?: (f: number, stage: string) => void }) {
  const timeline = TimelineSchema.parse(input), { format } = timeline, { signal, scale } = o, warnings: string[] = [];
  warnings.push(...await checkCovered(projectId, timeline));
  const project = await getProject(projectId), spans = clipSpans(timeline), totalFrames = spans.at(-1)!.endFrame;
  const cacheDir = renderCacheDir(projectId);
  const style = await loadStyle(timeline.style);
  const info = format.id ? await loadFormat(format.id).catch((e: Error) => { warnings.push(`${e.message} Default safe areas were used.`); return undefined; }) : undefined;
  const sceneSize = sceneFormat(format, info);
  const shown = (s: number, e: number) => o.only === undefined || (s <= o.only && e > o.only);
  const near = spans.filter((s, i) => o.only === undefined || shown(s.startFrame, s.endFrame) || spans[i + 1] && shown(spans[i + 1]!.startFrame, spans[i + 1]!.endFrame));

  const transcripts = new Map<string, Transcript>();
  const speakers = new Set(timeline.main.flatMap((c) => c.secondary?.mediaId ? [c.mediaId, c.secondary.mediaId] : [c.mediaId]));
  for (const m of timeline.audio.masks ?? []) speakers.add(m.mediaId);
  for (const id of speakers) { const t = await getTranscript(projectId, id); if (t) transcripts.set(id, t); }
  if (timeline.captions.enabled && !transcripts.size) warnings.push("No captions: none of the clips has a transcript yet. Analyze the media first, or turn captions off.");

  const ids = new Set([
    ...near.flatMap((s) => [s.clip.mediaId, ...(s.clip.secondary?.mediaId ? [s.clip.secondary.mediaId] : []), ...[s.clip.repair, s.clip.secondary?.repair].flatMap((r) => r?.cut?.mediaId ? [r.cut.mediaId] : [])]),
    ...timeline.overlays.flatMap((x) => x.type === "media" ? [x.mediaId] : []),
    ...(o.only === undefined ? [...timeline.audio.music.map((m) => m.mediaId), ...timeline.audio.sfx.map((s) => s.sound).filter((s) => project.media.some((m) => m.id === s))] : []),
  ]);
  const sources = new Map<string, Source>();
  // Drafts read the analysis proxy: it seeks fast and is already upright and tone mapped.
  for (const id of ids) { const m = getMedia(project, id); sources.set(id, await probeWithProxy(m, scale < 1 && m.kind === "video" ? await getProxy(projectId, id).catch(() => undefined) : undefined, signal)); }
  for (const { clip } of near) {
    if (clip.freeze) continue;
    const own = sources.get(clip.mediaId)!, view = clipView(sources, clip), length = clip.out - clip.in, split = clip.layout.type === "split" || clip.layout.type === "pip";
    const short = (s: Source, end: number, what: string) => { if (s.kind !== "image" && !s.loops && end > s.duration + 0.25) warnings.push(`Clip "${clip.id}" runs to ${end.toFixed(2)}s of "${s.id}", which is only ${s.duration.toFixed(2)}s long. ${what}`); };
    if (!own.video && clip.secondary && !view) warnings.push(`Clip "${clip.id}" is a voice-over, but its secondary has no picture either. The background is shown.`);
    short(own, clip.out, own.video ? "The last frame is held." : "The rest is silent.");
    if (view && view.id !== own.id) short(sources.get(view.id)!, view.from + length, "The last frame is held.");
    else if (split && view) short(sources.get(clip.secondary?.mediaId ?? clip.mediaId)!, (clip.secondary?.in ?? clip.in) + length, "The last frame of the second picture is held.");
  }

  const layers: Layer[] = [], requests: CaptureRequest[] = [], pending: { layer: number; startFrame: number; request: number; whole: boolean; field: boolean; behind: boolean; begins: number; ends: number; heard: number }[] = [], heard: SceneTrack[] = [];
  const hidden: [number, number][] = [];
  type Placed = { scene: Scene; given: Record<string, unknown>; startFrame: number; endFrame: number; layer: number; behind?: boolean | undefined; whole?: boolean; field?: boolean; /** Volume of its sounds. */ heard?: number };
  const scenes: Placed[] = [], pages: [number, number][] = [];
  const addScene = async ({ scene, given, startFrame, endFrame, layer, behind = false, whole = false, field = false, heard = 0 }: Placed, around?: Surroundings) => {
    const props = resolveProps(scene, hideInProps(given, scene.props, timeline.audio.hidden)), { images, key: imageKey } = await sceneFiles(scene, props, (id) => getMedia(project, id));
    const length = endFrame - startFrame, inputFor = sceneInput(style, sceneSize, props, Math.round(length / format.fps * 1000) / 1000, around);
    for (let from = 0; from < length; from += CHUNK_FRAMES) {
      let a = from, b = Math.min(length, from + CHUNK_FRAMES);
      // A transition after the scene still shows its last frame.
      const leaving = o.only !== undefined && b === length && layer <= PICTURE_LAYER && o.only >= endFrame && near.some((s) => s.startFrame === endFrame && s.clip.transitionIn);
      if (!shown(startFrame + a, startFrame + b) && !leaving) continue;
      if (o.only !== undefined) { a = leaving ? length - 1 : o.only - startFrame; b = a + 1; }
      pending.push({ layer, startFrame: startFrame + a, request: requests.length, whole, field, behind, begins: startFrame, ends: endFrame, heard: from ? 0 : heard });
      requests.push({ scene, style, input: inputFor, images, imageKey, scale, from: a, to: b });
    }
  };
  for (const x of timeline.overlays) {
    const at = resolveAnchor(timeline, x.at, transcripts);
    if (at === undefined) { warnings.push(`Overlay "${x.id}" was left out: the clip or word it is attached to is no longer in the edit.`); continue; }
    const startFrame = Math.round(at * format.fps);
    let endFrame = Math.min(totalFrames, startFrame + Math.max(1, Math.round(x.duration * format.fps)));
    // A scene that is the picture of a clip ends with it: rounding must not leave a bare frame, or a frame of it over the next clip.
    if (x.type === "scene" && x.layer <= PICTURE_LAYER) endFrame = spans.find((s) => Math.abs(s.endFrame - endFrame) === 1)?.endFrame ?? endFrame;
    if (startFrame >= totalFrames) { warnings.push(`Overlay "${x.id}" was left out: it starts after the end of the edit.`); continue; }
    if (x.type === "media") {
      if (!sources.get(x.mediaId)!.video) throw new Error(`Overlay "${x.id}" uses "${x.mediaId}", which has no picture.`);
      layers.push({ kind: "media", overlay: x, layer: x.layer, startFrame, endFrame, ...(x.behind && { behind: true }) });
    } else {
      const scene = await loadScene(x.scene);
      if (scene.captions === "hide") hidden.push([startFrame, endFrame]);
      scenes.push({ scene, given: x.props, startFrame, endFrame, layer: x.layer, behind: x.behind, heard: soundLevel(scene, style, x.volume) });
    }
  }
  if (timeline.captions.enabled && transcripts.size) {
    const scene = await loadScene(timeline.captions.preset);
    if (!scene.props.words) throw new Error(`"${scene.id}" is not a caption preset: it has no "words" prop.`);
    for (const p of captionPages(timeline, transcripts, style.caption.meaning)) {
      const startFrame = Math.round(p.start * format.fps), endFrame = Math.min(totalFrames, Math.max(startFrame + 1, Math.round(p.end * format.fps))), mid = (startFrame + endFrame) / 2;
      if (startFrame >= totalFrames || hidden.some(([a, b]) => mid >= a && mid < b)) continue;
      pages.push([startFrame, endFrame]);
      scenes.push({ scene, given: { words: p.words, ...(scene.props.position ? { position: timeline.captions.position === "upper" && !scene.props.position.options?.includes("upper") ? "top" : timeline.captions.position } : {}) }, startFrame, endFrame, layer: CAPTION_LAYER });
    }
  }

  // Clips that show nothing of their own: what lies on them is the whole picture, over the style's backdrop.
  const empty = spans.filter((s) => { const m = project.media.find((m) => m.id === s.clip.mediaId), other = project.media.find((m) => m.id === s.clip.secondary?.mediaId); return m?.kind === "audio" && (!other || other.kind === "audio"); });
  const covers = [...layers.flatMap((l) => l.kind === "media" && !l.overlay.rect ? [l] : []), ...scenes.filter((x) => x.scene.stage && x.given.set !== "none")];
  const during = (x: { startFrame: number; endFrame: number }, s: { startFrame: number; endFrame: number }) => Math.min(x.endFrame, s.endFrame) - Math.max(x.startFrame, s.startFrame);
  for (const x of scenes) {
    if (x.layer === CAPTION_LAYER || x.scene.stage) continue;
    const length = x.endFrame - x.startFrame, under = [...scenes.filter((y) => y !== x && y.layer !== CAPTION_LAYER && (y.layer < x.layer || y.layer === x.layer && y.startFrame < x.startFrame)), ...covers];
    x.whole = empty.reduce((n, s) => n + Math.max(0, during(x, s)), 0) >= length - 1 && !under.some((y) => during(x, y) > Math.min(length * .3, 10));
    // Over footage such a scene brings the backdrop with it.
    if (!x.whole && (x.scene.backdrop || style.backdrop.everywhere && x.scene.tags.includes("full-screen"))) x.whole = x.field = true;
  }
  const bare = spans.filter((s) => (empty.includes(s) ? !covers.some((c) => c.startFrame <= s.startFrame && c.endFrame >= s.endFrame) : (clip => clip.layout.type === "fit" && clip.layout.background === "style" || [clip.repair, clip.secondary?.repair].some((r) => r?.cut && !r.cut.mediaId && !r.cut.color))(s.clip)) && near.includes(s));

  const faces = new Map<string, FaceTrack>(), lookup: FaceLookup = o.faces ?? faceTrack;
  const wanted = new Map<string, { start: number; end: number }[]>(), curious = scenes.filter((x) => x.scene.usesFace && shown(x.startFrame, x.endFrame));
  for (const span of near) {
    const { clip } = span, view = clipView(sources, clip);
    if (!view) continue;
    const l = view.layout, watched = curious.some((x) => x.startFrame < span.endFrame && x.endFrame > span.startFrame);
    const second = l.type === "split" || l.type === "pip" ? { id: clip.secondary?.mediaId ?? clip.mediaId, from: clip.secondary?.in ?? clip.in, crop: l.secondaryCrop } : undefined;
    for (const p of [{ id: view.id, from: view.from, crop: l.type === "split" || l.type === "pip" ? l.primaryCrop : undefined }, ...(second ? [second] : [])]) {
      const s = sources.get(p.id)!, sameShape = Math.abs(s.width / s.height - format.width / format.height) < 0.02;
      // Looking for faces in gameplay and screen recordings is slow and finds game characters.
      if (s.kind === "image" || ["gameplay", "screen"].includes(getMedia(project, p.id).role)) continue;
      const framing = !p.crop && !(l.type === "fit" && (!l.amount || l.focus !== "auto")) && !(l.type === "fill" && (l.focus !== "auto" || sameShape && !clip.zoom));
      if (framing || watched) wanted.set(p.id, [...(wanted.get(p.id) ?? []), { start: p.from, end: p.from + clip.out - clip.in }]);
    }
  }
  for (const [id, ranges] of wanted) {
    // Clips picked from all over a long recording must not cause everything between them to be searched.
    const merged: { start: number; end: number }[] = [];
    for (const r of ranges.sort((a, b) => a.start - b.start)) { const last = merged.at(-1); if (last && r.start - last.end < 30) last.end = Math.max(last.end, r.end); else merged.push({ ...r }); }
    try {
      const parts: FaceTrack[] = [];
      for (const r of merged) { const part = await lookup(projectId, id, { ...r, signal }); if (part) parts.push(part); }
      if (parts.length) faces.set(id, { ...parts[0]!, samples: parts.flatMap((x) => x.samples), cuts: parts.flatMap((x) => x.cuts) });
    } catch (e) {
      signal?.throwIfAborted();
      warnings.push(`Faces were not tracked in "${id}", so it is framed on the centre. (${(e as Error).message.split("\n")[0]})`);
    }
  }

  const under = [...layers, ...scenes].filter((x) => x.behind && shown(x.startFrame, x.endFrame)), fits = (s: Span) => { const v = clipView(sources, s.clip); return !!v && canGoBehind(s.clip, v.layout); };
  if (under.length && near.some((s) => under.some((x) => x.startFrame < s.endFrame && x.endFrame > s.startFrame) && !fits(s))) warnings.push("Something meant to lie behind the person is in front in part: this works in clips whose picture fills the frame, not in split or bordered ones.");
  const asked = near.some((s) => s.clip.repair || s.clip.secondary?.repair) || under.length > 0;
  const fixes = asked ? await prepareFixes(project, near, sources, { behind: under.map((x) => ({ start: x.startFrame / format.fps, end: x.endFrame / format.fps })), fine: scale === 1, ...(o.only !== undefined && { at: o.only / format.fps }), signal, report: o.fixing, warnings }) : undefined;

  const words = scenes.some((x) => x.scene.usesSpeech) ? outputWords(timeline, transcripts) : [];
  const context: VideoContext = { timeline, width: format.width * scale, height: format.height * scale, fps: rational(format.fps), rate: format.fps, ...(fixes && { fixes }), background: `0x${style.colors.bg.slice(1)}`, sources, faces, layers };
  for (const x of scenes) {
    const face = x.scene.usesFace && shown(x.startFrame, x.endFrame) ? faceBox(context, spans, x.startFrame, x.endFrame) : undefined;
    if (x.behind && x.scene.id === "back-word" && face && face.w > 0.5) warnings.push("The person fills most of the frame, so the word behind them can hardly be read. Use a wider shot, or put the title in front.");
    const captioned = x.layer !== CAPTION_LAYER && pages.some(([a, b]) => a < x.endFrame && b > x.startFrame);
    const around = x.scene.usesFace || x.scene.usesSpeech || x.whole ? { face: face ?? null, captions: captioned ? captionBand(style, sceneSize, timeline.captions.position) : null, ...(x.scene.usesSpeech && { speech: speechDuring(timeline, words, x.startFrame, x.endFrame) }), ...(x.whole && { whole: true }) } : undefined;
    await addScene(x, around);
  }
  // The backdrop is drawn once as a loop, so it costs the same for a short and a long video, and nothing the next time.
  let loop: { at: number; request: number }[] = [], loopFrames = 0;
  const fields = scenes.filter((x) => x.field && shown(x.startFrame, x.endFrame));
  if (bare.length || fields.length) {
    const scene = await loadScene(style.backdrop.scene), props = resolveProps(scene, style.backdrop.props);
    loopFrames = Math.max(1, Math.round(scene.duration * format.fps));
    const input = sceneInput(style, sceneSize, props, loopFrames / format.fps), used = (f: number) => o.only === undefined ? [...bare, ...fields].some((s) => { const a = s.startFrame % loopFrames, n = s.endFrame - s.startFrame; return n >= loopFrames - CHUNK_FRAMES || (f + CHUNK_FRAMES > a && f < a + n) || (f + CHUNK_FRAMES > a - loopFrames && f < a - loopFrames + n); }) : true;
    // Transitions run a little past the end of a clip, so with any of them the whole loop is drawn.
    const all = timeline.main.some((c) => c.transitionIn);
    for (let from = 0; from < loopFrames; from += CHUNK_FRAMES) {
      let a = from, b = Math.min(loopFrames, from + CHUNK_FRAMES);
      if (o.only !== undefined) { const f = o.only % loopFrames; if (f < a || f >= b) continue; a = f; b = f + 1; } else if (!all && !used(from)) continue;
      loop.push({ at: a, request: requests.length });
      requests.push({ scene, style, input, images: {}, imageKey: "", scale, from: a, to: b, loop: true });
    }
  }
  /** Draws the graphics and puts every layer in stacking order. */
  const drawGraphics = async (stop = signal, onProgress?: (f: number) => void) => {
    const { captured, software } = await captureAll(requests, join(cacheDir, "overlays"), { signal: stop, onProgress });
    if (software) warnings.push("The 3D scenes were drawn without the graphics chip, because the browser could not use it here. They look the same but take several times longer.");
    if (loop.length) {
      const files: (string | undefined)[] = Array(loopFrames).fill(undefined), first = captured[loop[0]!.request]!;
      for (const x of loop) { const c = captured[x.request]!; let f = x.at; for (const r of c.runs) for (let i = 0; i < r.frames; i++) files[f++] = r.file && `../${basename(c.dir)}/${r.file}`; }
      const some = files.find((f) => f);
      // Whatever was not needed is never shown; a neighbour stands in, so that every position has a file.
      if (some) context.backdrop = { dir: first.dir, x: first.x, y: first.y, w: first.w, h: first.h, files: files.map((f) => f ?? some) };
      for (const x of loop) warnings.push(...captured[x.request]!.warnings.map((w) => `The backdrop "${style.backdrop.scene}" ${WARNINGS[w]}.`));
    }
    for (const p of pending) { const c = captured[p.request]!, r = requests[p.request]!; if (p.heard && c.sounds) heard.push({ at: p.startFrame / format.fps, sounds: c.sounds, volume: p.heard }); warnings.push(...c.warnings.map((w) => `Scene "${r.scene.id}" ${WARNINGS[w]}.`)); if (c.runs.some((x) => x.file)) layers.push({ kind: "scene", captured: c, layer: p.layer, startFrame: p.startFrame, endFrame: p.startFrame + r.to - r.from, whole: p.whole, field: p.field, ...(p.behind && { behind: true }), begins: p.begins, ends: p.ends }); }
    layers.sort((a, b) => a.layer - b.layer);
  };
  return { cwd: fixes && [...fixes.values()].some((f) => f.table) ? { cwd: tablesDir(projectId) } : {}, timeline, spans, sources, transcripts, layers, warnings, cacheDir, context, totalFrames, drawGraphics, heard, media: new Map(project.media.map((m) => [m.id, m])) };
}

/** Half size, kept even in both directions. */
const draftScale = (f: Timeline["format"]) => f.width % 4 || f.height % 4 ? 1 : 0.5;

let encoders: Promise<string> | undefined;
/** The Mac hardware encoder matches x264 crf 18 here at over twice the speed; x264 is the fallback elsewhere. */
async function encoder(quality: "draft" | "final"): Promise<string[]> {
  encoders ??= ffmpeg(["-f", "lavfi", "-i", "color=s=256x256:d=0.1", "-c:v", "h264_videotoolbox", "-q:v", "60", "-f", "null", "-"]).then(() => "h264_videotoolbox", () => "libx264");
  return await encoders === "h264_videotoolbox" ? ["-c:v", "h264_videotoolbox", "-q:v", quality === "draft" ? "52" : "65", "-profile:v", "high"] : ["-c:v", "libx264", ...(quality === "draft" ? ["-preset", "ultrafast", "-crf", "24"] : ["-preset", "veryfast", "-crf", "18"]), "-profile:v", "high"];
}
const COLOR = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];

/** Encodes one segment, or returns it from the cache when nothing that affects it has changed. */
async function encodeSegment(c: VideoContext, s: Segment, codec: string[], dir: string, tmp: string, o: { signal?: AbortSignal; cwd?: string }): Promise<string> {
  const { signal } = o;
  const g = segmentGraph(c, s), frames = s.endFrame - s.startFrame;
  const file = join(dir, `${hashOf(JSON.stringify([g.inputs, g.filter, g.lists, g.files, codec, frames]))}.mp4`);
  if (await startsWith(file, "ftyp", 4)) { const now = new Date(); await utimes(file, now, now); return file; }
  const name = randomUUID(), partial = join(dir, `.${name}.mp4`), lists: string[] = [];
  for (const l of g.lists) {
    // Picture names are relative, so the list lives beside them and no path needs quoting.
    const list = join(l.dir, `${name}-${lists.length}.txt`);
    await writeFile(list, l.text); lists.push(list);
  }
  try {
    const script = join(tmp, `${name}.graph`);
    await writeFile(script, g.filter);
    await ffmpeg([...g.inputs.map((a) => a.replace(/^LIST(\d+)$/, (_, i) => lists[+i]!)), "-/filter_complex", script, "-map", "[out]", "-an", "-frames:v", String(frames), ...codec, "-bf", "0", "-g", String(Math.round(c.rate * 2)), ...COLOR, "-video_track_timescale", "90000", partial], o);
    const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", partial], { signal });
    if (Number(stdout) !== frames) throw new Error(`Clip "${s.span.clip.id}" gave ${Number(stdout) || 0} of ${frames} frames. Its footage may be damaged near ${s.span.clip.in.toFixed(1)}s.`);
    await rename(partial, file);
    return file;
  } finally { await Promise.all([partial, ...lists].map((f) => rm(f, { force: true }))); }
}

/** Removes the least recently used cache entries once the cache is too big. */
async function pruneCache(dir: string, kinds = ["segments", "overlays"], most = CACHE_BYTES) {
  const entries: { path: string; size: number; at: number }[] = [];
  for (const kind of kinds) for (const name of await readdir(join(dir, kind)).catch(() => [] as string[])) {
    const path = join(dir, kind, name), s = await stat(path).catch(() => undefined);
    if (!s) continue;
    const size = s.isDirectory() ? (await Promise.all((await readdir(path)).map((f) => stat(join(path, f)).then((x) => x.size, () => 0)))).reduce((a, b) => a + b, 0) : s.size;
    entries.push({ path, size, at: s.mtimeMs });
  }
  let total = entries.reduce((n, e) => n + e.size, 0);
  for (const e of entries.sort((a, b) => a.at - b.at)) { if (total <= most) break; await rm(e.path, { recursive: true, force: true }); total -= e.size; }
}

/** Renders the whole edit. Heavy: run it inside a job. Unchanged parts of earlier renders are reused. */
export async function renderTimeline(projectId: string, input: Timeline, outFile: string, o: RenderOptions = {}): Promise<RenderResult> {
  const quality = o.quality ?? "draft", { signal } = o;
  let begun = 0;
  const report = (f: number, stage?: string) => o.report?.(begun + (1 - begun) * f, stage);
  report(0, "Reading footage");
  const p = await prepare(projectId, input, { ...o, scale: quality === "draft" ? draftScale(input.format) : 1, fixing: (f, stage) => { begun = f * 0.5; o.report?.(begun, stage); } });
  const out = resolve(outFile), segmentsDir = join(p.cacheDir, "segments"), tmp = join(p.cacheDir, `tmp-${randomUUID()}`);
  if ([...p.sources.values()].some((s) => resolve(s.soundPath) === out)) throw new Error("The output file is one of the source files. Choose another name.");
  await Promise.all([segmentsDir, tmp, dirname(out)].map((d) => mkdir(d, { recursive: true })));
  const partial = join(dirname(out), `.${randomUUID()}.mp4`);
  try {
    const segments = planSegments(p.spans, p.timeline.format.fps), files: string[] = [];
    // The first failure stops everything else, and nothing is left running when this returns.
    const failure = new AbortController(), stop = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
    let error: unknown;
    const guard = <T>(work: Promise<T>) => work.catch((e: unknown) => { error ??= e; failure.abort(); return undefined; });
    report(0.02, "Drawing captions and graphics");
    const drawing = p.drawGraphics(stop, (f) => report(0.02 + f * 0.43, "Drawing captions and graphics"));
    const sound = guard(renderAudio({ scenes: () => drawing.then(() => p.heard), timeline: p.timeline, spans: p.spans, sources: p.sources, transcripts: p.transcripts, media: p.media, layers: [...p.layers], dir: tmp, cacheDir: p.cacheDir, signal: stop, warnings: p.warnings }));
    const picture = guard((async () => {
      await drawing;
      const codec = await encoder(quality);
      let next = 0, done = 0;
      report(0.45, "Cutting and compositing");
      await Promise.all(Array.from({ length: SEGMENTS_AT_ONCE[quality] }, () => guard((async () => {
        for (let i; (i = next++) < segments.length;) {
          stop.throwIfAborted();
          const s = segments[i]!;
          files[i] = await encodeSegment(p.context, s, codec, segmentsDir, tmp, { signal: stop, ...p.cwd });
          done += s.endFrame - s.startFrame;
          report(0.45 + done / p.totalFrames * 0.48, "Cutting and compositing");
        }
      })())));
    })());
    await picture;
    if (!error) report(0.93, "Mixing sound");
    const audio = await sound;
    signal?.throwIfAborted();
    if (error || !audio) throw error;
    report(0.97, "Finishing the file");
    const list = join(segmentsDir, `.${randomUUID()}.txt`);
    await writeFile(list, ["ffconcat version 1.0", ...segments.flatMap((s, i) => [`file ${files[i]!.slice(segmentsDir.length + 1)}`, `duration ${((s.endFrame - s.startFrame) / p.timeline.format.fps).toFixed(6)}`])].join("\n"));
    try {
      await ffmpeg(["-protocol_whitelist", "file", "-format_whitelist", "concat,mov", "-f", "concat", "-safe", "0", "-i", list, ...audio, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", quality === "draft" ? "128k" : "256k", "-video_track_timescale", "90000", "-movflags", "+faststart", partial], { signal });
    } finally { await rm(list, { force: true }); }
    await rename(partial, out);
    await Promise.all([pruneCache(p.cacheDir), pruneCache(p.cacheDir, ["tables"], 1e8), pruneCache(dirname(backdropCache()), [basename(backdropCache())], 1e9)]);
    report(1, "Done");
    return { file: out, duration: p.totalFrames / p.timeline.format.fps, warnings: [...new Set(p.warnings)] };
  } finally { await Promise.all([rm(tmp, { recursive: true, force: true }), rm(partial, { force: true })]); }
}

/** One finished frame as a JPEG, without rendering the video. Returns the time actually shown. */
export async function renderStill(projectId: string, input: Timeline, t: number, o: { outFile?: string; signal?: AbortSignal; faces?: FaceLookup; quality?: "draft" | "final" } = {}): Promise<{ file: string; time: number; warnings: string[]; /** Heads of characters in the scene that is the picture, largest first, in shares of the frame. */ heads: Rect[] }> {
  const { fps } = input.format, last = clipSpans(input).at(-1)!.endFrame - 1, frame = Math.min(last, Math.max(0, Math.floor(t * fps + 1e-6)));
  const p = await prepare(projectId, input, { ...o, scale: o.quality === "final" ? 1 : draftScale(input.format), only: frame });
  await p.drawGraphics();
  const whole = planSegments(p.spans, fps).find((s) => frame >= s.startFrame && frame < s.endFrame)!;
  // A transition's progress depends on its length, so it is rendered up to this frame; elsewhere one frame is enough.
  const g = segmentGraph(p.context, whole.from ? whole : { ...whole, startFrame: frame, endFrame: frame + 1 });
  const out = resolve(o.outFile ?? join(p.cacheDir, "stills", `${randomUUID()}.jpg`)), lists: string[] = [];
  await mkdir(dirname(out), { recursive: true });
  try {
    for (const l of g.lists) { const list = join(l.dir, `${randomUUID()}.txt`); await writeFile(list, l.text); lists.push(list); }
    const filter = `${g.filter};[out]trim=start_frame=${whole.from ? frame - whole.startFrame : 0},scale=out_range=pc:out_color_matrix=bt601,format=yuvj420p[still]`;
    await ffmpeg([...g.inputs.map((a) => a.replace(/^LIST(\d+)$/, (_, i) => lists[+i]!)), "-filter_complex", filter, "-map", "[still]", "-frames:v", "1", "-update", "1", "-q:v", "3", out], { signal: o.signal, ...p.cwd });
  } finally { await Promise.all(lists.map((f) => rm(f, { force: true }))); }
  const heads = p.layers.flatMap((l) => l.kind === "scene" && l.layer <= PICTURE_LAYER ? l.captured.heads ?? [] : []);
  return { file: out, time: frame / fps, warnings: [...new Set(p.warnings)], heads };
}
