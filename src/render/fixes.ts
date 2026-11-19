import { join, resolve } from "node:path";
import { getAnalysis } from "../analyze/index.ts";
import { assetsDir, renderCacheDir } from "../core/paths.ts";
import type { Clip, Media, Project, Repair } from "../core/schema.ts";
import type { Span } from "../core/time.ts";
import { cutoutPeople, gradeFile, isNeutral, judgeCutout, screenFilter, steadyPicture, steadyReady } from "../repair/index.ts";
import type { Cutout, Steady } from "../repair/index.ts";
import type { Source } from "./probe.ts";

/** What is done to one picture before it is framed. */
export type Fix = {
  /** Read instead of the source, over the stretch the clip uses. */
  picture?: Source;
  /** Name of a colour table in tablesDir. */
  table?: string;
  /** Finds the subject: a mask, or a filter for a plain screen. `cut`: only the subject is shown. Without it, the subject is known so that something can go behind. */
  subject?: { mask: Source } | { screen: string };
  cut?: NonNullable<Repair["cut"]>;
};
export const tablesDir = (projectId: string) => join(resolve(renderCacheDir(projectId)), "tables");
/** Which repair belongs to a clip's own picture and to its second one. A second picture from the same file shares the first. */
export const repairOf = (c: Clip, second: boolean) => second && c.secondary?.mediaId ? c.secondary.repair : c.repair;
export const fixKey = (c: Clip, second: boolean) => second && c.secondary?.mediaId ? `${c.id}:2` : c.id;

const made = (x: Steady | Cutout, id: string, width: number, height: number): Source => ({
  id, path: x.file, soundPath: x.file, kind: "video", width, height, duration: x.to - x.from, starts: x.from, video: true, audio: false, tracks: { count: 0, usable: [] }, loops: false, key: x.file,
});

type Need = { clip: Clip; second: boolean; media: Media; start: number; end: number; /** Stretch in which something lies behind the person. */ behind?: { start: number; end: number } };
/**
 * Prepares what the clips ask for. Steadying and cutting out are heavy the first time and kept. `at`: only this output time is needed, so
 * a cutout is made for that moment alone and a picture that was never steadied is shown as it is.
 */
export async function prepareFixes(project: Project, spans: Span[], sources: Map<string, Source>, o: {
  behind: { start: number; end: number }[]; fine: boolean; at?: number | undefined; signal?: AbortSignal | undefined; report?: ((f: number, stage: string) => void) | undefined; warnings: string[];
}): Promise<Map<string, Fix>> {
  const out = new Map<string, Fix>(), todo: Need[] = [];
  for (const [i, s] of spans.entries()) {
    // A transition shows this clip a little past its end, and needs all of its own length to draw any of its frames.
    const next = spans[i + 1], tail = next?.clip.transitionIn?.duration ?? 0, head = s.clip.transitionIn?.duration ?? 0, leaving = o.at !== undefined && o.at >= s.end;
    if (o.at !== undefined && (o.at < s.start || leaving && o.at >= s.end + tail)) continue;
    const { clip } = s, seen = !sources.get(clip.mediaId)?.video, second = clip.secondary?.mediaId, over = o.behind.filter((b) => b.start < s.end && b.end > s.start);
    for (const two of second ? [false, true] : [false]) {
      const id = two ? second! : clip.mediaId;
      if (!sources.get(id)?.video) continue;
      const from = two ? clip.secondary!.in ?? clip.in : clip.in, time = (t: number) => clip.freeze ? from : from + (Math.min(s.end, Math.max(s.start, t)) - s.start) * clip.speed;
      const last = clip.freeze ? from + 0.1 : from + clip.out - clip.in + tail * clip.speed, moving = o.at !== undefined && !clip.freeze && (leaving || o.at < s.start + head);
      const start = o.at === undefined ? from : moving ? leaving ? last - tail * clip.speed : from : time(o.at), end = o.at === undefined ? last : moving ? leaving ? last : from + head * clip.speed : start + 0.05;
      const main = two === seen, behind = main && over.length && (o.at === undefined || over.some((b) => b.start <= o.at! && b.end > o.at!)) ? o.at === undefined ? { start: time(Math.min(...over.map((b) => b.start))), end: Math.max(time(Math.max(...over.map((b) => b.end))), time(Math.min(...over.map((b) => b.start))) + 0.05) } : { start, end } : undefined;
      if (repairOf(clip, two) || behind) todo.push({ clip, second: two, media: project.media.find((m) => m.id === id)!, start, end, ...(behind && { behind }) });
    }
  }
  const { signal } = o, heavy = todo.filter((n) => { const r = repairOf(n.clip, n.second); return r?.steady || r?.cut?.what === "person" || n.behind; });
  for (const n of todo) {
    const r = repairOf(n.clip, n.second) ?? {}, fix: Fix = {}, own = sources.get(n.media.id)!, place = heavy.indexOf(n), still = n.media.kind === "image";
    const report = (f: number, stage?: string) => o.report?.((place + f) / Math.max(1, heavy.length), stage ?? "Repairing the picture");
    const inside = (x: { start: number; end: number }) => ({ start: Math.min(x.start, Math.max(0, n.media.duration - 0.1)), end: Math.min(x.end, n.media.duration) });
    if (r.grade) {
      const { look, ...knobs } = r.grade, grade = { ...knobs, ...(look && { lut: { file: join(assetsDir(project.id), look.file), strength: look.strength } }) };
      if (!isNeutral(grade)) fix.table = await gradeFile(tablesDir(project.id), grade);
    }
    let steady: Steady | undefined;
    if (r.steady && !still) {
      if (o.at !== undefined) {
        steady = await steadyReady(project.id, n.media, inside(n), r.steady);
        if (!steady) o.warnings.push(`Clip "${n.clip.id}" is shown as filmed: it is steadied when the video is rendered.`);
      } else steady = await steadyPicture(project.id, n.media, inside(n), { strength: r.steady, shots: (await getAnalysis(project.id, n.media.id).catch(() => undefined))?.shots ?? [], signal, report });
      if (steady) { const k = Math.min(1, 1920 / Math.max(n.media.width!, n.media.height!)); fix.picture = made(steady, own.id, Math.round(n.media.width! * k / 2) * 2, Math.round(n.media.height! * k / 2) * 2); }
    }
    if (r.cut) fix.cut = r.cut;
    if (r.cut?.what === "screen" && r.cut.screen) fix.subject = { screen: screenFilter(r.cut.screen) };
    else if (r.cut?.what === "person" || n.behind) {
      if (still) o.warnings.push(`"${n.media.id}" is a still image, and people are only cut out of video. It is shown whole.`);
      else {
        // A new background shows every edge; text behind someone does not.
        const c = await cutoutPeople(project.id, n.media, inside(r.cut ? n : n.behind!), { quality: r.cut && o.fine ? "fine" : "quick", steady, signal, report, ...(o.at !== undefined && { handle: 0.2 }) });
        const v = judgeCutout(c, { start: Math.max(c.from, n.start), end: Math.min(c.to, n.end) }, r.cut ? "background" : "behind");
        // One frame is too little to judge by.
        if (o.at === undefined && v.sure === "low") o.warnings.push(`The person in clip "${n.clip.id}" is not cut out well. ${v.why.join(" ")}`);
        fix.subject = { mask: made(c, `${own.id}~`, 0, 0) };
      }
      if (!fix.subject) delete fix.cut;
    }
    out.set(fixKey(n.clip, n.second), fix);
  }
  return out;
}
