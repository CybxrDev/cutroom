/** Light, steadiness and cut-out people: the caller's words for them, and a way to see them before using them. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { getAnalysis } from "../analyze/index.ts";
import type { JobContext } from "../core/jobs.ts";
import { assetsDir, renderCacheDir } from "../core/paths.ts";
import type { Clip, Media, Project, Repair } from "../core/schema.ts";
import { LookFile, Timeline } from "../core/schema.ts";
import { getMedia } from "../core/store.ts";
import { tablesDir } from "../render/fixes.ts";
import { checkGrade, cutoutPeople, findScreen, gradeFile, gradeFilter, isNeutral, judgeCutout, judgeSteady, measureColour, pictureFilter, saveLook, steadyPicture, suggestFix, suggestMatch, tileSheet } from "../repair/index.ts";
import type { Grade } from "../repair/index.ts";
import { picture } from "./images.ts";
import type { ClipForm, ColorForm } from "./forms.ts";
import { sec } from "./text.ts";
import type { Result } from "./work.ts";

const fail = (message: string): never => { throw new Error(message); };
/** Whether the picture that the caller means by "this clip" is the timeline's second one: an inset that speaks, or footage over a narration. */
const onSecond = (c: Clip, sound: boolean) => !!c.secondary?.mediaId && c.secondary.mediaId !== c.mediaId && (c.layout.type === "pip" || sound);
export const repairOn = (c: Clip, sound: boolean) => onSecond(c, sound) ? c.secondary!.repair : c.repair;
export function setRepair(c: Clip, sound: boolean, r: Repair | undefined) {
  const holder: { repair?: Repair | undefined } = onSecond(c, sound) ? c.secondary! : c;
  if (r) holder.repair = r; else delete holder.repair;
}
/** The picture a repair on this clip works on. */
export const repaired = (c: Clip, sound: boolean) => onSecond(c, sound) ? { mediaId: c.secondary!.mediaId!, in: c.secondary!.in ?? c.in, out: (c.secondary!.in ?? c.in) + c.out - c.in } : { mediaId: c.mediaId, in: c.in, out: c.out };

export type RepairForm = Pick<ClipForm, "color" | "steady" | "cutout" | "backdrop">;
export const REPAIRS = ["color", "steady", "cutout", "backdrop"] as const;
/** What a clip form asks for. A look must have been taken in already by `keepLook`. */
export function toRepair(f: RepairForm, project: Project): Repair | undefined {
  const r: Repair = {};
  if (f.color) {
    const { look, look_strength, ...knobs } = f.color, g = checkGrade(knobs);
    if (look_strength !== undefined && !look) fail("color.look_strength needs color.look.");
    if (look || !isNeutral(g)) r.grade = { ...g, ...(look && { look: { file: look, strength: look_strength ?? 1 } }) };
  }
  if (f.steady && f.steady !== "none") r.steady = f.steady;
  const cut = f.cutout && f.cutout !== "none" ? f.cutout : undefined;
  if (f.backdrop !== undefined && !cut) fail('backdrop needs cutout: "person", or "screen" for a green or blue screen.');
  if (cut) {
    const b = f.backdrop ?? "style", m = /^([\w-]+?)(?:@(\d+(?:\.\d+)?))?$/.exec(b);
    r.cut = { what: cut, in: 0 };
    if (/^#[0-9a-f]{6}$/i.test(b)) r.cut.color = b.toLowerCase();
    else if (b !== "style") {
      const media = getMedia(project, m?.[1] ?? fail(`backdrop "${b}" is not known. Give a media id ("m3", or "m3@12" to start it at 12s), a colour like "#20242c", or "style".`));
      if (media.kind === "audio") fail(`backdrop "${media.id}" has no picture.`);
      r.cut.mediaId = media.id; r.cut.in = Number(m![2] ?? 0);
      if (media.kind === "video" && r.cut.in >= media.duration) fail(`backdrop "${media.id}" is ${sec(media.duration)}s long, so it cannot start at ${r.cut.in}s.`);
    }
  }
  return Object.keys(r).length ? r : undefined;
}
/** The form that would give this repair, so that a change can alter one part and keep the rest. */
export function fromRepair(r: Repair | undefined): RepairForm {
  if (!r) return {};
  const { look, ...knobs } = r.grade ?? {} as NonNullable<Repair["grade"]>;
  return {
    ...(r.grade && { color: { ...Object.fromEntries(Object.entries(knobs).filter(([, v]) => v)), ...(look && { look: look.file, ...(look.strength !== 1 && { look_strength: look.strength }) }) } }),
    ...(r.steady && { steady: r.steady }),
    ...(r.cut && { cutout: r.cut.what, ...((r.cut.color || r.cut.mediaId) && { backdrop: r.cut.color ?? (r.cut.mediaId ? `${r.cut.mediaId}${r.cut.in ? `@${r.cut.in}` : ""}` : undefined) }) }),
  };
}
/** Copies the user's .cube file into the project, checked and rewritten. Afterwards the form names the copy. */
export async function keepLook(projectId: string, color: ColorForm | undefined): Promise<string[]> {
  if (!color?.look) return [];
  if (LookFile.safeParse(color.look).success) { if (!existsSync(join(assetsDir(projectId), color.look))) fail(`This project has no look "${color.look}". Give the path of a .cube file.`); return []; }
  const { name, warnings } = await saveLook(assetsDir(projectId), color.look);
  color.look = name;
  return warnings;
}
export const showRepair = (c: Clip, sound: boolean): string[] => {
  const r = repairOn(c, sound);
  if (!r) return [];
  const f = fromRepair(r);
  return [...(f.color ? [`color ${JSON.stringify(f.color)}`] : []), ...(r.steady ? [`steadied ${r.steady}`] : []), ...(r.cut ? [`${r.cut.what === "screen" ? "screen keyed out" : "person cut out"}${c.layout.type === "pip" ? "" : `, over ${!f.backdrop ? "the style's backdrop" : f.backdrop}`}`] : [])];
};

const spread = (a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => a + (b - a) * (i + 0.5) / n);
type Ask = { kind: "color" | "steady" | "cutout" | "screen"; media: Media; start: number; end: number; like?: { media: Media; start: number; end: number } | undefined; color?: ColorForm | undefined; steady?: "gentle" | "normal" | "strong" | undefined; backdrop?: string | undefined };
/** Before above, after below, with how sure it is and what to write in the edit. */
export async function tryRepair(project: Project, a: Ask, c: JobContext): Promise<Result> {
  const { media: m, start, end } = a, { signal } = c, file = join(renderCacheDir(project.id), "stills", `try-${randomUUID()}.jpg`), range = { start, end }, tall = m.height! > m.width!;
  const times = m.kind === "image" ? [0] : spread(start, end, tall ? 5 : 4), height = tall ? 420 : 230, w = Math.round(720 * m.width! / m.height! / 2) * 2, plain = (x: Media) => pictureFilter(x, x.path, Math.round(720 * x.width! / x.height! / 2) * 2, 720);
  const answer = async (lines: (string | undefined)[], shown = true): Promise<Result> => {
    try { return { content: [{ type: "text", text: lines.filter(Boolean).join("\n") }, ...(shown ? [await picture(file)] : [])] }; } finally { await rm(file, { force: true }); }
  };
  const before = times.map((t) => ({ file: m.path, t, label: `before ${sec(t)}s`, filter: plain(m) }));
  if (a.kind === "color") {
    const notes = await keepLook(project.id, a.color), given = a.color && Object.keys(a.color).some((k) => !k.startsWith("look"));
    let grade: Grade = checkGrade({}), verdict: string[] = [];
    if (given || a.color?.look && !a.like) { const { look: _, look_strength: __, ...knobs } = a.color!; grade = checkGrade(knobs); }
    else {
      const own = await measureColour(m, m.path, range, { signal }), s = a.like ? suggestMatch(own, await measureColour(a.like.media, a.like.media.path, a.like, { signal })) : suggestFix(own);
      if (!s.worthIt && !a.color?.look) return answer([...s.why, "Nothing to change."], false);
      grade = s.grade; verdict = [`How sure: ${s.sure}.`, ...s.why];
    }
    const { lut: _, ...knobs } = grade, form: ColorForm = { ...Object.fromEntries(Object.entries(knobs).filter(([, v]) => v)), ...(a.color?.look && { look: a.color.look, ...(a.color.look_strength !== undefined && { look_strength: a.color.look_strength }) }) };
    const cwd = tablesDir(project.id), full = { ...grade, ...(form.look && { lut: { file: join(assetsDir(project.id), form.look), strength: form.look_strength ?? 1 } }) }, table = await gradeFile(cwd, full);
    await tileSheet(file, [before, times.map((t) => ({ file: m.path, t, label: `after ${sec(t)}s`, filter: `${plain(m)},${gradeFilter(table)}`, cwd })), ...(a.like ? [spread(a.like.start, a.like.end, 3).map((t) => ({ file: a.like!.media.path, t, label: `${a.like!.media.id} ${sec(t)}s`, filter: plain(a.like!.media) }))] : [])], { height, signal });
    return answer([`Before above, after below${a.like ? `, ${a.like.media.id} to compare at the bottom` : ""}.`, ...verdict, ...notes, `If the skin looks natural and the user wants it, set on the clips: {"color": ${JSON.stringify(form)}}`]);
  }
  if (a.kind === "steady") {
    if (m.kind !== "video") fail(`"${m.id}" is not a video.`);
    const s = await steadyPicture(project.id, m, range, { strength: a.steady ?? "normal", shots: (await getAnalysis(project.id, m.id).catch(() => undefined))?.shots ?? [], signal, report: c.report }), v = judgeSteady(m, s);
    const over = Math.min(20, Math.max(4, Math.floor((end - start) * s.fps / 2))), at = spread(start, end - over / s.fps, tall ? 4 : 3), blend = `tmix=frames=${over},select='gte(n,${over - 1})'`;
    await tileSheet(file, [at.map((t) => ({ file: m.path, t, label: `before ${sec(t)}s`, filter: `${plain(m)},${blend}` })), at.map((t) => ({ file: s.file, t: t - s.from, label: `after ${sec(t)}s`, filter: `scale=${w}:720,${blend}` }))], { height: tall ? 420 : 300, signal });
    return answer([`${over} frames in a row laid over each other, before above and after below: where the background is sharp, the picture holds still.`, `How sure: ${v.sure}.`, ...v.why, v.worthIt ? `If the user wants it, set on the clips: {"steady": "${a.steady ?? "normal"}"}. Rendering steadies the parts used once, at about 1.5 times their length, then keeps them.` : "Not worth using here."]);
  }
  // Cut out: drawn by the renderer itself, so this is what the edit will show.
  const { renderStill } = await import("../render/index.ts"), lines: string[] = [], back = a.backdrop ?? "#3a6ea5", cut = toRepair({ cutout: a.kind === "screen" ? "screen" : "person", backdrop: back }, project)!;
  if (a.kind === "screen") {
    const s = await findScreen(m, m.path, m.kind === "image" ? { start: 0, end: 0.1 } : range, { signal });
    if (!s.screen) return answer([...s.why], false);
    cut.cut!.screen = s.screen;
    lines.push(`Screen ${s.screen.colour}. How sure: ${s.sure}.`, ...s.why);
  } else {
    if (m.kind !== "video") fail("People are only cut out of video.");
    const made = await cutoutPeople(project.id, m, range, { quality: "quick", signal, report: (p, stage) => c.report(p * 0.8, stage) }), on = judgeCutout(made, range, "background"), behind = judgeCutout(made, range, "behind");
    lines.push(`On a new background, how sure: ${on.sure}. ${on.why.join(" ")}`, `Text or pictures behind the person, how sure: ${behind.sure}. ${behind.why.join(" ")}`);
  }
  const h = Math.min(720, m.height!), t = Timeline.parse({ schema: 1, format: { width: Math.round(h * m.width! / m.height! / 4) * 4, height: Math.round(h / 4) * 4, fps: 30 }, main: [{ id: "c1", mediaId: m.id, in: start, out: m.kind === "image" ? 1 : end, repair: cut }], captions: { enabled: false } }), stills: string[] = [], warnings: string[] = [];
  try {
    for (const x of times) { const s = await renderStill(project.id, t, Math.max(0, x - start), { signal, quality: "draft", outFile: `${file}.${stills.length}.jpg` }); stills.push(s.file); warnings.push(...s.warnings); }
    await tileSheet(file, [before, stills.map((f, i) => ({ file: f, t: 0, label: `after ${sec(times[i]!)}s` }))], { height, signal });
  } finally { await Promise.all(stills.map((f) => rm(f, { force: true }))); }
  const name = a.kind === "screen" ? "screen" : "person";
  return answer(["Before above, after below. Look at hair, hands and the outline.", ...lines, ...new Set(warnings), `To use it, set on the clips: {"cutout": "${name}", "backdrop": "${a.backdrop ?? "m3, #20242c or style"}"}.${name === "person" ? ' For something behind the person, give the overlay "behind": true and no cutout. Rendering prepares it once, at up to 2.5 times the length used.' : ""}`]);
}
