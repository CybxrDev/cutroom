/** Renders, and the review app that shows them. */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { getJob } from "../core/jobs.ts";
import type { Job } from "../core/jobs.ts";
import { outputDir, versionName } from "../core/paths.ts";
import { getOutput, getProject, getTimeline, updateProject } from "../core/store.ts";
import { credits } from "../media/credits.ts";
import type { RenderRequest, Studio } from "../studio/server.ts";
import { heavy, text } from "./work.ts";
import { sec } from "./text.ts";

let current: Promise<Studio> | undefined;
/** The running Studio, started when needed. One found in another process is looked up again each time, because that process may have ended. */
export async function studio(port?: number): Promise<Studio> {
  const had = await current?.catch(() => undefined);
  if (had && !had.reused) return had;
  const { startStudio } = await import("../studio/server.ts");
  current = startStudio({ onRender: startRender, ...(port !== undefined && { port }) });
  return current;
}
export const closeStudio = async () => { await (await current?.catch(() => undefined))?.close(); };
/** A link, or nothing: a problem with Studio must not spoil the edit itself. */
export const studioLink = (target: Parameters<Studio["link"]>[0]) => studio().then((s) => `Studio: ${s.link(target)}`, (e: Error) => `Studio could not start: ${e.message}`);

const running = new Map<string, string>();
export async function startRender({ projectId, outputId, version, quality }: RenderRequest): Promise<Job> {
  const output = getOutput(await getProject(projectId), outputId), v = output.versions.find((x) => x.n === version);
  if (!v) throw new Error(`Output "${outputId}" has no version ${version}. Latest: ${output.versions.at(-1)?.n}.`);
  const file = join(outputDir(projectId, outputId), `${versionName(version)}.mp4`);
  if (quality === "draft" && v.render?.quality === "final" && await stat(file).catch(() => undefined)) throw new Error(`Version ${version} already has a final render: ${file}. Render it as final again if the library changed.`);
  const key = `${projectId}/${outputId}/${version}/${quality}`, id = running.get(key), before = id && getJob(id);
  if (before && (before.status === "queued" || before.status === "running")) return before;
  const timeline = await getTimeline(projectId, outputId, version);
  const job = heavy("render", `Render of ${outputId} v${version} (${quality})`, async (c) => {
    const { renderTimeline } = await import("../render/index.ts");
    const r = await renderTimeline(projectId, timeline, file, { quality, ...c });
    await updateProject(projectId, (p) => { getOutput(p, outputId).versions.find((x) => x.n === version)!.render = { file: `${versionName(version)}.mp4`, quality }; });
    const credit = await credits(projectId, timeline).catch(() => undefined);
    return text(`Rendered ${outputId} v${version} (${quality}, ${sec(r.duration)}s): ${file}`, r.warnings.length > 0 && `Warnings:\n${r.warnings.map((w) => `- ${w}`).join("\n")}`,
      credit?.text && "This edit uses media that needs credit. read_edit has the text.", await studioLink({ projectId, outputId, version }),
      quality === "draft" ? "Give the user the Studio link: they can mark changes there. When they are happy, render quality final." : "Give the user the file path.");
  });
  running.set(key, job.id);
  const s = await current?.catch(() => undefined);
  s?.trackRender({ projectId, outputId, version }, job);
  return job;
}
