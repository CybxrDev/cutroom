import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isOutdated } from "../analyze/index.ts";
import type { faceTrack } from "../analyze/index.ts";
import { hideIn } from "../core/masks.ts";
import { renderCacheDir } from "../core/paths.ts";
import type { Transcript } from "../core/schema.ts";
import { getMedia, getNotes, getOutput, getProject, getTimeline, getTranscript } from "../core/store.ts";
import { outputDuration, spokenMedia } from "../core/time.ts";
import { credits } from "../media/index.ts";
import type { Credits } from "../media/index.ts";
import { checkCovered } from "../repair/index.ts";
import { loadFormat } from "../scenes/index.ts";
import { chapterText, chapters } from "./chapters.ts";
import type { Chapter } from "./chapters.ts";
import { Folder, safeName } from "./files.ts";
import { handoff } from "./handoff.ts";
import { spokenWords, subtitleCues, toSrt, toVtt } from "./subtitles.ts";
import { candidates, contact, sourceFrame, thumbnails } from "./thumbnails.ts";
import type { Candidate, Made, ThumbnailForm } from "./thumbnails.ts";

export { checkThumbnail, DESIGNS } from "./thumbnails.ts";
export type { Candidate, Made, ThumbnailForm } from "./thumbnails.ts";
export type { Chapter } from "./chapters.ts";

export type PublishOptions = {
  /** Name of the video on the platform; the files are named after it. Default: the title of the edit. */
  title?: string;
  /** What the assistant wrote. Chapters and credits are added below it. */
  description?: string;
  /** Default: the chapter cards of the edit. An empty list means none. */
  chapters?: Chapter[];
  /** Without any, only the sheet of candidate frames is made. */
  thumbnails?: ThumbnailForm[];
  /** false: do not look for frames either. */
  candidates?: boolean;
  /** Also write a project file for Final Cut Pro and DaVinci Resolve. */
  editor?: boolean;
  /** The finished video. It is copied into the folder. */
  video?: string;
  faces?: typeof faceTrack; signal?: AbortSignal; report?: (progress: number, stage?: string) => void;
};
export type Published = {
  dir: string;
  files: { file: string; what: string }[];
  /** Pictures for the assistant to look at. They are not in the folder; delete them after use. */
  look: { candidates?: string; thumbnails?: string };
  candidates: Candidate[]; made: Made[];
  facts: { title: string; seconds: number; width: number; height: number; format?: string; language?: string; words: number; spoken: string; chapters: Chapter[]; credits: Credits; descriptionLength: number };
  /** What does not carry over to another editor. */
  lost: string[];
  warnings: string[];
};
/** YouTube Data API reference, videos resource: a title has at most 100 characters and a description 5,000, neither with < or >. */
const TITLE = 100, DESCRIPTION = 5000;

/** Everything needed to post one version, in the project's exports folder. Heavy: run it inside a job. */
export async function publish(projectId: string, outputId: string, version: number, o: PublishOptions = {}): Promise<Published> {
  const project = await getProject(projectId), output = getOutput(project, outputId), t = await getTimeline(projectId, outputId, version), report = o.report ?? (() => {}), warnings: string[] = [], stop = { ...(o.signal && { signal: o.signal }), ...(o.faces && { faces: o.faces }) };
  report(0, "Writing subtitles and text");
  warnings.push(...await checkCovered(projectId, t));
  const changed = new Set<string>(), bleeped = (s: string, where: string) => { const out = hideIn(s, t.audio.hidden); if (out !== s) changed.add(where); return out; };
  const transcripts = new Map<string, Transcript>(), voices = new Map<string, number | undefined>();
  for (const id of spokenMedia(t)) {
    const x = await getTranscript(projectId, id); voices.set(id, getMedia(project, id).voiceTrack);
    if (x) transcripts.set(id, x);
    if (x && isOutdated(projectId, id)) warnings.push(`"${id}" changed after it was transcribed, so its words may be wrong. Analyze it again, then publish again.`);
  }
  const title = bleeped((o.title ?? output.title).replace(/\s+/g, " ").trim() || output.title, "title"), name = safeName(title, output.id), folder = await Folder.open(projectId, outputId, version), files: Published["files"] = [], add = (what: string) => (file: string) => { files.push({ file, what }); };
  if (title.length > TITLE) warnings.push(`The title has ${title.length} characters. YouTube takes ${TITLE}.`);
  if (o.video) add("the video")(await folder.copy(`${name}.mp4`, o.video)); else warnings.push("There is no final render of this version yet, so the folder has no video.");

  const cues = subtitleCues(t, transcripts, voices), language = transcripts.get(spokenWords(t, transcripts, voices)[0]?.mediaId ?? "")?.language;
  if (cues.length) {
    // The language in the name lets players and upload pages recognise it.
    const tag = language && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(language) && language !== "und" ? `.${language}` : "";
    add("subtitles for YouTube, TikTok and others")(await folder.text(`${name}${tag}.srt`, toSrt(cues))); add("the same subtitles for web players")(await folder.text(`${name}${tag}.vtt`, toVtt(cues)));
    const fast = cues.filter((c) => c.lines.join(" ").length / (c.end - c.start) > 25).length;
    if (fast > cues.length * 0.15) warnings.push(`${fast} of ${cues.length} subtitles pass quickly, because the speech is fast.`);
  } else warnings.push("No subtitles: nothing that is heard has a transcript.");

  const seconds = outputDuration(t), upright = t.format.height > t.format.width, wanted = o.chapters ?? (upright ? [] : undefined), ch = wanted?.length === 0 ? { chapters: [], notes: [] } : chapters(t, transcripts, wanted);
  ch.chapters = ch.chapters.map((c) => ({ ...c, title: bleeped(c.title, "chapters") }));
  if (o.chapters?.length || seconds >= 120 && !upright || ch.chapters.length) warnings.push(...ch.notes);
  const owed = await credits(projectId, t), credit = { ...owed, text: bleeped(owed.text, "credits") }, body = [bleeped(o.description?.trim() ?? "", "description"), chapterText(ch.chapters), credit.text && `Credits:\n${credit.text}`].filter(Boolean).join("\n\n"), safe = body.replace(/</g, "‹").replace(/>/g, "›");
  if (safe) add(o.description ? "the description with chapters and credits" : "chapters and credits for the description")(await folder.text("description.txt", `${safe}\n`));
  if ([...safe].length > DESCRIPTION) warnings.push(`The description has ${[...safe].length} characters. YouTube takes ${DESCRIPTION}.`);
  if (credit.unlicensed.length) warnings.push(`Used without a known permission: ${credit.unlicensed.map((c) => c.mediaId).join(", ")}. The user should decide before posting.`);

  await folder.tidy(files.map((f) => f.file));

  const scratch = join(renderCacheDir(projectId), `publish-${randomUUID()}`), look: Published["look"] = {}; let found: Candidate[] = [], made: Made[] = [], lost: string[] = [], done = false;
  await mkdir(scratch, { recursive: true });
  try {
    if (o.thumbnails?.length) {
      report(0.1, "Drawing thumbnails");
      const r = await thumbnails(projectId, t, o.thumbnails.map((f) => ({ ...f, text: bleeped(f.text, "thumbnails"), ...(f.accent && { accent: bleeped(f.accent, "thumbnails") }) })), join(scratch, "drawn"), stop);
      warnings.push(...r.warnings);
      for (const m of r.made) made.push({ ...m, file: await folder.copy(`thumbnails/${basename(m.file)}`, m.file) });
      for (const m of made) files.push({ file: m.file, what: `thumbnail, ${m.design} design, ${m.width}x${m.height}, ${Math.round(m.bytes / 1000)}KB` });
      look.thumbnails = join(scratch, "thumbnails.jpg");
      await contact(made.map((m) => m.file), made.map((m, i) => `${i + 1} ${m.design}`), look.thumbnails, upright, o.signal);
    } else if (o.candidates !== false) {
      report(0.1, "Looking for thumbnail frames");
      found = await candidates(projectId, t, transcripts, { ...stop, dir: scratch });
      const pictures = found.map((c, i) => c.picture ?? join(scratch, `${i}.png`));
      for (const [i, c] of found.entries()) if (!c.picture) await sourceFrame(getMedia(project, c.mediaId), c.t, pictures[i]!, o.signal);
      if (found.length) { look.candidates = join(scratch, "candidates.jpg"); await contact(pictures, found.map((c, i) => `${i + 1}  ${c.ref}`), look.candidates, found.every((c) => { if (c.picture) return upright; const m = getMedia(project, c.mediaId); return (m.height ?? 0) > (m.width ?? 1); }), o.signal); await Promise.all(pictures.map((p) => rm(p, { force: true }))); }
      else warnings.push("No frames for a thumbnail: the edit shows no footage and no scene that fills the picture.");
    }
    if (o.editor) {
      const notes = await getNotes(projectId, outputId, version), dir = await folder.folder("editor");
      try {
        const h = await handoff(projectId, t, { transcripts, title, name, dir, chapters: ch.chapters, notes, signal: o.signal, faces: o.faces, report: (f, stage) => report(0.35 + f * 0.63, stage) });
        lost = h.lost; warnings.push(...h.warnings);
        files.push({ file: h.file, what: "the edit for Final Cut Pro and DaVinci Resolve" });
        const readme = join(dir, "read me first.txt");
        await writeFile(readme, `${title}\n\nFinal Cut Pro: File > Import > XML, then choose "${basename(h.file)}".\nDaVinci Resolve 18.6 or later: File > Import > Timeline, then the same file.\nKeep the media folder beside it. Your own footage is used from where it is; if you move this folder or the footage, relink the clips.\n\nWhat differs from the video Cutroom rendered:\n${lost.map((l) => `- ${l}`).join("\n")}\n`, { flag: "wx" });
        files.push({ file: readme, what: "how to open it, and what differs" });
      } catch (e) { await rm(dir, { recursive: true, force: true }); throw e; }
    }
    done = true;
  } finally { if (!done || !Object.keys(look).length) await rm(scratch, { recursive: true, force: true }); else await rm(join(scratch, "drawn"), { recursive: true, force: true }); }
  const spokenList = spokenWords(t, transcripts, voices), info = t.format.id ? await loadFormat(t.format.id).catch(() => undefined) : undefined;
  for (const c of found) delete c.picture;
  if (changed.size) warnings.push(`A bleeped word was also written in the ${[...changed].join(", ")}, and is starred there.`);
  report(1, "Done");
  return { dir: folder.dir, files, look, candidates: found, made, lost, warnings: [...new Set(warnings)], facts: { title, seconds, width: t.format.width, height: t.format.height, ...(info && { format: info.id }), ...(language && { language }), words: spokenList.length, spoken: spokenList.map((w) => w.text).join(" "), chapters: ch.chapters, credits: credit, descriptionLength: [...safe].length } };
}
