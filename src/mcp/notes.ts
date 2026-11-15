/** Review notes from Studio, with what each one refers to already looked up. */
import type { Note, Timeline } from "../core/schema.ts";
import { getNotes, getTimeline, updateNotes } from "../core/store.ts";
import type { Output } from "../core/schema.ts";
import { clipSpans, outputWords, resolveAnchor } from "../core/time.ts";
import { noteRef, renderFile } from "../studio/view.ts";
import { voiceOf } from "./build.ts";
import type { Context } from "./build.ts";
import { sheet } from "./images.ts";
import type { Frame } from "./images.ts";
import type { Result } from "./work.ts";
import { cut, oneLine, sec } from "./text.ts";

export type Answer = { note: string; reply: string; status?: "addressed" | "dismissed" | undefined };
type Placed = Note & { version: number };
/** Notes stay on the version they were written on, also when reopened, so every version is read. */
export async function allNotes(projectId: string, output: Output): Promise<Placed[]> {
  return (await Promise.all(output.versions.map(async (v) => (await getNotes(projectId, output.id, v.n)).map((n) => ({ ...n, version: v.n }))))).flat();
}
const changed = (n: Note) => `The user changed note ${n.id} after you read it. It now says: "${oneLine(n.text, 1500)}". Deal with that, and answer it as note "${noteRef(n)}".`;
/** Fails before anything is changed when a note does not exist, or was reworded since the caller read it. */
export async function checkAnswers(projectId: string, output: Output, answers: Answer[]): Promise<Placed[]> {
  const notes = await allNotes(projectId, output);
  return answers.map((a) => {
    const n = notes.find((x) => x.id === a.note.split("@")[0]);
    if (!n) throw new Error(`There is no note "${a.note}" on ${output.id}. Open notes: ${notes.filter((x) => x.status === "open").map(noteRef).join(", ") || "none"}.`);
    if (noteRef(n) !== a.note) throw new Error(changed(n));
    return n;
  });
}
/** Writes the answers to checked notes. One that was reworded or deleted in the meantime stays as the user left it and is reported. */
export async function answerNotes(projectId: string, output: Output, answers: Answer[], notes: Placed[], version: number): Promise<string[]> {
  const missed: string[] = [];
  for (const [i, a] of answers.entries()) await updateNotes(projectId, output.id, notes[i]!.version, (all) => {
    const now = all.find((n) => n.id === notes[i]!.id);
    if (!now || noteRef(now) !== a.note) { missed.push(now ? `Not answered: ${changed(now)}` : `Not answered: the user deleted note ${a.note}.`); return all; }
    const { addressedIn: _, ...rest } = now, status = a.status ?? "addressed";
    return all.map((n) => n === now ? { ...rest, status, reply: a.reply, ...(status === "addressed" && { addressedIn: version }) } : n);
  });
  return missed;
}

function context(ctx: Context, t: Timeline, latest: Timeline, n: Placed, isLatest: boolean): string[] {
  const end = n.end ?? n.start, over = (a: number, b: number) => a <= end && b > n.start, spans = clipSpans(t), words = outputWords(t, ctx.transcripts);
  const said = words.filter((w) => w.start <= end + (n.end ? 0 : 0.8) && w.end >= n.start - (n.end ? 0 : 0.8)), clips = spans.filter((s) => over(s.start, s.end));
  const extras = [...t.overlays, ...t.audio.sfx.map((s) => ({ ...s, duration: 0.5 }))].filter((o) => { const at = resolveAnchor(t, o.at, ctx.transcripts); return at !== undefined && over(at, at + o.duration); })
    .map((o) => `${o.id} (${"scene" in o ? `${o.scene} ${cut(JSON.stringify(o.props), 80)}` : "mediaId" in o ? o.mediaId : o.sound})`);
  const out: string[] = [];
  if (said.length) out.push(`said there: "${oneLine(said.map((w) => w.text).join(" "), 240)}" (${said[0]!.mediaId}:${said[0]!.id} to ${said.at(-1)!.id})`);
  if (clips.length || extras.length) out.push(`on screen: ${[...clips.map((s) => s.clip.id), ...extras].join(", ")}`);
  if (n.rect) out.push(`region: x ${n.rect.x.toFixed(2)}, y ${n.rect.y.toFixed(2)}, width ${n.rect.w.toFixed(2)}, height ${n.rect.h.toFixed(2)}`);
  if (!isLatest) {
    const s = spans.find((x) => n.start < x.end) ?? spans.at(-1)!, v = voiceOf(s.clip), source = v.in + (n.start - s.start) * s.clip.speed, whole = (id: string) => id.replace(/_\d+$/, "");
    const hits = clipSpans(latest).map((x) => ({ x, v: voiceOf(x.clip) })).filter((h) => h.v.mediaId === v.mediaId && source >= h.v.in && source < h.v.out);
    // Footage can be used twice, for example in a teaser: the note is about the clip it was written on.
    const now = hits.find((h) => h.x.clip.id === s.clip.id) ?? hits.find((h) => whole(h.x.clip.id) === whole(s.clip.id)) ?? hits[0];
    out.push(now ? `in the latest version this is at ${sec(now.x.start + (source - now.v.in) / now.x.clip.speed)}s, clip ${now.x.clip.id}` : "this footage is no longer in the latest version");
  }
  if (n.reply) out.push(`${n.status === "open" ? "reopened after your earlier reply" : `${n.status}${n.addressedIn ? ` in v${n.addressedIn}` : ""}`}: "${cut(oneLine(n.reply, 400), 200)}"`);
  return out;
}
export async function describeNotes(ctx: Context, output: Output, all: boolean): Promise<{ lines: string[]; open: number; image?: Result["content"][number] }> {
  const p = ctx.project.id, notes = (await allNotes(p, output)).filter((n) => all || n.status === "open").sort((a, b) => a.version - b.version || a.start - b.start), latest = output.versions.at(-1)!.n;
  const lines: string[] = [], frames: Frame[] = [], timelines = new Map<number, Timeline>();
  let size = { width: 1080, height: 1920 };
  for (const v of new Set([latest, ...notes.map((n) => n.version)])) timelines.set(v, await getTimeline(p, output.id, v));
  for (const n of notes) {
    const t = timelines.get(n.version)!;
    lines.push(`${noteRef(n)} v${n.version} ${sec(n.start)}${n.end === undefined ? "s" : `-${sec(n.end)}s`}: ${oneLine(n.text, 1500)}`, ...context(ctx, t, timelines.get(latest)!, n, n.version === latest).map((x) => `  ${x}`));
    const version = output.versions.find((v) => v.n === n.version)!, file = n.status === "open" && frames.length < 6 ? await renderFile(p, output.id, version) : undefined;
    // One sheet needs one shape; notes on a version in another format go without a picture.
    if (!frames.length) size = t.format;
    if (file && t.format.width === size.width && t.format.height === size.height) frames.push({ file: file.path, t: n.start + (n.end ? Math.min(0.4, (n.end - n.start) / 2) : 0), label: `${n.id} ${sec(n.start)}s`, ...(n.rect && { box: n.rect }) });
  }
  const image = frames.length ? await sheet(frames, size).catch(() => undefined) : undefined;
  return { lines, open: notes.filter((n) => n.status === "open").length, ...(image && { image }) };
}
