/** The narrate tool: a script voiced here, or matched to the user's own recordings, and what that means for edits that use it. */
import type { Timeline } from "../core/schema.ts";
import { getMedia, getTimeline } from "../core/store.ts";
import type { JobContext } from "../core/jobs.ts";
import { matchTakesAside, narrate, readLine, readScript, setSpelling } from "../voice/index.ts";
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

type Past = { phrase: string; now?: string | undefined };
type Behind = { /** Operations that bring the edit up to the script. */ ops: object[]; /** What the operations cannot decide. */ notes: string[] };
/** What an edit still plays of older wordings and of lines that were taken out. Clips keep the words they had, except those of reworded lines. */
export function behind(t: Timeline, ctx: Context, mediaId: string, past: Past[]): Behind {
  const tr = ctx.transcripts.get(mediaId), out: Behind = { ops: [], notes: [] };
  if (!tr) return out;
  const old = new Map(past.map((p) => [p.phrase, p])), at = new Map(tr.words.map((w, i) => [w.id, i])), byId = new Map(tr.phrases.map((p) => [p.id, p]));
  const phraseAt = new Map(tr.phrases.flatMap((p) => p.wordIds.map((w) => [at.get(w)!, p] as const))), text = (words: number[]) => oneLine(words.map((i) => tr.words[i]!.text).join(" "), 120);
  const groups = [...Map.groupBy(t.main.filter((c) => voiceOf(c).mediaId === mediaId), (c) => group(c.id))].map(([id, clips]) => ({ id, words: clips.flatMap((c) => { const v = voiceOf(c); return tr.words.flatMap((w, i) => { const mid = (w.start + w.end) / 2; return mid >= v.in && mid < v.out ? [i] : []; }); }) }));
  const played = (g: { words: number[] }, p: string) => g.words.filter((i) => phraseAt.get(i)?.id === p), whole = (words: number[], p: string) => byId.get(p)!.wordIds.every((w) => words.includes(at.get(w)!));
  // A line whose words are spread over clips would be said twice if each of them got the new one.
  const shared = new Set(past.filter((x) => x.now && groups.filter((g) => { const w = played(g, x.phrase); return w.length && !whole(w, x.phrase); }).length > 1).map((x) => x.phrase));
  for (const p of shared) { const now = byId.get(old.get(p)!.now!)!; out.notes.push(`${groups.filter((g) => played(g, p).length).map((g) => g.id).join(" and ")} each play a part of ${p}, which is now ${now.id}. Divide the new words between them yourself with replace: ${now.id} is ${now.wordIds[0]} to ${now.wordIds.at(-1)}.`); }
  for (const g of groups) {
    const heard = new Set(g.words.map((i) => phraseAt.get(i)?.id).filter((p) => p !== undefined));
    if (![...heard].some((p) => old.has(p)) || [...heard].some((p) => shared.has(p))) continue;
    const clips: { media: string; from: string; to?: string }[] = [];
    let run: number[] = [], last: string | undefined;
    const close = () => {
      if (!run.length) return;
      const a = phraseAt.get(run[0]!), b = phraseAt.get(run.at(-1)!), first = tr.words[run[0]!]!.id, end = tr.words[run.at(-1)!]!.id, from = a?.wordIds[0] === first && (a !== b || a.wordIds.at(-1) === end) ? a.id : first, to = b?.wordIds.at(-1) === end ? b.id : end;
      clips.push({ media: mediaId, from, ...(to !== from && !(from === first && to === end && first === end) && { to }) });
      run = [];
    };
    for (const i of g.words) {
      const p = phraseAt.get(i)?.id, x = p === undefined ? undefined : old.get(p);
      if (!x) { if (run.length && i !== run.at(-1)! + 1) close(); run.push(i); } else if (p !== last) { close(); if (x.now) clips.push({ media: mediaId, from: x.now }); }
      last = p;
    }
    close();
    out.ops.push(clips.length ? { op: "replace", ids: [g.id], clips } : { op: "remove", ids: [g.id] });
    for (const p of heard) {
      const x = old.get(p), mine = played(g, p);
      if (!x) continue;
      if (!x.now) out.notes.push(`${g.id} plays "${text(mine)}" (${p}), which is not in the script any more.`);
      else if (!whole(mine, p)) { const now = byId.get(x.now)!; out.notes.push(`${g.id} was trimmed to "${text(mine)}" of ${p}. The operation takes all of the new line, ${now.id}. To trim it again, give from and to within ${now.wordIds[0]} to ${now.wordIds.at(-1)} instead.`); }
    }
  }
  return out;
}
/** Only the operations, for lines that were just reworded. */
export const swaps = (t: Timeline, ctx: Context, mediaId: string, replaced: Narrated["replaced"]): object[] => behind(t, ctx, mediaId, replaced.map((r) => ({ phrase: r.before, now: r.now }))).ops;
/** Numbers of the script's lines that an edit plays nothing of. */
function unused(t: Timeline, ctx: Context, mediaId: string, lines: Narrated["lines"], past: Past[]): number[] {
  const clips = t.main.map(voiceOf).filter((v) => v.mediaId === mediaId), byId = new Map(ctx.transcripts.get(mediaId)?.phrases.map((p) => [p.id, p]));
  const plays = (id: string) => { const p = byId.get(id); return !!p && clips.some((v) => p.end > v.in + 0.05 && p.start < v.out - 0.05); };
  return clips.length ? lines.flatMap((l, i) => (plays(l.phrase) || past.some((x) => x.now === l.phrase && plays(x.phrase)) ? [] : [i + 1])) : [];
}

export async function voiceScript(a: NarrateForm, c: JobContext, load: (project: string) => Promise<Context>): Promise<Result> {
  const script = a.script === undefined ? undefined : readScript(a.script), directions = readScript(a.lines ? Object.values(a.lines) : a.script ?? []).directions;
  const r = await narrate(a.project, { ...c, ...(script && { script: script.lines, marks: script.marks }), ...(a.narration && { narration: a.narration }), ...(a.lines && { lines: a.lines }), ...(a.voice && { voice: a.voice }), ...(a.speed && { speed: a.speed }), ...(a.say && { say: a.say }) });
  const fresh = r.lines.filter((l) => l.fresh).length, spoken = r.lines.reduce((n, l) => n + l.end - l.start + l.pause, 0);
  const edits: string[] = [];
  if (a.narration) {
    // Every edit is compared with the script as it stands now: it may be several rewordings behind.
    const ctx = await load(a.project);
    for (const o of ctx.project.outputs) {
      const n = o.versions.at(-1)?.n, t = n && await getTimeline(a.project, o.id, n);
      if (!t) continue;
      const { ops, notes } = behind(t, ctx, r.media.id, r.past), rest = unused(t, ctx, r.media.id, r.lines, r.past);
      if (ops.length || notes.length) edits.push(`${o.id} v${n} still plays the old sound.${ops.length ? ` revise_edit it with operations: ${JSON.stringify(ops)}` : ""}${notes.length ? `\n${notes.map((x) => `- ${x}`).join("\n")}` : ""}`);
      if (rest.length) edits.push(`Not in ${o.id} v${n} yet: ${rest.length === 1 ? "line" : "lines"} ${rest.slice(0, 40).map((x) => `${x} (${r.lines[x - 1]!.phrase})`).join(", ")}${rest.length > 40 ? " and more" : ""}. To add one, use insert.`);
    }
  }
  const before = new Map(r.dropped.length ? (await load(a.project)).transcripts.get(r.media.id)?.phrases.map((p) => [p.id, p.text]) : []);
  const part = page(r.lines.map((l, i) => `${i + 1}. ${l.phrase} ${sec(l.end - l.start)}s, pause ${sec(l.pause)}s${l.fresh && a.narration ? " (new)" : ""}: ${oneLine(l.text, 400)}`), 0);
  return text(
    `Narration ${r.media.id}, voice ${r.voice} (${r.kind}): ${plural(r.lines.length, "line")}, about ${sec(spoken)}s in an edit. Clips of whole lines keep the pause after them. ${a.narration ? `${plural(fresh, "line")} voiced now, the others are unchanged.` : ""}`,
    material("script", part.lines), part.next !== undefined && `The rest is in read_transcript, media ${r.media.id}.`,
    r.added.length > 0 && `New in the script: ${r.added.length === 1 ? "line" : "lines"} ${r.added.join(", ")}.`,
    r.dropped.length > 0 && `No longer in the script: ${r.dropped.map((p) => `${p} "${oneLine(before.get(p) ?? "", 80)}"`).join(", ")}.`,
    directions > 0 && `${plural(directions, "note")} in [brackets] taken as directions and not spoken.`,
    ...edits, !a.narration && BEATS,
    r.unsure.length > 0 && `Not all words were heard in ${r.unsure.length === 1 ? "line" : "lines"} ${r.unsure.join(", ")}: listen to ${r.unsure.length === 1 ? "it" : "them"}, or reword.`,
    r.tell, !a.narration && !r.voice.startsWith("say") && LABEL,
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
  const m = await matchTakesAside(script.lines, known);
  for (const t of known) await setSpelling(a.project, t, m.spelling.get(t.mediaId) ?? {});
  const good = m.lines.filter((l) => l.takes.length), missing = m.lines.filter((l) => l.state === "missing"), partly = m.lines.filter((l) => l.state === "incomplete");
  const part = page(m.lines.map(lineText), 0), clips = good.map((l) => ({ media: l.takes[0]!.mediaId, from: l.takes[0]!.from, to: l.takes[0]!.to }));
  return text(
    `${good.length} of ${plural(script.lines.length, "line")} found, with the best take of each first. Best takes together: ${sec(good.reduce((n, l) => n + l.takes[0]!.end - l.takes[0]!.start, 0))}s.`,
    material("script and transcript", part.lines),
    missing.length > 0 && `Nobody says ${missing.length === 1 ? "line" : "lines"} ${missing.map((l) => l.line).join(", ")}. Tell the user: they can record ${missing.length === 1 ? "it" : "them"} in another file, which you import and give here too, or leave ${missing.length === 1 ? "it" : "them"} out.`,
    partly.length > 0 && `Only partly said: ${partly.map((l) => l.line).join(", ")}. Read those takes before using them.`,
    clips.length > 0 && part.next === undefined && `Clips for create_edit, one for each line:\n${JSON.stringify(clips)}`,
    "Captions of new edits, and of clips added to an edit from now on, use the script's spelling wherever the words were said. Captions of edits that exist stay as they are; to change one, revise it with captions.fix.",
  );
}
