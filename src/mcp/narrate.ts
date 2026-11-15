/** The narrate tool: a script voiced here, or matched to the user's own recordings, and what that means for edits that use it. */
import type { Timeline } from "../core/schema.ts";
import { getMedia, getTimeline } from "../core/store.ts";
import type { JobContext } from "../core/jobs.ts";
import { matchTakes, narrate, readScript, setSpelling } from "../voice/index.ts";
import type { LineTakes, Narrated, Take } from "../voice/index.ts";
import { voiceOf } from "./build.ts";
import type { Context } from "./build.ts";
import { material, oneLine, page, plural, sec } from "./text.ts";
import { text } from "./work.ts";
import type { Result } from "./work.ts";

export type NarrateForm = { project: string; script?: string | string[] | undefined; narration?: string | undefined; lines?: Record<string, string> | undefined; recordings?: string[] | undefined; voice?: string | undefined; speed?: number | undefined; say?: Record<string, string> | undefined };

const group = (id: string) => id.replace(/_\d+$/, "");
const LABEL = "Tell the user once: the voice is generated. TikTok asks for its AI label on realistic AI sound or pictures; YouTube asks when something realistic could be taken for real, and does not name plain narration. Rules change, so check when posting.";
const BEATS = 'Each line is one beat. In create_edit give one clip per line with second as its picture, showing exactly what is said: {"from": "p0", "second": {"scene": "...", "props": {...}}} or {"media": "m5"}.';

/** Operations that put the new sound of a line where the old one plays. */
export function swaps(t: Timeline, ctx: Context, mediaId: string, replaced: Narrated["replaced"]): object[] {
  const tr = ctx.transcripts.get(mediaId), now = new Map(replaced.map((r) => [r.before, r.now])), out: object[] = [];
  if (!tr) return out;
  for (const [id, clips] of Map.groupBy(t.main.filter((c) => voiceOf(c).mediaId === mediaId), (c) => group(c.id))) {
    const heard = tr.phrases.filter((p) => clips.some((c) => { const v = voiceOf(c), mid = (p.start + p.end) / 2; return mid >= v.in && mid < v.out || p.start >= v.in - 0.01 && p.start < v.out; }));
    if (heard.some((p) => now.has(p.id))) out.push({ op: "replace", ids: [id], clips: heard.map((p) => ({ media: mediaId, from: now.get(p.id) ?? p.id })) });
  }
  return out;
}

export async function voiceScript(a: NarrateForm, c: JobContext, load: (project: string) => Promise<Context>): Promise<Result> {
  const script = a.script === undefined ? undefined : readScript(a.script);
  const r = await narrate(a.project, { ...c, ...(script && { script: script.lines }), ...(a.narration && { narration: a.narration }), ...(a.lines && { lines: a.lines }), ...(a.voice && { voice: a.voice }), ...(a.speed && { speed: a.speed }), ...(a.say && { say: a.say }) });
  const fresh = r.lines.filter((l) => l.fresh).length, spoken = r.lines.reduce((n, l) => n + l.end - l.start, 0);
  const edits: string[] = [];
  if (r.replaced.length) {
    const ctx = await load(a.project);
    for (const o of ctx.project.outputs) {
      const n = o.versions.at(-1)?.n, ops = n ? swaps(await getTimeline(a.project, o.id, n), ctx, r.media.id, r.replaced) : [];
      if (ops.length) edits.push(`${o.id} v${n} still plays the old sound. revise_edit it with operations: ${JSON.stringify(ops)}`);
    }
  }
  const part = page(r.lines.map((l, i) => `${i + 1}. ${l.phrase} ${sec(l.end - l.start)}s${l.fresh && a.narration ? " (new)" : ""} ${oneLine(l.text, 400)}`), 0);
  return text(
    `Narration ${r.media.id}, voice ${r.voice}: ${plural(r.lines.length, "line")}, about ${sec(spoken + 0.17 * r.lines.length)}s in an edit. ${a.narration ? `${plural(fresh, "line")} voiced now, the others are unchanged.` : ""}`,
    material("script", part.lines), part.next !== undefined && `The rest is in read_transcript, media ${r.media.id}.`,
    script && script.directions > 0 && `${plural(script.directions, "note")} in [brackets] taken as directions and not spoken.`,
    ...edits, !a.narration && BEATS,
    r.voice.startsWith("say") ? "This is a voice of macOS. Apple allows it for personal, non-commercial use only: fine for a draft, not for posting. Tell the user." : !a.narration && LABEL,
  );
}

const range = (t: Take) => `${t.mediaId}:${t.from}-${t.to}`;
const facts = (t: Take) => [t.missing.length && `without "${oneLine(t.missing.join(" "), 80)}"`, t.extra && plural(t.extra, "extra word"), t.fillers && plural(t.fillers, "filler"), t.pause > 0.7 && `${sec(t.pause)}s pause`, t.runsOn && "part of a longer sentence"].filter(Boolean).join(", ");
function lineText(l: LineTakes): string {
  const [best, ...rest] = l.takes, said = oneLine(l.text, 400);
  if (!best) return `${l.line}. MISSING ${said}`;
  const note = facts(best);
  return `${l.line}. ${range(best)} ${sec(best.end - best.start)}s${l.state === "incomplete" ? " INCOMPLETE" : ""}${note ? ` (${note})` : ""} ${said}${rest.length ? `\n   other takes: ${rest.slice(0, 5).map((t) => `${range(t)}${facts(t) ? ` (${facts(t)})` : ""}`).join("; ")}` : ""}`;
}
/** Light work: the recordings are transcribed already. */
export async function matchScript(a: NarrateForm, ctx: Context): Promise<Result> {
  if (!a.script) throw new Error("Give the script the recordings were read from.");
  if (a.narration || a.lines || a.voice || a.speed || a.say) throw new Error("recordings are matched to the script as they are: leave out narration, lines, voice, speed and say.");
  const script = readScript(a.script), known = a.recordings!.map((id) => { getMedia(ctx.project, id); return ctx.transcripts.get(id) ?? (() => { throw new Error(`"${id}" has no transcript. Run import_media on its file with role talking and wait for the job.`); })(); });
  if (!script.lines.length) throw new Error("The script has no lines.");
  const m = matchTakes(script.lines, known);
  for (const t of known) await setSpelling(a.project, t, m.spelling.get(t.mediaId) ?? {});
  const good = m.lines.filter((l) => l.takes.length), missing = m.lines.filter((l) => l.state === "missing"), partly = m.lines.filter((l) => l.state === "incomplete");
  const part = page(m.lines.map(lineText), 0), clips = good.map((l) => ({ media: l.takes[0]!.mediaId, from: l.takes[0]!.from, to: l.takes[0]!.to }));
  return text(
    `${good.length} of ${plural(script.lines.length, "line")} found, with the best take of each first. Best takes together: ${sec(good.reduce((n, l) => n + l.takes[0]!.end - l.takes[0]!.start, 0))}s.`,
    material("script and transcript", part.lines),
    missing.length > 0 && `Nobody says ${missing.length === 1 ? "line" : "lines"} ${missing.map((l) => l.line).join(", ")}. Tell the user: they can record ${missing.length === 1 ? "it" : "them"} in another file, which you import and give here too, or leave ${missing.length === 1 ? "it" : "them"} out.`,
    partly.length > 0 && `Only partly said: ${partly.map((l) => l.line).join(", ")}. Read those takes before using them.`,
    clips.length > 0 && part.next === undefined && `Clips for create_edit, one for each line:\n${JSON.stringify(clips)}`,
    "Captions will use the script's spelling wherever the words were said.",
  );
}
