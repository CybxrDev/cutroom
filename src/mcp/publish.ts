/** Everything for posting one version, or for going on in another editor, made in one job. */
import { rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import type { Job } from "../core/jobs.ts";
import { outputDir, versionName } from "../core/paths.ts";
import type { Project, Timeline } from "../core/schema.ts";
import { getMedia, getNotes, getTimeline, readJson, writeJson } from "../core/store.ts";
import { checkThumbnail, DESIGNS, publish } from "../publish/index.ts";
import { shareRender } from "../studio/renders.ts";
import type { RenderTarget } from "../studio/renders.ts";
import { picture } from "./images.ts";
import { finalRender, renderVersion, studioLink } from "./studio.ts";
import { cut, material, oneLine, plural, sec } from "./text.ts";
import { heavy } from "./work.ts";

const Chapters = z.array(z.strictObject({ at: z.number().min(0), title: z.string() }));
export const PublishForm = z.strictObject({
  title: z.string().optional(), description: z.string().optional().describe("Yours, in the user's voice. Chapters and credits are added"),
  chapters: Chapters.optional().describe("Default: the edit's chapter cards"),
  thumbnails: z.array(z.strictObject({ frame: z.string().describe("Ref such as m1@12.5"), text: z.string().describe("2 to 5 words"), accent: z.string().optional().describe("Word to stress"), design: z.enum(DESIGNS).optional().describe("Default: one of each") })).max(6).optional().describe("Without: shows frames to choose from"),
  editor: z.boolean().optional().describe("Also an FCPXML project for DaVinci Resolve or Final Cut"),
});
export type PublishForm = z.infer<typeof PublishForm>;

/** What was said in earlier calls for this version, so that a later one only has to give what is new. */
const Said = z.object({ title: z.string().optional(), description: z.string().optional(), chapters: Chapters.optional(), chosen: z.boolean().optional() });

export async function startPublish(project: Project, target: RenderTarget, form: PublishForm): Promise<Job> {
  const { projectId, outputId, version } = target, timeline = await getTimeline(projectId, outputId, version);
  // A mistake here should not cost the caller a render first.
  for (const f of form.thumbnails ?? []) checkThumbnail(f, timeline, (id) => getMedia(project, id));
  return heavy("publish", `Publish folder of ${outputId} v${version}`, async (c) => {
    const memory = join(outputDir(projectId, outputId), `${versionName(version)}.publish.json`), before = await readJson(memory, Said).catch(() => undefined) ?? {}, { thumbnails, editor, ...words } = form;
    const said = { ...before, ...Object.fromEntries(Object.entries(words).filter(([, v]) => v !== undefined)) } as z.infer<typeof Said>, notes: string[] = [];
    const ready = await finalRender(target), video = ready ?? await renderFinal(target, timeline, { signal: c.signal, report: (p, stage) => c.report(p * 0.6, stage) }, notes), from = ready ? 0 : 0.6;
    const { chosen, ...given } = said, r = await publish(projectId, outputId, version, { ...given, video, signal: c.signal, report: (p, stage) => c.report(from + p * (1 - from), stage), ...(thumbnails?.length && { thumbnails }), ...(editor && { editor }), ...(chosen && !thumbnails && { candidates: false }) });
    const look = r.look.thumbnails ?? r.look.candidates;
    try {
      await writeJson(memory, { ...said, chosen: !!chosen || r.made.length > 0 });
      const open = (await getNotes(projectId, outputId, version)).filter((n) => n.status === "open").length, latest = project.outputs.find((o) => o.id === outputId)!.versions.at(-1)!.n;
      if (open) notes.push(`${plural(open, "review note")} on this version ${open === 1 ? "is" : "are"} still open.`);
      if (latest !== version) notes.push(`This is v${version}. The latest version is v${latest}.`);
      notes.push(...r.warnings);
      const f = r.facts, sizes = await Promise.all(r.files.map(async (x) => (await stat(x.file)).size));
      const answer = [
        `Folder of ${outputId} v${version}: ${r.dir}`,
        material("publish folder", r.files.map((x, i) => `- ${relative(r.dir, x.file)} (${sizes[i]! >= 1e6 ? `${(sizes[i]! / 1e6).toFixed(1)} MB` : `${Math.ceil(sizes[i]! / 1000)} KB`}): ${x.what}`)),
        `Facts for the title and description:\n${material("finished video", [`Title now: "${oneLine(f.title, 200)}"`, `${sec(f.seconds)}s, ${f.width}x${f.height}${f.format ? `, ${f.format}` : ""}${f.language ? `, language ${oneLine(f.language, 12)}` : ""}`, ...(f.chapters.length ? [`Chapters: ${f.chapters.map((x) => `${x.at}s ${oneLine(x.title, 80)}`).join("; ")}`] : []), ...(f.credits.text ? [`Credits, already in the description:\n${cut(f.credits.text, 2000)}`] : []), ...(f.spoken ? [`Spoken: ${cut(oneLine(f.spoken, 1e6), 6000)}`] : ["Nothing is said in it."])])}`,
        notes.length > 0 && `Check these:\n${material("publish", [...new Set(notes)].slice(0, 20).map((w) => `- ${oneLine(w, 400)}`))}`,
        r.lost.length > 0 && `The editor project differs from the rendered video. Tell the user:\n${material("editor project", r.lost.map((l) => `- ${oneLine(l, 300)}`))}`,
        r.look.candidates && `The picture shows frames for a thumbnail, best first: ${r.candidates.map((x, i) => `${i + 1}. ${x.ref}${x.face ? " (face)" : ""}`).join(", ")}.\nNext: call render again with publish: a title, a description, and thumbnails with one or two of these frames and a few words that add to the title.`,
        r.look.thumbnails && `The picture shows the thumbnails: ${r.made.map((m, i) => `${i + 1}. ${m.design} from ${m.ref}`).join(", ")}. Look whether the words can be read small and no face is covered. Show the user the best, or call again with other words or frames.`,
        !said.description && !r.look.candidates && "There is no description text yet. Pass one in publish.",
        "Later calls keep the title, description and chapters given before, so pass only what changes.",
        await studioLink(target),
      ].filter(Boolean).join("\n\n");
      return { content: [{ type: "text", text: answer }, ...(look ? [await picture(look)] : [])] };
    } finally { if (look) await rm(dirname(look), { recursive: true, force: true }); }
  });
}
/** The final render, shown in Studio like any other while it runs. */
async function renderFinal(target: RenderTarget, timeline: Timeline, c: { signal: AbortSignal; report: (p: number, stage?: string) => void }, notes: string[]): Promise<string> {
  const shown: Job = { id: `publish-${process.pid}-${Date.now()}`, kind: "render", label: "", status: "running", progress: 0, stage: "", createdAt: Date.now() };
  shareRender(target, "final", shown);
  try {
    const r = await renderVersion(target, timeline, "final", { signal: c.signal, report: (p, stage) => { shown.progress = p; if (stage) shown.stage = stage; c.report(p, stage); } });
    shown.status = "done"; notes.push(...r.warnings);
    return r.file;
  } catch (e) { shown.status = c.signal.aborted ? "cancelled" : "failed"; shown.error = e instanceof Error ? e.message : String(e); throw e; }
}
