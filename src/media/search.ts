import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readJson, writeJson } from "../core/store.ts";
import { HttpError } from "./net.ts";
import { cacheDir, hash, inPairs, loadPreview } from "./preview.ts";
import { SOURCES, openverseKeys } from "./sources.ts";
import type { SourceQuery } from "./sources.ts";
import { coverage, terms } from "./text.ts";
import type { Item, Orientation, SearchOptions, SearchResponse, SourceName, StockKind, StockResult } from "./types.ts";

const DAY = 86_400_000;
const Cached = z.object({ at: z.number(), items: z.array(z.custom<Item>((x) => typeof x === "object" && x !== null)) });
const fresh = async (name: string) => {
  const c = await readJson(join(cacheDir(), `${name}.json`), Cached).catch(() => undefined); // a damaged cache is an empty one
  return c && Date.now() - c.at < DAY ? c.items : undefined;
};
const keep = (name: string, items: Item[]) => writeJson(join(cacheDir(), `${name}.json`), { at: Date.now(), items });
async function prune() {
  for (const f of await readdir(cacheDir()).catch(() => [])) {
    const file = join(cacheDir(), f), age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > DAY) await rm(file, { force: true });
  }
}

/** Results of sources that forbid storing answers live only here. */
const inMemory = new Map<string, { at: number; item: Item }>();
export const refOf = (i: Pick<Item, "source" | "id">) => `${i.source}:${i.id}`;
export async function findItem(ref: string): Promise<Item> {
  const m = inMemory.get(ref), item = m && Date.now() - m.at < DAY ? m.item : (await fresh(`item-${hash(ref)}`))?.[0];
  if (!item) throw new Error(`"${ref}" is not a recent search result. Search again and use a ref from the new results.`);
  return item;
}

export const isSound = (k: StockKind) => k === "music" || k === "sound";
export const shape = (w: number, h: number): Orientation => (w / h > 1.1 ? "landscape" : w / h < 0.9 ? "portrait" : "square");
const TARGETS = { portrait: { width: 1080, height: 1920 }, landscape: { width: 1920, height: 1080 }, square: { width: 1080, height: 1080 } };
/** How much a picture must be enlarged to fill the target. */
export const enlargement = (i: { width: number; height: number }, t: { width: number; height: number }) => Math.max(t.width / i.width, t.height / i.height);

function score(i: Item, index: number, wanted: string[], orientation?: Orientation) {
  const title = coverage(wanted, i.title), all = i.fit ?? coverage(wanted, `${i.title} ${i.tags}`);
  // Nobody sees it, and moods are often named only in text the source keeps to itself, so its own order counts most.
  if (isSound(i.kind)) return 0.5 / (1 + index / 10) + 0.2 * all + 0.1 * title + 0.15 * (i.quality ?? 0) - ((i.duration ?? 0) > 600 ? 0.2 : 0) - (i.creditRequired ? 0.05 : 0) - (/\bSA\b/.test(i.license) ? 0.1 : 0);
  // These two match any mention anywhere in a file's page, so unrelated results are common.
  if ((i.source === "wikimedia" || i.source === "openverse") && all < 1 && (title === 0 || all < 0.5)) return undefined;
  const target = TARGETS[orientation ?? shape(i.width, i.height)], ratio = i.width / i.height;
  const soft = i.kind === "image" || i.kind === "video" ? Math.min(1, Math.max(0, enlargement(i, target) - 1)) : 0;
  return 0.3 * title + 0.25 * all + 0.25 / (1 + index / 10) + 0.12 * (i.quality ?? 0.5) - 0.2 * soft
    - (orientation && shape(i.width, i.height) !== orientation ? 0.25 : 0) - (ratio > 2.2 || ratio < 0.4 ? 0.12 : 0)
    - (i.creditRequired ? 0.02 : 0) - (/\bSA\b/.test(i.license) ? 0.03 : 0) - ((i.duration ?? 0) > 180 ? 0.1 : 0);
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}]+/gu, " ").trim();
/** Best first, without the same picture twice or one author's series filling the list, and with every requested kind represented. */
export function rank(lists: Item[][], query: string, o: Pick<SearchOptions, "orientation" | "minDuration"> & { limit: number }): StockResult[] {
  const wanted = terms(query), original = lists.some((l) => l.some((i) => i.source === "incompetech"));
  // Copies of his tracks elsewhere lack the mood, the tempo and his wording of the credit.
  const copy = (i: Item) => original && i.source !== "incompetech" && isSound(i.kind) && /kevin macleod|incompetech/i.test(`${i.author} ${i.title} ${i.tags}`);
  const scored = lists.flatMap((list) => list.filter((i) => !copy(i)).map((item, i) => ({ item, s: score(item, i, wanted, o.orientation) })))
    .filter((x): x is { item: Item; s: number } => x.s !== undefined && (!["video", "music"].includes(x.item.kind) || (x.item.duration ?? 0) >= (o.minDuration ?? 0)))
    .sort((a, b) => b.s - a.s);
  const seen = new Set<string>(), authors = new Map<string, number>(), byKind = new Map<StockKind, Item[]>(), more: Item[] = [];
  for (const { item } of scored) {
    const by = item.author ? plain(item.author) : "", keys = [refOf(item), item.pageUrl.toLowerCase().replace(/^https?:|\/$/g, ""), `${isSound(item.kind) ? item.title.toLowerCase().replace(/ *\(isrc \w+\)/, "") : plain(item.title)}|${by || `${item.width}x${item.height}`}`];
    if (keys.some((k) => seen.has(k))) continue;
    if ((by && (authors.get(by) ?? 0) >= (item.source === "incompetech" ? Math.max(5, Math.ceil(o.limit * 0.6)) : 3))) { if (item.source === "incompetech") more.push(item); continue; }
    keys.forEach((k) => seen.add(k));
    if (by) authors.set(by, (authors.get(by) ?? 0) + 1);
    byKind.set(item.kind, [...(byKind.get(item.kind) ?? []), item]);
  }
  // One composer may fill the list when nobody else has enough.
  if (more.length) byKind.set("music", [...byKind.get("music") ?? [], ...more]);
  const queues = [...byKind.values()], out: Item[] = [];
  while (out.length < o.limit && queues.some((q) => q.length)) for (const q of queues) { const next = q.shift(); if (next && out.length < o.limit) out.push(next); }
  return out.map(({ variants: _v, tags: _t, quality: _q, fit: _f, ...item }) => {
    if (isSound(item.kind)) return { ref: refOf(item), ...item, fits: true };
    const large = Math.max(1, enlargement(item, TARGETS[o.orientation ?? shape(item.width, item.height)]));
    const notes = [...(item.notes ?? []), ...((item.kind === "image" || item.kind === "video") && large > 1.5 ? [`Low resolution: enlarged ${large.toFixed(1)}x to fill a 1080p frame.`] : [])];
    return { ref: refOf(item), ...item, fits: !o.orientation || shape(item.width, item.height) === o.orientation, ...(notes.length && { notes }) };
  });
}

/** Sources that asked us to wait, and our own count against Wikimedia's limit of 10 requests a minute (two per search). */
const waitUntil = new Map<SourceName, number>();
let commonsCalls: number[] = [];
/** For tests only: not exported from the module index. */
export const forgetLimits = () => { waitUntil.clear(); commonsCalls = []; };

async function ask(name: SourceName, q: SourceQuery, key: string) {
  const s = SOURCES[name], id = `q-${hash(JSON.stringify([name, q.kind, terms(q.query), q.orientation, ...(name === "incompetech" ? [q.minDuration] : [])]))}`;
  const known = s.cache ? await fresh(id) : undefined;
  if (known) return { items: known };
  const now = Date.now(), wait = (waitUntil.get(name) ?? 0) - now;
  if (wait > 0) throw new Error(`it asked for a pause; try again in ${Math.ceil(wait / 1000)}s`);
  if (name === "wikimedia") {
    commonsCalls = commonsCalls.filter((t) => now - t < 60_000);
    if (commonsCalls.length >= 5) throw new Error(`limit of 5 searches a minute reached; try again in ${Math.ceil((commonsCalls[0]! + 60_000 - now) / 1000)}s`);
    commonsCalls.push(now);
  }
  try {
    const found = await s.search(q, key);
    if (s.cache) await keep(id, found.items);
    return found;
  } catch (e) {
    if (e instanceof HttpError && (e.status === 429 || e.status === 503)) waitUntil.set(name, now + Math.min(e.retryAfter ?? 60, 86_400) * 1000);
    if (e instanceof z.ZodError) throw new Error("its answer had an unexpected form; the service may have changed");
    throw e;
  }
}

export async function searchStock(o: SearchOptions): Promise<SearchResponse> {
  const query = o.query.trim().slice(0, 200), kinds = [...new Set(o.kinds?.length ? o.kinds : ["image", "video"] as StockKind[])], limit = Math.min(Math.max(1, Math.round(o.limit ?? 12)), 40);
  if (!terms(query).length) throw new Error("The search is empty. Describe what should be visible, in two or three words.");
  const names = (Object.keys(SOURCES) as SourceName[]).filter((n) => (!o.sources?.length || o.sources.includes(n)) && SOURCES[n].kinds.some((k) => kinds.includes(k)));
  if (!names.length) throw new Error(`None of the chosen sources has ${kinds.join(" or ")} results. Leave out "sources" to use all of them.`);
  const off = names.flatMap((source) => { const env = SOURCES[source].env; return env && !process.env[env] ? [{ source, reason: `Set ${env} to use it.` }] : []; });
  const warnings: string[] = [];
  const from = (name: SourceName, wanted: StockKind[]) => SOURCES[name].kinds.filter((k) => wanted.includes(k)).map(async (kind) => {
    const key = process.env[SOURCES[name].env ?? ""] ?? "", signal = o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000);
    try {
      const { items, warning } = await ask(name, { query, kind, orientation: o.orientation, minDuration: o.minDuration, signal }, key) as { items: Item[]; warning?: string };
      if (warning && !warnings.includes(warning)) warnings.push(warning);
      return items;
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      const spent = name === "openverse" && !openverseKeys() && (e instanceof HttpError ? e.status === 429 : /asked for a pause/.test(text));
      warnings.push(`${name} gave no ${kind} results: ${key ? text.replaceAll(key, "[key]") : text}${spent ? " Without an account it allows few searches a day; free keys raise that (docs/SETUP.md)." : ""}`);
      return [];
    }
  });
  // In the order asked, not the order answered: equal results keep their places from one search to the next.
  const on = names.filter((n) => !off.some((x) => x.source === n)), first = on.length > 1 ? on.filter((n) => n !== "openverse") : on;
  const lists = await Promise.all(first.flatMap((n) => from(n, kinds)));
  // Openverse allows few searches a day, so it is asked only for kinds the others have too little of.
  if (first.length < on.length) {
    const enough = Math.min(limit, Math.max(5, Math.ceil(limit / 2))), usable = (kind: StockKind) => rank([...lists.map((l) => l.filter((i) => i.kind === kind))], query, { orientation: o.orientation, minDuration: o.minDuration, limit }).filter((r) => r.fits).length;
    lists.push(...await Promise.all(from("openverse", kinds.filter((k) => usable(k) < enough))));
  }
  o.signal?.throwIfAborted();
  let results = rank(lists, query, { orientation: o.orientation, minDuration: o.minDuration, limit });
  const items = new Map(lists.flat().map((i) => [refOf(i), i]));
  if (inMemory.size > 500) inMemory.clear();
  await mkdir(cacheDir(), { recursive: true });
  await prune();
  await Promise.all(results.map((r) => { const item = items.get(r.ref)!; return SOURCES[r.source].cache ? keep(`item-${hash(r.ref)}`, [item]) : void inMemory.set(r.ref, { at: Date.now(), item }); }));
  // Loaded now, not by the sheet, so that a result nobody can look at is ranked last.
  const blind = new Set<string>(), limitAll = AbortSignal.any([AbortSignal.timeout(30_000), ...(o.signal ? [o.signal] : [])]);
  await inPairs(results.filter((r) => SOURCES[r.source].cache && !isSound(r.kind)), async (r) => { if (!(await loadPreview(r, items.get(r.ref), limitAll))) blind.add(r.ref); });
  o.signal?.throwIfAborted();
  if (blind.size) {
    results = [...results.filter((r) => !blind.has(r.ref)), ...results.filter((r) => blind.has(r.ref))];
    warnings.push(`${blind.size} of ${results.length} results have no preview that could be loaded, so they are listed last. Prefer one you can see.`);
  }
  const missing = kinds.filter((k) => !results.some((r) => r.kind === k));
  if (missing.length) warnings.push(`Nothing suitable for ${missing.join(", ")}. Use fewer or more common words that name ${missing.every(isSound) ? "its mood, style or source" : "what is visible"}${off.length ? `, or add a key for ${off.map((x) => x.source).join(", ")}` : ""}.`);
  else if (results.length < 3 && terms(query).length > 2 && !kinds.every(isSound)) warnings.push("Few results. These sources need every word to match: try one or two words that name what is visible.");
  const cropped = results.filter((r) => !r.fits).length;
  if (o.orientation && cropped) warnings.push(`${cropped} of ${results.length} results are not ${o.orientation} and would be cropped (fits: false).`);
  return { results, warnings, off };
}
