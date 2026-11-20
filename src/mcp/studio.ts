/** Renders, and the review app that shows them. */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { getJob } from "../core/jobs.ts";
import type { Job, JobContext } from "../core/jobs.ts";
import { outputDir, versionName } from "../core/paths.ts";
import type { Timeline } from "../core/schema.ts";
import { getOutput, getProject, getTimeline, updateProject } from "../core/store.ts";
import { credits } from "../media/credits.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { shareRender, sharedRender } from "../studio/renders.ts";
import type { RenderTarget } from "../studio/renders.ts";
import type { RenderRequest, Studio } from "../studio/server.ts";
import { ensureStudio } from "../studio/service.ts";
import { renderFile } from "../studio/view.ts";
import { heavy, start, text } from "./work.ts";
import { material, oneLine, sec } from "./text.ts";

/** A link, or nothing: a problem with Studio must not spoil the edit itself. */
export const studioLink = (target: Parameters<Studio["link"]>[0]) => ensureStudio().then((s) => `Studio: ${s.link(target)}`, (e: Error) => `Studio could not start: ${e.message}`);

const running = new Map<string, string>();
/** The final render of a version, if it has one. */
export async function finalRender({ projectId, outputId, version }: RenderTarget): Promise<string | undefined> {
  const v = getOutput(await getProject(projectId), outputId).versions.find((x) => x.n === version);
  // project.json may come from someone else: what it names must be a video inside the project.
  return v?.render?.quality === "final" ? (await renderFile(projectId, outputId, v))?.path : undefined;
}
/** Renders inside a job and notes the result in the project. Each quality has its own file, so a draft cannot overwrite a final render whatever the order of jobs, here or in another process. */
export async function renderVersion({ projectId, outputId, version }: RenderTarget, timeline: Timeline, quality: "draft" | "final", c: JobContext) {
  const name = `${versionName(version)}${quality === "draft" ? "-draft" : ""}.mp4`, dir = outputDir(projectId, outputId), file = join(dir, name);
  const { renderTimeline } = await import("../render/index.ts");
  const r = await renderTimeline(projectId, timeline, file, { quality, ...c });
  await updateProject(projectId, (p) => { getOutput(p, outputId).versions.find((x) => x.n === version)!.render = { file: name, quality }; });
  if (quality === "final") await rm(join(dir, `${versionName(version)}-draft.mp4`), { force: true });
  return { file, duration: r.duration, warnings: r.warnings };
}
export async function startRender({ projectId, outputId, version, quality }: RenderRequest): Promise<Job> {
  const output = getOutput(await getProject(projectId), outputId), v = output.versions.find((x) => x.n === version);
  if (!v) throw new Error(`Output "${outputId}" has no version ${version}. Latest: ${output.versions.at(-1)?.n}.`);
  const done = quality === "draft" && await finalRender({ projectId, outputId, version });
  if (done) throw new Error(`Version ${version} already has a final render: ${done}. Render it as final again if the library changed.`);
  const target = { projectId, outputId, version }, key = (q: string) => `${projectId}/${outputId}/${version}/${q}`;
  for (const q of quality === "draft" ? ["final", "draft"] : ["final"]) { const id = running.get(key(q)), before = id && getJob(id); if (before && (before.status === "queued" || before.status === "running")) return before; }
  const other = await sharedRender(target);
  if (other && other.status !== "failed" && other.pid !== process.pid && (other.quality === "final" || quality === "draft")) return follow(target, other.quality);
  const timeline = await getTimeline(projectId, outputId, version);
  const job = heavy("render", `Render of ${outputId} v${version} (${quality})`, async (c) => {
    const final = quality === "draft" && await finalRender(target);
    if (final) return text(`Version ${version} got a final render while this draft was waiting, so no draft was made: ${final}`, await studioLink({ projectId, outputId, version }));
    const r = await renderVersion(target, timeline, quality, c);
    const credit = await credits(projectId, timeline).catch(() => undefined);
    return text(`Rendered ${outputId} v${version} (${quality}, ${sec(r.duration)}s): ${r.file}`, r.warnings.length > 0 && `Warnings:\n${material("render", r.warnings.slice(0, 20).map((w) => `- ${oneLine(w, 300)}`))}`,
      credit?.text && "This edit uses media that needs credit. read_edit has the text.", await studioLink({ projectId, outputId, version }),
      quality === "draft" ? "Give the user the Studio link: they can mark changes there. When they are happy, call render with publish: {} to get everything for posting." : "Give the user the file path. render with publish: {} adds subtitles, thumbnails and a description.");
  });
  running.set(key(quality), job.id);
  shareRender(target, quality, job);
  return job;
}
/** Waits for a render that another process is doing, such as one the user started in Studio, instead of doing it twice. */
const follow = (target: RenderTarget, quality: "draft" | "final") => start("render", `Render of ${target.outputId} v${target.version} (${quality})`, async (c) => {
  for (let s; (s = await sharedRender(target)); await sleep(700, undefined, { signal: c.signal })) {
    if (s.status === "failed") throw new Error(s.error ?? "it stopped without a reason");
    c.report(s.progress, s.stage || "In another Cutroom process");
  }
  const { projectId, outputId, version } = target, v = getOutput(await getProject(projectId), outputId).versions.find((x) => x.n === version), file = v?.render?.quality === quality ? await renderFile(projectId, outputId, v) : undefined;
  if (!file) throw new Error("the process that was rendering it ended. Call render again.");
  return text(`Rendered ${outputId} v${version} (${quality}): ${file.path}`, await studioLink(target));
});
