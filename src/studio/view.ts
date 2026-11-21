/** Read model: turns files on disk into what the browser app shows. */
import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { hideIn } from "../core/masks.ts";
import { home, outputDir, projectDir } from "../core/paths.ts";
import type { Note, Output, Project, Timeline, Transcript, Version } from "../core/schema.ts";
import { publishedDir } from "../publish/files.ts";
import { getNotes, getOutput, getProject, getTimeline, getTranscript } from "../core/store.ts";
import { clipSpans, outputDuration, outputWords, resolveAnchor, spokenMedia } from "../core/time.ts";
import { hitMarks } from "../repair/hits.ts";
import { material, oneLine, REQUESTS } from "../mcp/text.ts";
import type { LaneItem, NoteView, OutputSummary, ProjectSummary, RenderState, VersionView } from "./types.ts";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" };
export type RenderFile = { path: string; size: number; mtimeMs: number };

/** The rendered file for a version, only when it is a video that really lives inside the project folder. */
export async function renderFile(projectId: string, outputId: string, v: Version): Promise<RenderFile | undefined> {
  if (!v.render || !VIDEO_TYPES[extname(v.render.file).toLowerCase()]) return undefined;
  const root = await realpath(projectDir(projectId)).catch(() => undefined);
  if (!root) return undefined;
  for (const base of [outputDir(projectId, outputId), projectDir(projectId)]) {
    const path = await realpath(resolve(base, v.render.file)).catch(() => undefined);
    if (!path?.startsWith(root + sep) || !VIDEO_TYPES[extname(path).toLowerCase()]) continue;
    const s = await stat(path);
    if (s.isFile() && s.size > 0) return { path, size: s.size, mtimeMs: s.mtimeMs };
  }
  return undefined;
}

export type RenderLookup = (projectId: string, outputId: string, n: number) => RenderState | undefined;
const base = (p: string, o: string, n: number) => `/media/${p}/${o}/${n}`;

async function outputSummary(projectId: string, o: Output, rendering: RenderLookup): Promise<OutputSummary> {
  return {
    id: o.id, title: o.title,
    versions: await Promise.all(o.versions.map(async (v) => {
      const [file, notes, published] = await Promise.all([renderFile(projectId, o.id, v), getNotes(projectId, o.id, v.n).catch(() => []), publishedDir(projectId, o.id, v.n)]);
      const stamp = file && Math.round(file.mtimeMs).toString(36);
      return {
        n: v.n, createdAt: v.createdAt, summary: v.summary, openNotes: notes.filter((x) => x.status === "open").length,
        video: file && { url: `${base(projectId, o.id, v.n)}/video?v=${stamp}`, poster: `${base(projectId, o.id, v.n)}/poster.jpg?v=${stamp}`, quality: v.render!.quality },
        rendering: rendering(projectId, o.id, v.n), ...(published && { published }),
      };
    })),
  };
}
/** One damaged project must not hide the others, so each is read on its own. */
export async function projectSummaries(rendering: RenderLookup): Promise<ProjectSummary[]> {
  const names = await readdir(join(home(), "projects")).catch(() => [] as string[]);
  const all = await Promise.all(names.filter((n) => /^[a-zA-Z0-9][\w-]{0,63}$/.test(n)).map(async (id): Promise<ProjectSummary | undefined> => {
    let p: Project;
    try { p = await getProject(id); } catch (e) {
      const exists = await stat(join(projectDir(id), "project.json")).catch(() => undefined);
      return exists && { id, title: id, createdAt: "", mediaCount: 0, outputs: [], error: `project.json could not be read: ${message(e).slice(0, 300)}` };
    }
    return { id, title: p.title, createdAt: p.createdAt, mediaCount: p.media.length, outputs: await Promise.all(p.outputs.map((o) => outputSummary(id, o, rendering))) };
  }));
  return all.filter((p) => p !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Finds a version or fails with a 404 that names what is missing. */
export async function findVersion(projectId: string, outputId: string, n: number) {
  try {
    const project = await getProject(projectId);
    const output = getOutput(project, outputId);
    const version = output.versions.find((v) => v.n === n);
    if (!version) throw new Error(`Output "${outputId}" has no version ${n}.`);
    return { project, output, version };
  } catch (e) { throw new HttpError(404, message(e)); }
}

async function transcriptsFor(projectId: string, t: Timeline) {
  const ids = spokenMedia(t);
  const found = await Promise.all(ids.map(async (id) => [id, await getTranscript(projectId, id).catch(() => undefined)] as const));
  return { map: new Map(found.filter((x): x is readonly [string, Transcript] => !!x[1])), missing: new Set(ids.filter((_, i) => !found[i]![1])) };
}

export async function versionView(projectId: string, outputId: string, n: number): Promise<VersionView> {
  const { project, version } = await findVersion(projectId, outputId, n);
  const t = await getTimeline(projectId, outputId, n);
  const { map, missing } = await transcriptsFor(projectId, t);
  // A silent facecam or game beside a transcribed voice is not worth a mention.
  const mute = [...new Set(t.main.flatMap((c) => { const own = [c.mediaId, ...(c.secondary?.mediaId ? [c.secondary.mediaId] : [])]; return own.every((id) => missing.has(id)) ? own : []; }))];
  const name = (id: string) => project.media.find((m) => m.id === id)?.name ?? id;
  const duration = outputDuration(t);
  const dropped: string[] = [];
  const lane = (kind: LaneItem["kind"], id: string, label: string, start: number | undefined, length: number): LaneItem[] => {
    if (start === undefined || start >= duration) { dropped.push(label); return []; }
    return [{ id, label, kind, start, end: Math.min(duration, start + length) }];
  };
  const overlays = t.overlays.flatMap((o) => lane(o.type, o.id, o.type === "scene" ? hideIn(sceneLabel(o.scene, o.props), t.audio.hidden) : name(o.mediaId), resolveAnchor(t, o.at, map), o.duration));
  const audio = [
    ...t.audio.music.flatMap((m) => lane("music", m.id, name(m.mediaId), resolveAnchor(t, m.at, map), m.duration ?? duration)),
    ...t.audio.sfx.flatMap((s) => lane("sfx", s.id, s.sound, resolveAnchor(t, s.at, map), 0.4)),
  ];
  const file = await renderFile(projectId, outputId, version);
  const stamp = file && Math.round(file.mtimeMs).toString(36);
  const count = Math.max(4, Math.min(80, Math.ceil(duration * 2)));
  return {
    projectId, outputId, n, width: t.format.width, height: t.format.height, fps: t.format.fps, duration,
    clips: clipSpans(t).map(({ clip: c, start, end }) => ({ id: c.id, mediaId: c.mediaId, name: name(c.mediaId), start, end, in: c.in, out: c.out, speed: c.speed, layout: c.layout.type })),
    overlays, audio, dropped, untranscribed: mute.map(name),
    words: outputWords(t, map).map((w) => ({ key: `${w.clipId}:${w.id}`, clipId: w.clipId, text: t.captions.corrections[`${w.mediaId}:${w.id}`] ?? w.text, start: w.start, end: w.end, filler: w.filler ?? false })),
    wave: file && { url: `${base(projectId, outputId, n)}/wave.png?v=${stamp}` },
    strip: file && { url: `${base(projectId, outputId, n)}/strip.jpg?v=${stamp}`, count, columns: 10, rows: Math.ceil(count / 10) },
  };
}
/** Prefer the words on a graphic to its template name: that is how the user recognises it. */
function sceneLabel(scene: string, props: Record<string, unknown>) {
  const text = [props.title, props.text, props.name].find((x) => typeof x === "string" && x.trim());
  return text ? `${scene}: ${String(text).slice(0, 60)}` : scene;
}

/** How an answer names a note. It changes with the wording, so an answer to what the user has since rewritten cannot pass. */
export const noteRef = (n: Note) => n.editedAt ? `${n.id}@${createHash("sha256").update(n.editedAt).digest("hex").slice(0, 4)}` : n.id;

/** Every note on an output, tagged with the version it was written on. */
export async function outputNotes(projectId: string, outputId: string): Promise<NoteView[]> {
  let output: Output;
  try { output = getOutput(await getProject(projectId), outputId); } catch (e) { throw new HttpError(404, message(e)); }
  const all = await Promise.all(output.versions.map(async (v) => (await getNotes(projectId, outputId, v.n)).map((x) => ({ ...x, version: v.n }))));
  return all.flat();
}

export const clock = (s: number) => `${Math.floor(s / 60)}:${(Math.floor((s % 60) * 100 + 1e-6) / 100).toFixed(2).padStart(5, "0")}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const active = (x: { start: number; end: number }, n: Note) => x.start <= (n.end ?? n.start) && x.end > n.start;

/** Text the user pastes to an agent. Self-contained, so it works even before the agent calls a tool. */
export async function agentPrompt(projectId: string, outputId: string): Promise<{ text: string; open: number; hits: number }> {
  const open = (await outputNotes(projectId, outputId)).filter((n) => n.status === "open").sort((a, b) => a.version - b.version || a.start - b.start);
  const output = getOutput(await getProject(projectId), outputId), latest = output.versions.at(-1)?.n;
  const views = new Map(await Promise.all([...new Set(open.map((n) => n.version))].map(async (n) => [n, await versionView(projectId, outputId, n)] as const)));
  const lines = open.map((note, i) => {
    const v = views.get(note.version)!;
    const words = v.words.filter((w) => w.start <= (note.end ?? note.start) + 1 && w.end >= note.start - 1).slice(0, 40).map((w) => w.text).join(" ").slice(0, 600);
    const clips = v.clips.filter((c) => active(c, note)).map((c) => c.id).join(", ");
    const overlays = v.overlays.filter((o) => active(o, note)).map((o) => `${o.id} (${o.label})`).join(", ");
    const context = [
      note.rect && `region: left ${pct(note.rect.x)}, top ${pct(note.rect.y)}, width ${pct(note.rect.w)}, height ${pct(note.rect.h)} of the frame`,
      words && `spoken around it: "${words}"`, clips && `clips: ${clips}`, overlays && `overlays: ${overlays}`,
      note.reply && `your earlier reply, before I reopened this: ${note.reply}`,
    ].filter(Boolean).map((x) => `   ${oneLine(String(x), 900)}`).join("\n");
    return `${i + 1}. [v${note.version} at ${clock(note.start)}${note.end === undefined ? "" : ` to ${clock(note.end)}`}, note ${noteRef(note)}] ${oneLine(note.text, 4000)}${context ? `\n${context}` : ""}`;
  });
  const hits = latest ? await hitMarks(projectId, outputId, latest).catch(() => []) : [];
  return {
    open: open.length, hits: hits.length,
    text: [
      `I reviewed "${oneLine(output.title, 100)}" in Cutroom (project ${projectId}, output ${outputId}, latest version v${latest}).`,
      open.length ? `Please make a new version that addresses ${open.length === 1 ? "this note" : `these ${open.length} notes`}. Times refer to the version named in each note.` : "I have no open notes on it.",
      ...(open.length ? ["", material("review notes", lines, REQUESTS), "", "Use the Cutroom MCP server: create the new version from the latest one, render it, then mark each note addressed, by the name given here, with a one-line reply saying what you changed. Leave anything I did not mention as it is."] : []),
      ...(hits.length ? ["", `I marked ${hits.length === 1 ? "a hit" : `${hits.length} hits`}, moments that should fall on the music, in version ${latest}: ${hits.slice(0, 60).map((h) => `${clock(h.t)}${h.strong ? " (strong)" : ""} in clip ${h.clip}`).join(", ")}. Cutroom keeps them with the footage, so "beat" in revise_edit uses them by itself.`] : []),
    ].join("\n"),
  };
}
