/** Reads an edit back to the caller, and points out likely mistakes. */
import type { Anchor, Clip, Timeline, Transcript } from "../core/schema.ts";
import { hideIn } from "../core/masks.ts";
import { clipSpans, ENDS_SENTENCE, outputDuration, outputWords, resolveAnchor } from "../core/time.ts";
import type { OutputWord } from "../core/time.ts";
import { credits } from "../media/credits.ts";
import type { FormatInfo } from "../scenes/library.ts";
import { loadScene } from "../scenes/library.ts";
import { inCorner, voiceOf } from "./build.ts";
import { showRepair } from "./repair.ts";
import { loudMusic } from "./loudness.ts";
import type { Context } from "./build.ts";
import { bit, cut, material, oneLine, plural, sec } from "./text.ts";

const group = (id: string) => id.replace(/_\d+$/, "");
const place = (a: Anchor) => "t" in a ? `${sec(a.t)}s` : "clip" in a ? `${a.clip}${a.offset ? `${a.offset > 0 ? "+" : ""}${+a.offset.toFixed(2)}` : ""}` : `${a.mediaId}:${a.word}${a.offset ? `${a.offset > 0 ? "+" : ""}${+a.offset.toFixed(2)}` : ""}`;
function look(c: Clip, last: Clip, sound: boolean): string {
  const l = c.layout, z = c.zoom && { from: c.zoom.from, to: last.zoom?.to ?? c.zoom.to }, out: string[] = [];
  if (l.type === "split") out.push(`split with ${c.secondary?.mediaId ?? "itself"}`);
  if (inCorner(l)) out.push(`corner circle over ${c.mediaId}`); else if (l.type === "pip") out.push(c.secondary?.mediaId ? `${c.secondary.mediaId} inset over ${c.mediaId}` : "pip");
  if (l.type === "fit") out.push(!l.amount ? "fit" : l.amount === 0.5 ? "medium" : `fit amount ${l.amount}`);
  if (l.type === "fit" && l.background === "style") out.push("on the style's backdrop");
  if (l.type !== "split" && l.type !== "pip" && c.secondary?.mediaId) out.push(`over ${c.secondary.mediaId}`);
  if ((l.type === "fill" || l.type === "fit") && l.focus !== "auto") out.push(`focus ${l.focus.x},${l.focus.y}`);
  if (z && z.from !== z.to) out.push(`zoom ${z.from}-${z.to}`); else if (z && z.from > 1.13) out.push(`zoom ${z.from}`);
  if (c.trackVolumes) out.push(`game at ${Object.values(c.trackVolumes)[0]}`);
  if (c.freeze) out.push("frozen, silent");
  out.push(...showRepair(c, sound));
  if (c.hits?.length && !c.freeze) out.push(`hits at ${c.hits.map((h) => `${+h.at.toFixed(3)}${h.strong ? " strong" : ""}${h.ramp ? " ramp" : ""}${h.user ? " by the user" : ""}`).join(", ")}`);
  if (c.speed !== 1) out.push(`${+c.speed.toFixed(2)}x${last.speed !== c.speed ? ` to ${+last.speed.toFixed(2)}x` : ""}`);
  if (c.transitionIn) out.push(`${c.transitionIn.type} in`);
  return out.length ? ` [${out.join(", ")}]` : "";
}
/** One line per clip, with output times, source and words. Long edits get shortened text. */
export function describe(ctx: Context, t: Timeline): string {
  const spans = clipSpans(t), words = outputWords(t, ctx.transcripts), total = outputDuration(t), long = words.length > 700;
  const rows: { id: string; from: number; to: number; pieces: number }[] = [];
  spans.forEach((s, i) => { const id = group(s.clip.id), last = rows.at(-1); if (last && group(spans[i - 1]!.clip.id) === id) { last.to = i; last.pieces++; } else rows.push({ id, from: i, to: i, pieces: 1 }); });
  // A clip whose pieces were pulled apart is named by piece, so that every line has its own name.
  const parts = Map.groupBy(rows, (r) => r.id);
  for (const r of rows) if (parts.get(r.id)!.length > 1) r.id = r.from === r.to ? spans[r.from]!.clip.id : `${spans[r.from]!.clip.id} to ${spans[r.to]!.clip.id}`;
  const heard = Map.groupBy(words, (w) => w.clipId);
  // Shown as the captions will spell it.
  const spoken = (ws: OutputWord[]) => oneLine(ws.map((w) => t.captions.corrections[`${w.mediaId}:${w.id}`] ?? w.text).filter(Boolean).join(" "), Infinity);
  const lines = rows.map((r) => {
    const a = spans[r.from]!, b = spans[r.to]!, said = [...new Set(spans.slice(r.from, r.to + 1).map((s) => s.clip.id))].flatMap((id) => heard.get(id) ?? []);
    const src = said[0]?.mediaId ?? a.clip.mediaId;
    const from = said[0] ? `${said[0].id}-${said.at(-1)!.id}` : `${sec(a.clip.in)}-${sec(b.clip.out)}s`;
    return `${r.id} ${sec(a.start)}-${sec(b.end)} ${src} ${from}${r.pieces > 1 ? ` (${r.pieces} pieces)` : ""}${look(a.clip, b.clip, ctx.project.media.find((m) => m.id === a.clip.mediaId)?.kind === "audio")}${said.length ? ` "${long ? cut(spoken(said), 140) : spoken(said)}"` : ""}`;
  });
  const name = (id: string) => oneLine(ctx.project.media.find((m) => m.id === id)?.name ?? id, 40);
  const extra = (x: { id: string; at: Anchor }, what: string, length?: number) => { const at = resolveAnchor(t, x.at, ctx.transcripts); return `${x.id} ${at === undefined ? "nowhere" : `${sec(at)}${length === undefined ? "" : `-${sec(at + length)}`}`} ${what} (at ${place(x.at)})`; };
  const more = [
    ...t.overlays.map((o) => extra(o, o.type === "scene" ? `scene ${o.scene} ${cut(JSON.stringify(o.props), 200)}${o.volume === undefined ? "" : `, volume ${o.volume}`}` : `${o.mediaId} ${name(o.mediaId)}${o.rect ? " in a box" : ""}`, o.duration) + (o.behind ? " behind the person" : "")),
    ...t.audio.music.map((m) => extra(m, `music ${m.mediaId} ${name(m.mediaId)}, volume ${m.volume}`)),
    ...t.audio.sfx.map((s) => extra(s, `sfx ${s.sound}`)),
    ...(t.audio.masks?.length ? [`Masked words: ${t.audio.masks.map((m) => `${m.mediaId}:${m.word} ${m.sound}`).join(", ")}`] : []),
    ...(t.audio.hidden?.length ? [`Hidden wherever it is said or shown: ${t.audio.hidden.map((h) => `"${h.text}"${h.kept ? ` except ${h.kept.join(", ")}` : ""}`).join(", ")}`] : []),
  ];
  const c = t.captions;
  return [
    `${sec(total)}s, ${plural(rows.length, "clip")}${spans.length > rows.length ? ` in ${spans.length} pieces` : ""}, ${t.format.id ?? "custom"} ${t.format.width}x${t.format.height}, style ${t.style}, captions ${c.enabled ? `${c.preset} ${c.position}` : "off"}`,
    material("edit", [...lines, ...more.map((l) => oneLine(l, 400))]),
  ].join("\n");
}

const spokenIn = (words: OutputWord[], tr: Map<string, Transcript>) => {
  const heard = new Map<string, { group?: string; media: string; phrase: string; part: number }>();
  const by = Map.groupBy(words, (w) => w.mediaId);
  for (const [media, ws] of by) { const have = new Set(ws.map((w) => w.id)); for (const p of tr.get(media)?.phrases ?? []) { const n = p.wordIds.filter((id) => have.has(id)).length; if (n) heard.set(`${media}:${p.id}`, { group: p.takeGroup, media, phrase: p.id, part: n / p.wordIds.length }); } }
  return [...heard.values()];
};

/** Tags of scenes that go with a picture and are not one themselves. */
const SMALL = new Set(["lower-third", "label", "callout", "annotation", "caption", "follow", "subscribe"]);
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
  const hit = new Set<number>(), using = new Map<string, number[]>();
  units.forEach((u, i) => { for (const k of u.keys) { const at = using.get(k); if (at) at.push(i); else using.set(k, [i]); } });
  for (const a of units) {
    // Only lines sharing words are compared: trying every pair takes too long in a long video.
    const count = new Map<number, number>();
    for (const k of a.keys) for (const i of using.get(k)!) count.set(i, (count.get(i) ?? 0) + 1);
    for (const [i, shared] of [...count].filter(([, n]) => n >= 3).sort(([x], [y]) => x - y)) {
    const b = units[i]!, least = Math.min(a.keys.size, b.keys.size);
    if (b.from <= a.to || a.from === a.to && hit.has(a.from) || a.from !== a.to && b.from !== b.to) continue;
    if (shared / least < 0.7 || hit.has(a.to) || hit.has(b.from) || [...a.words].some((w) => b.words.has(w))) continue;
    hit.add(a.from).add(a.to).add(b.from).add(b.to);
    out.push(`${bit(a.id)} and ${bit(b.id)}`);
    }
  }
  return out;
}

/** What a careful editor would question. Short, most serious first. */
/** Words as this edit writes them: with its corrections, and without what is hidden in it. */
const shown = (t: Timeline, ws: { mediaId: string; id: string; text: string }[]) => oneLine(hideIn(ws.map((w) => t.captions.corrections[`${w.mediaId}:${w.id}`] ?? w.text).filter(Boolean).join(" "), t.audio.hidden), 120);
/** Seconds without a word after which a speaker has at least taken a breath. */
const BREATH = 0.3;
/** Places where the edit leaves or enters a speaker in the middle of a sentence and goes on somewhere else. */
export function brokenSentences(t: Timeline, words: OutputWord[], transcripts: Context["transcripts"]): string[] {
  const at = new Map([...transcripts].map(([id, t]) => [id, new Map(t.words.map((w, i) => [w.id, i]))])), stops: string[] = [], starts: string[] = [];
  const source = (w: OutputWord) => { const ws = transcripts.get(w.mediaId)?.words ?? [], i = at.get(w.mediaId)?.get(w.id) ?? -1; return { ws, i }; };
  const some = (mediaId: string, ws: { id: string; text: string }[]) => shown(t, ws.map((w) => ({ ...w, mediaId })));
  // Without signs in the transcript nobody can tell where a sentence ends.
  const written = new Map([...transcripts].map(([id, x]) => [id, x.words.filter((w) => ENDS_SENTENCE.test(w.text)).length * 40 >= x.words.length]));
  for (let k = -1; k < words.length; k++) {
    const a = words[k], b = words[k + 1];
    if (a && b && a.clipId === b.clipId) continue;
    // Fillers and a repeated word may be left out in between.
    if (a && b && a.mediaId === b.mediaId) { const d = source(b).i - source(a).i; if (d > 0 && d <= 4) continue; }
    if (a && written.get(a.mediaId)) {
      const { ws, i } = source(a), next = ws[i + 1];
      if (i >= 0 && next && !next.filler && !ENDS_SENTENCE.test(ws[i]!.text) && next.start - ws[i]!.end < BREATH) stops.push(`${bit(a.clipId)} after ${bit(a.id)} "${some(a.mediaId, ws.slice(Math.max(0, i - 2), i + 1))}", which goes on "${some(a.mediaId, ws.slice(i + 1, i + 5))}"`);
    }
    if (b && written.get(b.mediaId)) {
      const { ws, i } = source(b), before = ws[i - 1];
      // Leaving out the "And" or "But" that opens a sentence is good editing.
      const joint = before && /^(and|but|so|then|well|now|because|or)[,]?$/i.test(before.text) && (i < 2 || ENDS_SENTENCE.test(ws[i - 2]!.text));
      if (i > 0 && before && !before.filler && !joint && !ENDS_SENTENCE.test(before.text) && ws[i]!.start - before.end < BREATH) starts.push(`${bit(b.clipId)} at ${bit(b.id)} "${some(b.mediaId, ws.slice(i, i + 3))}", after "${some(b.mediaId, ws.slice(Math.max(0, i - 3), i))}"`);
    }
  }
  return [
    ...(stops.length ? [`Speech stops in the middle of a sentence: ${stops.slice(0, 4).join("; ")}. The voice does not come down there, so it sounds cut off. Take the whole sentence, end at an earlier one, or leave the line out.`] : []),
    ...(starts.length ? [`Speech starts in the middle of a sentence: ${starts.slice(0, 4).join("; ")}. Start with the sentence, unless the rest stands alone.`] : []),
  ];
}

export async function review(ctx: Context, t: Timeline, info?: FormatInfo): Promise<string[]> {
  const out: string[] = [], total = outputDuration(t), words = outputWords(t, ctx.transcripts), spans = clipSpans(t), used = new Set(t.main.map((c) => voiceOf(c).mediaId));
  for (const id of ctx.outdated ?? []) if (used.has(id)) out.push(`The file of ${id} changed after it was transcribed, so words, captions and cuts may no longer match it. Look at the clips, tell the user, and use import_media on the file to transcribe it again.`);
  const past = [...new Set(spans.flatMap((s) => { const v = voiceOf(s.clip), m = ctx.project.media.find((x) => x.id === v.mediaId); return m && !s.clip.freeze && m.kind !== "image" && v.out > m.duration + 0.1 ? [`${s.clip.id} uses ${m.id} up to ${sec(v.out)}s, but it is only ${sec(m.duration)}s long`] : []; }))];
  if (past.length) out.push(`Clips run past the end of their file: ${past.slice(0, 5).join("; ")}. Replace or trim them.`);
  if (info && total > info.duration.max + 0.5) out.push(`${sec(total)}s is over the ${info.duration.max}s limit of "${info.id}". Cut ${sec(total - info.duration.max)}s.`);
  if (info && total < info.duration.min) out.push(`${sec(total)}s is under the usual ${info.duration.min}s minimum of "${info.id}".`);
  const takes = Map.groupBy(spokenIn(words, ctx.transcripts).filter((p) => p.group && p.part > 0.5), (p) => `${p.media} ${p.group}`);
  for (const [key, ps] of takes) if (ps.length > 1) out.push(`${ps.map((p) => bit(p.phrase)).join(" and ")} are takes of the same line (${key.split(" ").map(bit).join(" ")}). Keep one, unless the repeat is meant.`);
  const known = new Set([...takes.values()].flatMap((ps) => (ps.length > 1 ? ps.map((p) => p.phrase) : [])));
  const close = alike(words, ctx.transcripts).filter((x) => !x.split(/ and |-/).every((id) => known.has(id)));
  if (close.length) out.push(`${close.slice(0, 5).join("; ")} say much the same. If they are attempts at one line, keep one.`);
  const seen = new Set<string>(), twice = words.filter((w) => { const k = `${w.mediaId}:${w.id}`; if (seen.has(k)) return true; seen.add(k); return false; });
  if (twice.length > 2) out.push(`The same footage plays twice: ${bit(twice[0]!.id)} to ${bit(twice.at(-1)!.id)}. Fine for a teaser, otherwise remove one.`);
  // Ordered by start, so the words around a cut are found without reading all of them.
  const around = (id: string, x: number) => { const ws = ctx.transcripts.get(id)?.words ?? []; let a = 0, b = ws.length; while (a < b) { const m = (a + b) >> 1; if (ws[m]!.start < x) a = m + 1; else b = m; } return ws.slice(Math.max(0, a - 3), a); };
  const clipped = spans.flatMap((s) => { if (s.clip.freeze) return []; const v = voiceOf(s.clip); return [v.in, v.out].flatMap((x) => around(v.mediaId, x).filter((w) => x > w.start + 0.06 && x < w.end - 0.06).map((w) => `${bit(w.id)} "${shown(t, [{ ...w, mediaId: v.mediaId }])}" at the edge of ${s.clip.id}`)); });
  if (clipped.length) out.push(`Cut through a word: ${clipped.slice(0, 5).join(", ")}. Use word ids, or trim.`);
  out.push(...brokenSentences(t, words, ctx.transcripts));
  // A narration without footage of its own shows only the style's background, unless graphics take the place of a picture.
  const small = new Set((await Promise.all([...new Set(t.overlays.flatMap((o) => (o.type === "scene" ? [o.scene] : [])))].map(async (id) => ((await loadScene(id).catch(() => undefined))?.tags.some((x) => SMALL.has(x)) ? [id] : [])))).flat());
  const full = t.overlays.flatMap((o) => { const at = (o.type === "media" ? !o.rect : !small.has(o.scene)) ? resolveAnchor(t, o.at, ctx.transcripts) : undefined; return at === undefined ? [] : [{ from: at, to: at + o.duration }]; }).sort((a, b) => a.from - b.from);
  const beats = Map.groupBy(spans.filter((s) => ctx.project.media.find((m) => m.id === s.clip.mediaId)?.kind === "audio" && !s.clip.secondary?.mediaId), (s) => group(s.clip.id));
  const bare = [...beats].filter(([, ss]) => {
    let seen = 0;
    for (const s of ss) { let x = s.start; for (const o of full) { const from = Math.max(x, o.from), to = Math.min(s.end, o.to); if (to > from) { seen += to - from; x = to; } } }
    const length = ss.reduce((n, s) => n + s.end - s.start, 0);
    return seen < 0.6 * length && length - seen > 0.3;
  }).map(([id, ss]) => { const said = words.filter((w) => ss.some((s) => s.clip.id === w.clipId)); return `${id}${said.length ? ` "${cut(oneLine(said.map((w) => w.text).join(" ")), 60)}"` : ""}`; });
  if (bare.length) out.push(`${plural(bare.length, "beat")} without a picture, only the background is seen:\n${material("edit", [...bare.slice(0, 12), ...(bare.length > 12 ? [`and ${bare.length - 12} more`] : [])])}\nShow what is said there: give the clip second with a scene or media, or cover it with overlays.`);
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
    if (unsure.length) out.push(`Captions may be misheard at: ${unsure.slice(0, 10).map((w) => `${bit(w.id)} "${bit(w.text)}"`).join(", ")}${unsure.length > 10 ? ` and ${unsure.length - 10} more` : ""}. Correct wrong ones with captions.fix.`);
  }
  const short = !info || info.duration.max <= 180;
  if (words.length && short && words[0]!.start > 0.6) out.push(`Nothing is said for the first ${sec(words[0]!.start)}s. Open on a word or on action.`);
  // Anything that changes the picture counts: a cut, or a graphic coming in.
  // A 3D scene cuts to another view of its own every two seconds. Shorts told with scenes need the most change.
  const views = (await Promise.all(t.overlays.map(async (o) => { const at = o.type === "scene" ? resolveAnchor(t, o.at, ctx.transcripts) : undefined; return at !== undefined && o.type === "scene" && (await loadScene(o.scene).catch(() => undefined))?.stage ? Array.from({ length: Math.floor(o.duration / 2) }, (_, i) => at + i * 2) : []; }))).flat();
  const narrated = beats.size > spans.length / 2;
  const changes = [0, ...views, ...spans.slice(1).map((s) => s.start), ...t.overlays.map((o) => resolveAnchor(t, o.at, ctx.transcripts) ?? 0), total].sort((a, b) => a - b), limit = short ? narrated ? 4 : 6 : 20;
  const still = changes.slice(1).map((x, i) => ({ from: changes[i]!, length: x - changes[i]! })).filter((x) => x.length > limit).sort((a, b) => b.length - a.length);
  if (still.length) out.push(`Nothing changes on screen for ${still.slice(0, 3).map((x) => `${sec(x.length)}s from ${sec(x.from)}`).join(", ")}. Consider a zoom, b-roll or a graphic there.`);
  out.push(...await loudMusic(ctx.project, t, words, ctx.transcripts));
  const credit = await credits(ctx.project.id, t).catch(() => undefined);
  if (credit?.unlicensed.length) out.push(`No known permission to publish: ${credit.unlicensed.map((c) => c.mediaId).join(", ")}. Tell the user before they post.`);
  if (credit?.required.length) out.push(`These need a credit in the post, so give the user this text:\n${material("licences", credit.text.split("\n").map((l) => oneLine(l, 500)))}`);
  for (const id of new Set(t.overlays.flatMap((o) => (o.type === "scene" ? [o.scene] : [])))) await loadScene(id).catch((e: Error) => out.push(oneLine(e.message, 300)));
  return out;
}
