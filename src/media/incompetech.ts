/**
 * Kevin MacLeod's catalogue, for which no key is needed. The site describes these files for programs at https://incompetech.com/llms.txt:
 * every track with its address, its licence (CC BY 4.0) and the exact credit to show. The whole list is one file, so it is fetched once a day and searched here.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readJson, writeJson } from "../core/store.ts";
import { getJson } from "./net.ts";
import { cacheDir } from "./preview.ts";
import { clean, coverage, words } from "./text.ts";
import type { Item } from "./types.ts";

const BASE = "https://incompetech.com/music/royalty-free/";
const Track = z.object({
  title: z.string(), filename: z.string(), url: z.string(), license: z.string(), credit: z.string(), length: z.string(), isrc: z.string().nullish(),
  bpm: z.string().nullish(), feel: z.string().nullish(), genre: z.string().nullish(), instruments: z.string().nullish(), description: z.string().nullish(),
});
type Track = z.infer<typeof Track>;
const Saved = z.object({ tracks: z.array(Track), genres: z.record(z.string(), z.string()) });
type Saved = z.infer<typeof Saved>;

let loading: Promise<Saved> | undefined;
async function catalogue(signal?: AbortSignal): Promise<Saved> {
  const file = join(cacheDir(), "catalogue-incompetech.json"), age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => Infinity);
  const kept = age < 86_400_000 ? await readJson(file, Saved).catch(() => undefined) : undefined;
  if (kept) return kept;
  // Two searches at once share one download.
  return loading ??= (async () => {
    try {
      const [pieces, names] = await Promise.all([getJson(`${BASE}pieces.json`, { signal, timeoutMs: 20_000 }), getJson(`${BASE}genre.json`, { signal, timeoutMs: 20_000 })]);
      const tracks = z.array(z.unknown()).parse(pieces.data).flatMap((x) => { const p = Track.safeParse(x); return p.success ? [p.data] : []; });
      const genres = Object.fromEntries(z.array(z.object({ id: z.coerce.string(), genre: z.string() })).parse(names.data).map((g) => [g.id, g.genre]));
      await writeJson(file, { tracks, genres });
      return { tracks, genres };
    } finally { loading = undefined; }
  })();
}

/** The site names moods with a fixed set of words. These are what people say for them. */
const MOODS: Record<string, string> = {
  calm: "calming relaxed", chill: "relaxed calming", soft: "calming relaxed", gentle: "calming relaxed", peaceful: "calming relaxed", ambient: "calming relaxed", lofi: "relaxed grooving", sleep: "calming", meditation: "calming mystical",
  sad: "somber", melancholy: "somber", emotional: "somber", nostalgic: "somber relaxed", happy: "bright uplifting", cheerful: "bright bouncy", joyful: "bright uplifting", upbeat: "bright bouncy uplifting", positive: "uplifting bright", inspiring: "uplifting", inspirational: "uplifting", motivational: "uplifting driving",
  funny: "humorous", comedy: "humorous", silly: "humorous", quirky: "humorous bouncy", goofy: "humorous", playful: "bouncy humorous", cute: "bouncy bright", sneaky: "mysterious humorous",
  scary: "eerie unnerving", creepy: "eerie unnerving", spooky: "eerie mysterious", horror: "eerie unnerving", tense: "suspenseful", tension: "suspenseful", suspense: "suspenseful", dramatic: "intense epic", villain: "dark aggressive",
  energetic: "driving action", energy: "driving action", hype: "driving intense", exciting: "action driving", chase: "action driving", battle: "epic action", fight: "aggressive action", boss: "epic intense", heroic: "epic uplifting", cinematic: "epic", adventure: "epic uplifting", magical: "mystical", fantasy: "mystical epic", funky: "grooving", groovy: "grooving", cool: "grooving",
};
/** And for its genres and instruments. */
const STYLES: Record<string, string> = { lofi: "electronica", edm: "electronica", electronic: "electronica", techno: "electronica", chiptune: "electronica", "8bit": "electronica", synth: "synths", horror: "horror", christmas: "holiday", orchestral: "orchestra strings", medieval: "medieval lute", cinematic: "soundtrack", trailer: "soundtrack", hiphop: "urban" };
const PACE: Record<string, (bpm: number) => boolean> = { slow: (b) => b < 85, fast: (b) => b >= 130, upbeat: (b) => b >= 100, energetic: (b) => b >= 110, medium: (b) => b >= 85 && b < 130 };

const seconds = (length: string) => length.split(":").reduce<number>((n, x) => n * 60 + (Number(x) || 0), 0);
const kept = (t: Track) => /^https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/?$/.test(t.license) && !!t.credit.trim() && t.url.startsWith(`${BASE}mp3-royaltyfree/`) && seconds(t.length) > 0;

function toItem(t: Track, genres: Record<string, string>): Item {
  const bpm = Number(t.bpm) || 0, feel = clean(t.feel, 60), genre = genres[t.genre ?? ""] ?? "", played = clean(t.instruments, 60);
  return {
    source: "incompetech", id: t.isrc || t.filename, kind: "music", title: clean(t.title), author: "Kevin MacLeod", previewUrl: "", pageUrl: t.url, width: 0, height: 0, duration: seconds(t.length),
    license: "CC BY 4.0", licenseUrl: "https://creativecommons.org/licenses/by/4.0/", creditRequired: true, credit: t.credit.split("\n").map((l) => clean(l, 200)).filter(Boolean).join("\n"),
    notes: [[feel, bpm ? `${bpm} bpm` : "no fixed tempo", genre, played].filter(Boolean).join("; ")],
    variants: [{ url: t.url, width: 0, height: 0 }], quality: 1, tags: `${feel} ${genre} ${played} ${clean(t.description, 400)}`,
  };
}

/** Best first. A mood counts most when the site's own mood list names it. Tracks that meet less than half of what was asked are left out. */
export async function incompetech(query: string[], o: { minDuration?: number | undefined; signal?: AbortSignal | undefined }): Promise<Item[]> {
  const { tracks, genres } = await catalogue(o.signal), pace = query.flatMap((w) => PACE[w] ?? []), found: { item: Item; s: number }[] = [];
  const asked = query.filter((w) => !(w in PACE) || w in MOODS);
  for (const t of tracks) {
    if (!kept(t) || seconds(t.length) < (o.minDuration ?? 0)) continue;
    const item = toItem(t, genres), feel = words(t.feel ?? ""), kind = `${genres[t.genre ?? ""] ?? ""} ${t.instruments ?? ""}`, bpm = Number(t.bpm) || 0;
    const met = asked.map((w) => {
      const mood: string[] = (MOODS[w] ?? "").split(" ").filter(Boolean), style: string[] = (STYLES[w] ?? "").split(" ").filter(Boolean);
      return Math.max(coverage([w], t.feel ?? ""), mood.filter((m) => feel.includes(m)).length / Math.min(2, mood.length || 1), coverage([w], kind), style.some((s) => coverage([s], kind)) ? 0.9 : 0, coverage([w], t.title) * 0.8, coverage([w], t.description ?? "") * 0.6);
    });
    const fit = met.length ? met.reduce((a, b) => a + Math.min(1, b), 0) / met.length : pace.length ? 0.5 : 0;
    if (fit < 0.5) continue;
    // Of two calm tracks, the one that is only calm is closer than one that is also dark and driving; the same for instruments.
    const share = (list: string[], names: string[]) => list.length ? list.filter((x) => names.some((w) => coverage([w], x) > 0)).length / list.length : 0;
    const pure = share(feel, asked.flatMap((w) => [w, ...(MOODS[w] ?? "").split(" ").filter(Boolean)])) + share((t.instruments ?? "").split(",").filter(Boolean), asked);
    // Under a minute it seldom lasts for a video. A tempo that was asked for decides between equals.
    found.push({ item: { ...item, fit }, s: fit + 0.2 * pure + (pace.length && bpm ? (pace.every((p) => p(bpm)) ? 0.3 : -0.3) : 0) - (seconds(t.length) < 45 ? 0.15 : 0) - (seconds(t.length) > 600 ? 0.1 : 0) });
  }
  return found.sort((a, b) => b.s - a.s).slice(0, 40).map((x) => x.item);
}

/** The track behind an address someone gave directly, so that its licence is known. */
export async function incompetechTrack(url: URL, signal?: AbortSignal): Promise<Item | undefined> {
  if (!/^(www\.)?incompetech\.com$/.test(url.hostname)) return undefined;
  const name = (p: string) => { try { return decodeURIComponent(p).split("/").at(-1)!.toLowerCase(); } catch { return ""; } }, wanted = name(url.pathname);
  if (!wanted.endsWith(".mp3")) return undefined;
  const { tracks, genres } = await catalogue(signal), t = tracks.find((x) => kept(x) && name(new URL(x.url).pathname) === wanted);
  return t && toItem(t, genres);
}
