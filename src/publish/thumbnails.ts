import { copyFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { faceTrack } from "../analyze/index.ts";
import type { FaceSample, FaceTrack } from "../analyze/types.ts";
import { toSdr } from "../analyze/video.ts";
import { SAFE_INPUT, ffmpeg, FFMPEG, run } from "../core/ffmpeg.ts";
import type { Media, Rect, Timeline, Transcript } from "../core/schema.ts";
import { getMedia, getProject } from "../core/store.ts";
import { clipSpans, resolveAnchor } from "../core/time.ts";
import { captureAll } from "../render/capture.ts";
import { renderStill } from "../render/index.ts";
import { probeSource } from "../render/probe.ts";
import { PICTURE_LAYER } from "../render/video.ts";
import { SceneInfo, hashOf, loadStyle, resolveProps, sceneFormat, sceneInput } from "../scenes/index.ts";
import type { Scene } from "../scenes/index.ts";

/** A moment of the footage, or of the edit itself where a scene is the picture: `ref` names it in later calls. `at` is where the edit shows it. */
export type Candidate = { ref: string; mediaId: string; t: number; at: number; face?: Rect; score: number; /** A small picture of a moment of the edit. */ picture?: string };
/** Stands where a media id would, for frames of the edit itself: "edit@10.5". */
export const EDIT = "edit";
export const DESIGNS = ["side", "blocks", "panel", "giant"] as const;
export type ThumbnailForm = { frame: string; text: string; accent?: string; design?: (typeof DESIGNS)[number] };
type Options = { signal?: AbortSignal | undefined; faces?: typeof faceTrack | undefined };

/** YouTube takes up to 50MB; many other upload pages and tools still stop at 2MB, so files stay under that. */
export const MAX_BYTES = 2_000_000;
const NEAR = 0.45, STEP = 0.1;

/** The edit as a picture without words laid over it: no captions, and of its graphics only the scenes that are the picture themselves. */
const bare = (t: Timeline): Timeline => ({ ...t, captions: { ...t.captions, enabled: false }, overlays: t.overlays.filter((o) => o.type === "media" || o.layer <= PICTURE_LAYER) });
/** Draws one frame of the edit without captions, at the size of the edit unless it is only to be judged. Returns where a character's head is. */
export async function editFrame(projectId: string, t: Timeline, at: number, out: string, o: Options & { small?: boolean } = {}): Promise<Rect | undefined> {
  const { file, heads } = await renderStill(projectId, bare(t), at, { quality: o.small ? "draft" : "final", ...(o.signal && { signal: o.signal }), ...(o.faces && { faces: o.faces }) });
  try { await copyFile(file, out); } finally { await rm(file, { force: true }); }
  return heads[0];
}
const asPicture = (path: string, t: Timeline): Media => ({ id: EDIT, name: EDIT, path, kind: "image", duration: 0, width: t.format.width, height: t.format.height, hasAudio: false, role: "other" }) as Media;

type Look = { t: number; score: number; tiny: Buffer };
/** Every frame around `t`, judged at full detail: how sharp the subject is, and whether the eyes stand out, which they do not in a blink. */
async function look(m: Media, sar: string, t: number, from: number, to: number, face: FaceSample | undefined, signal?: AbortSignal): Promise<Look | undefined> {
  const start = Math.max(from, t - NEAR), count = m.kind === "image" ? 1 : Math.max(1, Math.floor((Math.min(to, t + NEAR) - start) / STEP)), S = 160;
  const pad = 0.08, crop = face ? `crop=iw*${Math.min(1, face.w * (1 + 2 * pad)).toFixed(4)}:ih*${Math.min(1, face.h * (1 + 2 * pad)).toFixed(4)}:iw*${Math.max(0, face.x - face.w * pad).toFixed(4)}:ih*${Math.max(0, face.y - face.h * pad).toFixed(4)},` : "";
  const graph = `[0:V:0]${m.kind === "image" ? "" : `fps=${1 / STEP},`}${sar}split[a][b];[a]${crop}scale=${S}:${S}:flags=area,format=gray,scale=${S}:${S}[c];[b]scale=32:18:flags=area,format=rgb24[d]`;
  const read = (label: string) => run(FFMPEG, ["-v", "error", "-nostdin", ...(m.kind === "image" ? [] : ["-ss", start.toFixed(3)]), ...SAFE_INPUT, "-i", m.path, "-filter_complex", graph, "-map", label, "-frames:v", String(count), "-f", "rawvideo", "-", "-map", label === "[c]" ? "[d]" : "[c]", "-frames:v", String(count), "-f", "null", "-"], signal ? { signal } : {});
  const [big, small] = [(await read("[c]")).stdout, (await read("[d]")).stdout], n = Math.min(Math.floor(big.length / (S * S)), Math.floor(small.length / (32 * 18 * 3)));
  if (!n) return undefined;
  const judged = Array.from({ length: n }, (_, i) => {
    const g = big.subarray(i * S * S, (i + 1) * S * S);
    let sum = 0, sq = 0, lap = 0;
    for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) { const k = y * S + x, v = g[k]!; sum += v; sq += v * v; lap += (4 * v - g[k - 1]! - g[k + 1]! - g[k - S]! - g[k + S]!) ** 2; }
    const all = (S - 2) ** 2, mean = sum / all, spread = Math.sqrt(Math.max(1, sq / all - mean * mean)), sharp = Math.sqrt(lap / all) / spread;
    // The band of the eyes in a detector's box, brow and cheeks left out. Open eyes put dark next to light there, up and down.
    let eyes = 0, c = 0;
    if (face) for (let y = Math.round(S * 0.34); y < S * 0.5; y++) for (const [a, b] of [[0.2, 0.44], [0.56, 0.8]] as const) for (let x = Math.round(S * a); x < S * b; x++) { eyes += Math.abs(g[(y + 2) * S + x]! - g[(y - 2) * S + x]!); c++; }
    const exposure = 1 - Math.min(1, Math.abs(mean - 125) / 125);
    return { t: start + i * STEP, sharp, eyes: c ? eyes / c / spread : 0, spread, exposure, tiny: Buffer.from(small.subarray(i * 1728, (i + 1) * 1728)) };
  });
  const top = (f: (x: (typeof judged)[number]) => number) => Math.max(1e-6, ...judged.map(f)), s = top((x) => x.sharp), e = top((x) => x.eyes);
  const best = judged.map((x) => ({ x, v: x.sharp / s + (face ? 1.5 * x.eyes / e : 0) })).sort((a, b) => b.v - a.v)[0]!.x;
  return { t: m.kind === "image" ? 0 : best.t, tiny: best.tiny, score: Math.min(1.2, best.sharp * 2.2) + Math.min(1, best.spread / 55) * 0.6 + best.exposure * 0.6 + Math.min(1, best.eyes * 2) * (face ? 0.6 : 0) };
}
const unlike = (a: Buffer, b: Buffer) => { let n = 0; for (let i = 0; i < a.length; i++) n += Math.abs(a[i]! - b[i]!); return n / a.length; };
const squarePixels = "scale='trunc(iw*sar/2)*2:ih',setsar=1,";

/** The best moments of what the edit shows, taken from the source files and so without captions or graphics. Best first, each clearly unlike the others when the footage allows. */
export async function candidates(projectId: string, t: Timeline, transcripts: Map<string, Transcript>, o: Options & { count?: number; /** Where to put pictures of the edit's own scenes. Without it, only footage is offered. */ dir?: string } = {}): Promise<Candidate[]> {
  const project = await getProject(projectId), spans = clipSpans(t), count = o.count ?? 9, total = spans.at(-1)!.end, find = o.faces ?? faceTrack, stop = o.signal ? { signal: o.signal } : {};
  type Shown = { media: Media; from: number; to: number; at: number; speed: number };
  const shown: Shown[] = spans.flatMap(({ clip, start }) => {
    const main = getMedia(project, clip.mediaId), second = clip.secondary?.mediaId ? getMedia(project, clip.secondary.mediaId) : undefined, length = clip.out - clip.in;
    return [{ media: main, from: clip.in, to: clip.out, at: start, speed: clip.speed }, ...(second && second.id !== main.id ? [{ media: second, from: clip.secondary?.in ?? clip.in, to: (clip.secondary?.in ?? clip.in) + length, at: start, speed: clip.speed }] : [])];
  });
  shown.push(...t.overlays.flatMap((x) => { const at = x.type === "media" ? resolveAnchor(t, x.at, transcripts) : undefined; return x.type === "media" && at !== undefined && at < total ? [{ media: getMedia(project, x.mediaId), from: x.in, to: x.in + x.duration, at, speed: 1 }] : []; }));
  const seen = shown.filter((s) => s.media.kind !== "audio");
  type Moment = Shown & { t: number; face?: FaceSample; rough: number };
  const moments: Moment[] = [], stills = new Set<string>();
  // Long edits are looked at in many places, with at most a few in each clip.
  const each = Math.max(1, Math.min(4, Math.ceil(count * 3 / Math.max(1, seen.length))));
  for (const s of seen) {
    if (s.media.kind === "image") { if (!stills.has(s.media.id)) { stills.add(s.media.id); moments.push({ ...s, t: 0, rough: 0.55 }); } continue; }
    const to = Math.min(s.to, s.media.duration - 0.1), length = to - s.from;
    if (length <= 0.2) continue;
    const people = !["gameplay", "screen"].includes(s.media.role), track: FaceTrack | undefined = people ? await find(projectId, s.media.id, { start: s.from, end: to, ...stop }).catch(() => { o.signal?.throwIfAborted(); return undefined; }) : undefined;
    const n = Math.max(1, Math.min(each, Math.floor(length / 1.2)));
    for (let i = 0; i < n; i++) {
      const a = s.from + (length * i) / n, b = s.from + (length * (i + 1)) / n, mid = (a + b) / 2;
      const faces = track?.samples.filter((f) => f.t >= a + 0.15 && f.t <= b - 0.15) ?? [], worth = (f: FaceSample) => f.score + Math.min(1, f.h / 0.35) * 1.2 - Math.abs(f.t - mid) / (b - a) * 0.3;
      const face = faces.sort((x, y) => worth(y) - worth(x))[0];
      moments.push({ ...s, to, t: face?.t ?? mid, ...(face && { face }), rough: (face ? worth(face) : 0.6) + (s.at < 5 ? 0.3 : 0) });
    }
  }
  moments.sort((a, b) => b.rough - a.rough);
  const main = moments[0]?.media.id ?? EDIT, pool = [...moments.filter((m) => m.media.id === main).slice(0, count * 2), ...moments.filter((m) => m.media.id !== main).slice(0, count)], found: (Candidate & { tiny: Buffer })[] = [];
  for (let i = 0; i < pool.length; i += 3) {
    o.signal?.throwIfAborted();
    found.push(...(await Promise.all(pool.slice(i, i + 3).map(async (m) => {
      const l = await look(m.media, squarePixels, m.t, m.from, m.to, m.face, o.signal).catch(() => { o.signal?.throwIfAborted(); return undefined; });
      if (!l) return [];
      const t = Math.round(l.t * 100) / 100, { face } = m;
      return [{ ref: `${m.media.id}@${t}`, mediaId: m.media.id, t, at: Math.max(0, m.at + (m.media.kind === "image" ? 0 : (t - m.from) / m.speed)), ...(face && { face: { x: face.x, y: face.y, w: face.w, h: face.h } }), score: m.rough + l.score, tiny: l.tiny }];
    }))).flat());
  }
  if (o.dir) {
    // A scene that is the picture has no footage behind it, so its moments are drawn. After its entrance, before its end.
    const scenes = t.overlays.flatMap((x) => { const at = x.type === "scene" && x.layer <= PICTURE_LAYER ? resolveAnchor(t, x.at, transcripts) : undefined, end = Math.min(total, (at ?? 0) + x.duration); return at === undefined || end - at < 0.4 ? [] : [{ at, length: end - at }]; });
    const places = moments.length ? Math.ceil(count / 2) : Math.ceil(count * 1.4), parts = [[0.6], [0.4, 0.8], [0.3, 0.6, 0.88]][Math.min(3, Math.max(1, Math.floor(places / Math.max(1, scenes.length)))) - 1]!;
    const all = scenes.flatMap((s) => parts.map((k) => s.at + s.length * k)), chosen = all.filter((_, i) => Math.floor(i * places / all.length) !== Math.floor((i - 1) * places / all.length));
    for (const [i, moment] of (all.length > places ? chosen : all).entries()) {
      o.signal?.throwIfAborted();
      const at = Math.round(moment * 100) / 100, picture = join(o.dir, `edit${i}.jpg`);
      const face = await editFrame(projectId, t, at, picture, { ...o, small: true });
      const l = await look(asPicture(picture, t), squarePixels, 0, 0, 0, undefined, o.signal);
      if (l) found.push({ ref: `${EDIT}@${at}`, mediaId: EDIT, t: at, at, ...(face && { face }), score: 0.6 + (face ? Math.min(1, face.h / 0.35) * 0.9 : 0) + (at < 5 ? 0.3 : 0) + l.score, tiny: l.tiny, picture });
    }
  }
  const picked: typeof found = [];
  const pick = (from: typeof found, n: number) => {
    while (n-- > 0 && from.length) {
      // What has been picked makes similar frames worth less, so a talking head does not fill the whole sheet.
      const value = (c: (typeof found)[number]) => c.score - picked.reduce((n, p) => n + Math.max(0, 1 - unlike(p.tiny, c.tiny) / 22) * 0.55 + (p.mediaId === c.mediaId && c.mediaId !== main ? 1 : 0), 0);
      const best = from.reduce((a, b) => (value(b) > value(a) ? b : a));
      picked.push(best); from.splice(from.indexOf(best), 1);
    }
  };
  // Other pictures of the edit, such as places and things, get up to a third of the sheet, at its end.
  const others = found.filter((c) => c.mediaId !== main), room = Math.min(others.length, Math.floor(count / 3));
  pick(found.filter((c) => c.mediaId === main), count - room);
  pick(others, count - picked.length);
  return picked.map(({ tiny: _, ...c }) => ({ ...c, score: Math.round(c.score * 100) / 100 }));
}

/** One source frame, upright, in square pixels and normal colours, at the size it was filmed. */
export async function sourceFrame(m: Media, t: number, out: string, signal?: AbortSignal) {
  if (m.kind === "audio") throw new Error(`"${m.id}" has no picture.`);
  for (const back of m.kind === "image" ? [0] : [0, 0.2, 1]) {
    await ffmpeg([...(m.kind === "image" ? [] : ["-ss", Math.max(0, t - back).toFixed(3)]), ...SAFE_INPUT, "-i", m.path, "-map", "0:V:0", "-frames:v", "1", "-update", "1", "-vf", `${squarePixels}${toSdr(m.hdr)}format=rgb24`, out], signal ? { signal } : {});
    if (await stat(out).then((s) => s.size > 0, () => false)) return;
  }
  throw new Error(`No picture at ${t}s of "${m.id}".`);
}

const FONT = "/System/Library/Fonts/Supplemental/Arial Bold.ttf";
/** Numbered pictures in one image, for choosing by eye. */
export async function contact(files: string[], labels: string[], out: string, tall: boolean, signal?: AbortSignal) {
  const columns = Math.min(files.length, tall ? 5 : files.length <= 4 ? 2 : 3), w = tall ? 300 : 520, h = tall ? 534 : 292, font = await stat(FONT).then(() => `fontfile='${FONT}':`, () => "");
  const tiles = files.map((_, i) => `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:-1:-1:color=0x202020,setsar=1,format=yuvj420p,drawtext=${font}text='${labels[i]!.replace(/[^\w .+@-]/g, "")}':fontsize=22:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=6:x=8:y=8[t${i}]`);
  const at = files.map((_, i) => `${(i % columns) * (w + 6)}_${Math.floor(i / columns) * (h + 6)}`).join("|");
  await ffmpeg([...files.flatMap((f) => [...SAFE_INPUT, "-i", f]), "-filter_complex", `${tiles.join(";")};${files.map((_, i) => `[t${i}]`).join("")}${files.length > 1 ? `xstack=inputs=${files.length}:layout=${at}:fill=0x606060` : "null"}[out]`, "-map", "[out]", "-frames:v", "1", "-update", "1", "-q:v", "3", out], signal ? { signal } : {});
}

const DIR = join(import.meta.dirname, "thumbnail");
async function thumbnailScene(): Promise<Scene> {
  const [info, page] = await Promise.all([readFile(join(DIR, "scene.json"), "utf8"), readFile(join(DIR, "index.html"))]);
  return { ...SceneInfo.parse(JSON.parse(info)), dir: DIR, hash: hashOf(info, page), usesFace: false };
}
/** "m1@12.5" or "m1" for a picture. */
export function readRef(ref: string): { mediaId: string; t: number } {
  const m = /^([a-zA-Z0-9][\w-]{0,63})(?:@(\d+(?:\.\d+)?)s?)?$/.exec(ref.trim());
  if (!m) throw new Error(`"${ref}" does not name a frame. Use a ref from the contact sheet, a media id and seconds, such as m1@12.5, or edit@12.5 for a moment of the edit.`);
  return { mediaId: m[1]!, t: Number(m[2] ?? 0) };
}

/** Refuses what cannot be drawn, before any work is done. */
export function checkThumbnail(f: ThumbnailForm, edit: Timeline, find: (id: string) => Media) {
  const words = f.text.trim().split(/\s+/).filter(Boolean), { mediaId, t } = readRef(f.frame), media = mediaId === EDIT ? asPicture("", edit) : find(mediaId), length = clipSpans(edit).at(-1)!.end;
  if (!words.length || f.text.length > 80 || words.length > 12) throw new Error("Thumbnail text must have 1 to 12 words. Two to five read best at the size of a stamp.");
  if (media.kind === "audio") throw new Error(`"${mediaId}" has no picture. For a moment of the edit itself, use edit@ and its second.`);
  if (mediaId === EDIT && t >= length) throw new Error(`The edit is only ${length.toFixed(1)}s long.`);
  if (media.kind === "video" && t > media.duration) throw new Error(`"${mediaId}" is only ${media.duration.toFixed(1)}s long.`);
  return { words, mediaId, at: t, media };
}

export type Made = { file: string; ref: string; design: string; width: number; height: number; bytes: number };
/** Draws each wanted thumbnail in the edit's own style. A form without a design gives one picture for every design. */
export async function thumbnails(projectId: string, t: Timeline, forms: ThumbnailForm[], dir: string, o: Options = {}): Promise<{ made: Made[]; warnings: string[] }> {
  const project = await getProject(projectId), [scene, style] = await Promise.all([thumbnailScene(), loadStyle(t.style)]), stop = o.signal ? { signal: o.signal } : {}, warnings: string[] = [];
  const tall = t.format.height > t.format.width, square = t.format.height === t.format.width;
  await mkdir(dir, { recursive: true });
  const jobs: { ref: string; design: string; name: string; size: [number, number]; request: Parameters<typeof captureAll>[0][number] }[] = [];
  for (const [i, f] of forms.entries()) {
    const { words, mediaId, at, media } = checkThumbnail(f, t, (id) => getMedia(project, id));
    if (words.length > 6) warnings.push(`"${f.text}" is long for a thumbnail. Two to five words stay readable on a phone.`);
    const own = mediaId === EDIT, picture = join(dir, `.frame${i}.${own ? "jpg" : "png"}`);
    const head = own ? await editFrame(projectId, t, at, picture, o) : void await sourceFrame(media, at, picture, o.signal);
    const src = await probeSource({ ...media, kind: "image", path: picture }, o.signal);
    const people = media.kind === "video" && !["gameplay", "screen"].includes(media.role), track = people ? await (o.faces ?? faceTrack)(projectId, mediaId, { start: Math.max(0, at - 1), end: Math.min(media.duration, at + 1), ...stop }).catch(() => { o.signal?.throwIfAborted(); return undefined; }) : undefined;
    const face = head ?? track?.samples.filter((s) => Math.abs(s.t - at) < 0.7).sort((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0];
    // Drawn as large as the footage really is, from full HD up to the 4K that YouTube asks for.
    const big = Math.min(src.width, src.height) >= 2000 && Math.max(src.width, src.height) >= 3800, k = big ? 2 : 1, size: [number, number] = square ? [1080 * k, 1080 * k] : tall ? [1080 * k, 1920 * k] : [1920 * k, 1080 * k];
    const format = sceneFormat({ width: size[0], height: size[1], fps: 30 });
    for (const design of f.design ? [f.design] : DESIGNS) {
      const props = resolveProps(scene, { image: `/media/frame`, size: [src.width, src.height], subject: face ? { x: face.x, y: face.y, w: face.w, h: face.h } : null, text: f.text, accent: f.accent ?? "", design });
      jobs.push({ ref: f.frame, design, size, name: `thumbnail-${i + 1}-${design}.jpg`, request: { scene, style, input: sceneInput(style, format, props, 1), images: { frame: picture }, imageKey: `${i} ${src.key}`, scale: 1, from: 0, to: 1 } });
    }
  }
  const cache = join(dir, ".drawing"), { captured } = await captureAll(jobs.map((j) => j.request), cache, stop), made: Made[] = [];
  for (const [i, j] of jobs.entries()) {
    const c = captured[i]!, shot = c.runs.find((r) => r.file)?.file, file = join(dir, j.name);
    if (!shot) throw new Error(`Thumbnail design "${j.design}" came out empty.`);
    let bytes = Infinity;
    for (const q of [2, 3, 4, 6, 9, 14]) {
      await ffmpeg(["-f", "lavfi", "-i", `color=black:s=${j.size.join("x")}:d=1`, "-i", join(c.dir, shot), "-filter_complex", `[0][1]overlay=${c.x}:${c.y}:format=gbrp,format=yuvj444p`, "-frames:v", "1", "-update", "1", "-q:v", String(q), file], stop);
      bytes = (await stat(file)).size;
      if (bytes <= MAX_BYTES) break;
    }
    made.push({ file, ref: j.ref, design: j.design, width: j.size[0], height: j.size[1], bytes });
  }
  return { made, warnings };
}
