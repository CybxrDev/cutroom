/** Reads an edit back to the caller, and points out likely mistakes. */
import type { Anchor, Clip, Timeline, Transcript } from "../core/schema.ts";
import { clipSpans, outputDuration, outputWords, resolveAnchor } from "../core/time.ts";
import type { OutputWord } from "../core/time.ts";
import { credits } from "../media/credits.ts";
import type { FormatInfo } from "../scenes/library.ts";
import { loadScene } from "../scenes/library.ts";
import type { Context } from "./build.ts";
import { cut, material, oneLine, plural, sec } from "./text.ts";

const group = (id: string) => id.replace(/_\d+$/, "");
const place = (a: Anchor) => "t" in a ? `${sec(a.t)}s` : "clip" in a ? `${a.clip}${a.offset ? `${a.offset > 0 ? "+" : ""}${+a.offset.toFixed(2)}` : ""}` : `${a.mediaId}:${a.word}${a.offset ? `${a.offset > 0 ? "+" : ""}${+a.offset.toFixed(2)}` : ""}`;
function look(c: Clip, last: Clip): string {
  const l = c.layout, z = c.zoom && { from: c.zoom.from, to: last.zoom?.to ?? c.zoom.to }, out: string[] = [];
  if (l.type === "split") out.push(`split with ${c.secondary?.mediaId ?? "itself"}`);
  if (l.type === "pip") out.push(c.secondary?.mediaId ? `${c.secondary.mediaId} inset over ${c.mediaId}` : "pip");
  if (l.type === "fit") out.push("fit");
  if (l.type === "fill" && l.focus !== "auto") out.push(`focus ${l.focus.x},${l.focus.y}`);
  if (z && z.from !== z.to) out.push(`zoom ${z.from}-${z.to}`); else if (z && z.from > 1.13) out.push(`zoom ${z.from}`);
  if (c.trackVolumes) out.push(`game at ${Object.values(c.trackVolumes)[0]}`);
  if (c.speed !== 1) out.push(`${c.speed}x`);
  if (c.transitionIn) out.push(`${c.transitionIn.type} in`);
  return out.length ? ` [${out.join(", ")}]` : "";
}
/** One line per clip, with output times, source and words. Long edits get shortened text. */
export function describe(ctx: Context, t: Timeline): string {
  const spans = clipSpans(t), words = outputWords(t, ctx.transcripts), total = outputDuration(t), long = words.length > 700;
  const rows: { id: string; from: number; to: number; pieces: number }[] = [];
  spans.forEach((s, i) => { const id = group(s.clip.id), last = rows.at(-1); if (last && group(spans[i - 1]!.clip.id) === id) { last.to = i; last.pieces++; } else rows.push({ id, from: i, to: i, pieces: 1 }); });
  // Shown as the captions will spell it.
  const spoken = (ws: OutputWord[]) => ws.map((w) => t.captions.corrections[`${w.mediaId}:${w.id}`] ?? w.text).filter(Boolean).join(" ");
  const lines = rows.map((r) => {
    const a = spans[r.from]!, b = spans[r.to]!, ids = new Set(spans.slice(r.from, r.to + 1).map((s) => s.clip.id)), said = words.filter((w) => ids.has(w.clipId));
    const src = said[0]?.mediaId ?? a.clip.mediaId;
    const from = said[0] ? `${said[0].id}-${said.at(-1)!.id}` : `${sec(a.clip.in)}-${sec(b.clip.out)}s`;
    return `${r.id} ${sec(a.start)}-${sec(b.end)} ${src} ${from}${r.pieces > 1 ? ` (${r.pieces} pieces)` : ""}${look(a.clip, b.clip)}${said.length ? ` "${long ? cut(spoken(said), 140) : spoken(said)}"` : ""}`;
  });
  const name = (id: string) => oneLine(ctx.project.media.find((m) => m.id === id)?.name ?? id, 40);
  const extra = (x: { id: string; at: Anchor }, what: string, length?: number) => { const at = resolveAnchor(t, x.at, ctx.transcripts); return `${x.id} ${at === undefined ? "nowhere" : `${sec(at)}${length === undefined ? "" : `-${sec(at + length)}`}`} ${what} (at ${place(x.at)})`; };
  const more = [
    ...t.overlays.map((o) => extra(o, o.type === "scene" ? `scene ${o.scene} ${cut(JSON.stringify(o.props), 200)}` : `${o.mediaId} ${name(o.mediaId)}${o.rect ? " in a box" : ""}`, o.duration)),
    ...t.audio.music.map((m) => extra(m, `music ${m.mediaId} ${name(m.mediaId)}, volume ${m.volume}`)),
    ...t.audio.sfx.map((s) => extra(s, `sfx ${s.sound}`)),
  ];
  const c = t.captions;
  return [
    `${sec(total)}s, ${plural(rows.length, "clip")}${spans.length > rows.length ? ` in ${spans.length} pieces` : ""}, ${t.format.id ?? "custom"} ${t.format.width}x${t.format.height}, style ${t.style}, captions ${c.enabled ? `${c.preset} ${c.position}` : "off"}`,
    material("footage", lines), ...(more.length ? [more.join("\n")] : []),
  ].join("\n");
}

const spokenIn = (words: OutputWord[], tr: Map<string, Transcript>) => {
  const heard = new Map<string, { group?: string; media: string; phrase: string; part: number }>();
  const by = Map.groupBy(words, (w) => w.mediaId);
  for (const [media, ws] of by) { const have = new Set(ws.map((w) => w.id)); for (const p of tr.get(media)?.phrases ?? []) { const n = p.wordIds.filter((id) => have.has(id)).length; if (n) heard.set(`${media}:${p.id}`, { group: p.takeGroup, media, phrase: p.id, part: n / p.wordIds.length }); } }
  return [...heard.values()];
};

const COMMON = new Set("a an the and or but so if then than that this these those there here it its is am are was were be been do does did have has had will would can could should i you he she we they me him her us them my your his our their to of in on at by for with from as into about up out over just really very like well okay not no yes all some any one what which who how when where why because going go get got want gonna know mean think thing things also even".split(" "));
/** Lines that say much the same in other words, or split over two phrases, which take grouping can miss. */
function alike(words: OutputWord[], tr: Map<string, Transcript>): string[] {
  const phraseOf = new Map([...tr].flatMap(([m, t]) => t.phrases.flatMap((p) => p.wordIds.map((w) => [`${m}:${w}`, p.id] as const))));
  const lines: { id: string; keys: Set<string>; words: Set<string> }[] = [];
  let last = "";
  for (const w of words) {
    const id = phraseOf.get(`${w.mediaId}:${w.id}`), key = `${w.mediaId}:${id} ${w.clipId.replace(/_\d+$/, "")}`;
    if (!id) continue;
    if (key !== last) { lines.push({ id, keys: new Set(), words: new Set() }); last = key; }
    const line = lines.at(-1)!, plain = w.text.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}']+/gu, "").replace(/'s$/, "");
    line.words.add(`${w.mediaId}:${w.id}`);
    if (plain && !COMMON.has(plain)) line.keys.add(plain);
  }
  const out: string[] = [];
  const units = [...lines.map((l, i) => ({ ...l, from: i, to: i })), ...lines.slice(1).map((b, i) => { const a = lines[i]!; return { id: `${a.id}-${b.id}`, keys: new Set([...a.keys, ...b.keys]), words: new Set([...a.words, ...b.words]), from: i, to: i + 1 }; })];
  const hit = new Set<number>();
  for (const a of units) for (const b of units) {
    if (b.from <= a.to || a.from === a.to && hit.has(a.from) || a.from !== a.to && b.from !== b.to) continue;
    const shared = [...a.keys].filter((k) => b.keys.has(k)).length, least = Math.min(a.keys.size, b.keys.size);
    if (shared < 3 || shared / least < 0.7 || hit.has(a.to) || hit.has(b.from) || [...a.words].some((w) => b.words.has(w))) continue;
    hit.add(a.from).add(a.to).add(b.from).add(b.to);
    out.push(`${a.id} and ${b.id}`);
  }
  return out;
}

/** What a careful editor would question. Short, most serious first. */
export async function review(ctx: Context, t: Timeline, info?: FormatInfo): Promise<string[]> {
  const out: string[] = [], total = outputDuration(t), words = outputWords(t, ctx.transcripts), spans = clipSpans(t);
  if (info && total > info.duration.max + 0.5) out.push(`${sec(total)}s is over the ${info.duration.max}s limit of "${info.id}". Cut ${sec(total - info.duration.max)}s.`);
  if (info && total < info.duration.min) out.push(`${sec(total)}s is under the usual ${info.duration.min}s minimum of "${info.id}".`);
  const takes = Map.groupBy(spokenIn(words, ctx.transcripts).filter((p) => p.group && p.part > 0.5), (p) => `${p.media} ${p.group}`);
  for (const [key, ps] of takes) if (ps.length > 1) out.push(`${ps.map((p) => p.phrase).join(" and ")} are takes of the same line (${key}). Keep one, unless the repeat is meant.`);
  const known = new Set([...takes.values()].flatMap((ps) => (ps.length > 1 ? ps.map((p) => p.phrase) : [])));
  const close = alike(words, ctx.transcripts).filter((x) => !x.split(/ and |-/).every((id) => known.has(id)));
  if (close.length) out.push(`${close.slice(0, 5).join("; ")} say much the same. If they are attempts at one line, keep one.`);
  const seen = new Set<string>(), twice = words.filter((w) => { const k = `${w.mediaId}:${w.id}`; if (seen.has(k)) return true; seen.add(k); return false; });
  if (twice.length > 2) out.push(`The same footage plays twice: ${twice[0]!.id} to ${twice.at(-1)!.id}. Fine for a teaser, otherwise remove one.`);
  const clipped = spans.flatMap((s) => (ctx.transcripts.get(s.clip.mediaId)?.words ?? []).filter((w) => s.clip.volume > 0 && [s.clip.in, s.clip.out].some((x) => x > w.start + 0.06 && x < w.end - 0.06)).map((w) => `${w.id} "${w.text}" at the edge of ${s.clip.id}`));
  if (clipped.length) out.push(`Cut through a word: ${clipped.slice(0, 5).join(", ")}. Use word ids, or trim.`);
  const placed: { id: string; start: number; end: number; layer: number }[] = [];
  for (const o of t.overlays) {
    const at = resolveAnchor(t, o.at, ctx.transcripts);
    if (at === undefined || at >= total) { out.push(`${o.id} will not be seen: its place is not in the edit.`); continue; }
    if (o.type === "scene") { placed.push({ id: o.id, start: at, end: at + o.duration, layer: o.layer }); if (at + o.duration > total + 0.1) out.push(`${o.id} runs past the end by ${sec(at + o.duration - total)}s.`); }
  }
  placed.sort((a, b) => a.start - b.start).forEach((a, i) => { const b = placed[i + 1]; if (b && b.start < a.end - 0.05) out.push(`${a.id} and ${b.id} are on screen together from ${sec(b.start)}s. Check that they do not cover each other.`); });
  if (t.captions.enabled) {
    if (!words.length) out.push("No captions: nothing in the clips has a transcript.");
    const fixed = t.captions.corrections, unsure = words.filter((w) => (w.confidence ?? 1) < 0.5 && !w.filler && fixed[`${w.mediaId}:${w.id}`] === undefined);
    if (unsure.length) out.push(`Captions may be misheard at: ${unsure.slice(0, 10).map((w) => `${w.id} "${w.text}"`).join(", ")}${unsure.length > 10 ? ` and ${unsure.length - 10} more` : ""}. Correct wrong ones with captions.fix.`);
  }
  const short = !info || info.duration.max <= 180;
  if (words.length && short && words[0]!.start > 0.6) out.push(`Nothing is said for the first ${sec(words[0]!.start)}s. Open on a word or on action.`);
  // Anything that changes the picture counts: a cut, or a graphic coming in.
  const changes = [0, ...spans.slice(1).map((s) => s.start), ...t.overlays.map((o) => resolveAnchor(t, o.at, ctx.transcripts) ?? 0), total].sort((a, b) => a - b), limit = short ? 6 : 20;
  const still = changes.slice(1).map((x, i) => ({ from: changes[i]!, length: x - changes[i]! })).filter((x) => x.length > limit).sort((a, b) => b.length - a.length);
  if (still.length) out.push(`Nothing changes on screen for ${still.slice(0, 3).map((x) => `${sec(x.length)}s from ${sec(x.from)}`).join(", ")}. Consider a zoom, b-roll or a graphic there.`);
  const credit = await credits(ctx.project.id, t).catch(() => undefined);
  if (credit?.unlicensed.length) out.push(`No known permission to publish: ${credit.unlicensed.map((c) => c.mediaId).join(", ")}. Tell the user before they post.`);
  if (credit?.required.length) out.push(`These need a credit in the post, so give the user this text:\n${material("licences", [oneLine(credit.text, 1500)])}`);
  for (const id of new Set(t.overlays.flatMap((o) => (o.type === "scene" ? [o.scene] : [])))) await loadScene(id).catch((e: Error) => out.push(e.message));
  return out;
}
