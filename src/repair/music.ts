import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { worker } from "../analyze/index.ts";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";
import { readJson, serialize, writeJson } from "../core/store.ts";
import { place } from "./prepare.ts";

const Measured = z.object({
  duration: z.number(), bpm: z.number().nullable(), steady: z.number(), beats: z.array(z.number()), strong: z.array(z.number()), bars: z.number(), drift: z.number(),
  changes: z.array(z.object({ t: z.number(), kind: z.enum(["drop", "break"]), size: z.number() })),
  accents: z.array(z.tuple([z.number(), z.number()])),
});
export type Beats = {
  duration: number; /** Beats per minute. It can be half or double of what the label says. */ bpm?: number;
  /** "no": there is nothing to cut on; beats is empty. */
  steady: "yes" | "unsure" | "no";
  /** Source times in the music. */
  beats: number[];
  /** First beats of bars, when they could be told apart. */
  bars: number[];
  /** Where the music gets clearly fuller (drop) or thinner (break), with the size in dB. */
  changes: { t: number; kind: "drop" | "break"; size: number }[];
  /** The clearest onsets, on the beat or between beats, with their strength from 0 to 1. */
  accents: { t: number; strength: number }[];
  note: string;
};
/** An accent this close to a beat is that beat being played. */
const SAME = 0.045;
/** Strong accents between the beats, strongest first: places for a hit that the counted beat does not offer. */
export const offBeat = (b: Pick<Beats, "beats" | "accents">, least = 0.6) => b.accents.filter((a) => a.strength >= least && !b.beats.some((t) => Math.abs(t - a.t) < SAME)).sort((x, y) => y.strength - x.strength);

export function readBeats(m: z.infer<typeof Measured>): Beats {
  const steady = m.steady >= 0.5 ? "yes" as const : m.steady >= 0.28 ? "unsure" as const : "no" as const, known = steady !== "no" && m.bars > 0.12;
  return {
    duration: m.duration, ...(m.bpm && steady !== "no" && { bpm: Math.round(m.bpm * 10) / 10 }), steady, beats: steady === "no" ? [] : m.beats, bars: known ? m.strong : [], changes: m.changes, accents: m.accents.map(([t, strength]) => ({ t, strength })),
    note: steady === "no" ? "No steady beat was found: this is speech, a free or very soft piece, or silence. Cut on the picture or on the changes instead."
      : `${steady === "yes" ? "Steady beat" : "The beat is faint or irregular, so check a cut or two by ear"}. ${known ? "Bars are likely right." : "Which beat starts a bar could not be told."}`,
  };
}
/** Tempo, beats and drops of a music file. Takes about a second for a song and is kept. */
export async function findBeats(projectId: string, media: Media, o: { signal?: AbortSignal; track?: number } = {}): Promise<Beats> {
  if (!media.hasAudio) throw new Error(`"${media.name}" has no sound.`);
  const track = o.track ?? 0, file = join(await place(projectId, media, "beats", String(track)), "beats.json");
  return serialize(`repair:${file}`, async () => {
    const old = await readJson(file, Measured).catch(() => undefined);
    if (old) return readBeats(old);
    const tmp = await mkdtemp(join(tmpdir(), "cutroom-beats-"));
    try {
      const pcm = join(tmp, "sound.s16");
      await run(FFMPEG, ["-v", "error", "-nostdin", "-y", ...SAFE_INPUT, "-i", media.path, "-map", `0:a:${track}`, "-af", "aresample=22050:async=1:first_pts=0", "-ac", "1", "-t", "1800", "-f", "s16le", pcm], { signal: o.signal });
      const made = Measured.parse(await worker("beats", [pcm], { signal: o.signal }));
      await writeJson(file, made);
      return readBeats(made);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });
}

type On = "bar" | "beat" | "drop" | "accent" | "none";
export type Shot = {
  /** Wished length in seconds. */ length: number; /** Longest possible, from the footage left. */ max?: number; /** Leave its length alone, such as a clip with speech. */ fixed?: boolean;
  /** Moments to put on the music, in order. `at` is source time, `out` is seconds from the start of the shot as it plays now. */
  hits?: { at: number; out: number; strong?: boolean | undefined; ramp?: boolean | undefined }[];
  /** For shots with hits: usual speed, and the part of the source that may be shown. */
  speed?: number; from?: number; to?: number;
  /** Begin a new piece at the main hit even when the speed stays the same. */
  split?: boolean;
};
export type Snapped = {
  length: number; /** Seconds the cut after this shot moved. */ moved: number; on: On;
  /** Where each hit of the shot landed, in output seconds; undefined for one that no beat could take. `off` is its distance from the sound of the beat. */
  hits: ({ t: number; on: On; off: number } | undefined)[];
  /** Set when hits landed: what to play, in place of the shot. */
  pieces?: { in: number; out: number; speed: number; /** Starts on this hit. */ hit?: number }[];
};
type Mark = { t: number; /** The frame that shows as it sounds. */ frame: number; on: On; loud: number };
const six = (x: number) => Math.round(x * 1e6) / 1e6;
/** Up to a hit, and after it. */
const FAST = 2, SLOW = 0.5;
/** What a hit gains there, in seconds of moving it. Big moments go far for a drop or a bar; every hit prefers a beat that is really played. */
const worth = (m: Mark, strong = false) => (m.on === "drop" ? strong ? 3 : 0.5 : m.on === "bar" ? strong ? 0.8 : 0.12 : m.on === "accent" ? -0.25 : 0) + m.loud * (strong ? 0.4 : 0.25);

/** How many hits in a row may be left out between two that land, and how far a hit may drift from its place, in seconds. */
const APART = 8, DRIFT = 4;
/** Puts the hits of one shot on marks, for a given start. The answer is asked for each end the shot could have: what it costs, or undefined when none fits. */
function placeHits(s: Shot, marks: Mark[], start: number): (end: number) => { cost: number; at: (Mark | undefined)[] } | undefined {
  const hits = s.hits!, v = s.speed ?? 1, from = s.from ?? 0, to = s.to ?? Infinity;
  /** The cheapest way to have this hit on this mark. Hits left out after it are counted later. */
  type Way = { cost: number; last: Mark; hit: number; before?: Way | undefined };
  // What it costs to leave out all hits before the i-th.
  const without = [0];
  for (const h of hits) without.push(without.at(-1)! + (h.strong ? 6 : 3));
  const ways: Way[][] = hits.map(() => []);
  hits.forEach((h, i) => {
    const least = h.out < 0.1 ? 0 : Math.min(h.out, 0.25), lead = Math.min(8, v * (h.ramp ? FAST : 1));
    for (const m of marks) {
      if (m.frame < start + least - 1e-6) continue;
      const moved = Math.abs(m.frame - start - h.out), gain = worth(m, h.strong);
      if (moved > DRIFT) { if (m.frame - start > h.out) break; continue; }
      let best: Way | undefined;
      if (moved <= 1.5 && (m.frame - start) * lead <= h.at - from + 1e-6) best = { cost: without[i]! + 0.6 * moved - gain, last: m, hit: i };
      for (let j = Math.max(0, i - 1 - APART); j < i; j++) for (const w of ways[j]!) {
        const gap = m.frame - w.last.frame;
        // In order of time, so nothing further on can fit either.
        if (gap < 0.06) break;
        const pace = (h.at - hits[j]!.at) / gap / v;
        if (pace < 0.5 - 1e-6 || pace > 2 + 1e-6 || pace * v < 0.25 || pace * v > 8) continue;
        const cost = w.cost + without[i]! - without[j + 1]! + 0.8 * Math.abs(Math.log2(pace)) - gain;
        if (!best || cost < best.cost) best = { cost, last: m, hit: i, before: w };
      }
      if (best) ways[i]!.push(best);
    }
  });
  return (end) => {
    let found: Way | undefined, price = Infinity;
    hits.forEach((h, i) => {
      const least = Math.max(0.07, Math.min(s.length - h.out, 0.2));
      for (const w of ways[i]!) {
        const tail = end - w.last.frame;
        if (tail < least - 1e-6) break;
        if (tail * Math.max(0.25, v * (h.ramp ? SLOW : 1)) > to - h.at + 1e-6) continue;
        const cost = w.cost + without.at(-1)! - without[i + 1]! + 0.4 * Math.abs(tail - (s.length - h.out));
        if (cost < price) { found = w; price = cost; }
      }
    });
    if (!found) return undefined;
    const at: (Mark | undefined)[] = hits.map(() => undefined);
    for (let w: Way | undefined = found; w; w = w.before) at[w.hit] = w.last;
    return { cost: price, at };
  };
}
/** What plays so that each landed hit is the first new picture on the frame of its beat. */
function cutPieces(s: Shot, at: (Mark | undefined)[], start: number, exact: number, end: number): NonNullable<Snapped["pieces"]> {
  const v = s.speed ?? 1, on = at.flatMap((m, i) => (m ? [{ m, i, h: s.hits![i]! }] : [])), first = on[0]!, last = on.at(-1)!;
  const main = on.find((x) => x.h.strong) ?? first, fast = Math.min(8, v * (first.h.ramp ? FAST : 1)), slow = Math.max(0.25, v * (last.h.ramp ? SLOW : 1));
  const parts: { from: number; until: number; speed: number; hit?: number }[] = [];
  if (first.m.frame > start + 1e-6) parts.push({ from: start, until: first.m.frame, speed: fast });
  on.forEach((x, k) => { const next = on[k + 1]; parts.push({ from: x.m.frame, until: next?.m.frame ?? end, speed: next ? (next.h.at - x.h.at) / (next.m.frame - x.m.frame) : slow, hit: x.i }); });
  // Neighbours at one speed play as one, unless a new piece is wanted at the main hit.
  const joined: { from: number; until: number; speed: number; hit?: number; anchor: { t: number; at: number } }[] = [];
  for (const p of parts) {
    const anchor = p.hit === undefined ? { t: first.m.frame, at: first.h.at } : { t: p.from, at: s.hits![p.hit]!.at }, prev = joined.at(-1);
    if (prev && Math.abs(prev.speed - p.speed) < 1e-4 && !(s.split && p.hit === main.i)) prev.until = p.until; else joined.push({ ...p, anchor });
  }
  return joined.map((p, k) => {
    // After speech a shot may start between two frames. It shows from the nearest one, but its length counts from the true start.
    const a = six(p.anchor.at - (p.anchor.t - p.from) * p.speed), length = p.until - (k ? p.from : exact);
    return { in: Math.max(0, a), out: six(a + length * p.speed), speed: p.speed, ...(p.hit !== undefined && { hit: p.hit }) };
  });
}

/**
 * Lengths that put each cut on a beat, and marked moments inside the shots too. `music` is the music's own time when the edit starts; it sounds from
 * `starts` to `until`, in that same time. Drops and bars are preferred when they are near. A cut never moves by more than half its shot, and shots with speech keep their length. All shots
 * are weighed together, so that an early cut can make room for a big moment later.
 */
export function snapCuts(shots: Shot[], b: Pick<Beats, "beats" | "bars" | "changes"> & { accents?: Beats["accents"] }, o: { music?: number; fps: number; shortest?: number; starts?: number; until?: number }): Snapped[] {
  const from = o.music ?? 0, shortest = o.shortest ?? 0.35, bars = new Set(b.bars), drops = new Set(b.changes.filter((c) => c.kind === "drop").map((c) => c.t)), accents = b.accents ?? [];
  const loud = (t: number) => Math.max(0, ...accents.filter((a) => Math.abs(a.t - t) < SAME).map((a) => a.strength));
  // On the frame that shows as the beat sounds, never later than half a frame.
  const mark = (t: number, on: On, power: number): Mark => ({ t: t - from, frame: Math.round((t - from) * o.fps - 0.1) / o.fps, on, loud: power });
  const plays = (m: Mark) => m.t + from >= (o.starts ?? -Infinity) - 0.02 && m.t + from <= (o.until ?? Infinity);
  // Drops lie on beats already, unless the beat is unknown.
  const grid = [...new Set([...b.beats, ...drops])].map((t) => mark(t, drops.has(t) ? "drop" : bars.has(t) ? "bar" : "beat", loud(t))), between = offBeat({ beats: grid.map((m) => m.t + from), accents }, 0.5).map((a) => mark(a.t, "accent", a.strength));
  const order = (ms: Mark[]) => ms.filter(plays).sort((x, y) => x.t - y.t), all = order([...grid, ...between]);
  // Without a beat to count, the accents are what there is to cut on.
  const cuts = b.beats.length ? order(grid) : all;
  const near = (ms: Mark[], a: number, z: number) => { let i = 0, j = ms.length; while (i < j) { const k = (i + j) >> 1; if (ms[k]!.frame < a) i = k + 1; else j = k; } const out: Mark[] = []; for (; i < ms.length && ms[i]!.frame <= z; i++) out.push(ms[i]!); return out; };

  type State = { at: number; cost: number; before?: State; end?: Mark | undefined; hits?: (Mark | undefined)[] };
  let states: State[] = [{ at: 0, cost: 0 }];
  for (const s of shots) {
    const next = new Map<number, State>(), offer = (x: State) => { const k = Math.round(x.at * 1e5), old = next.get(k); if (!old || x.cost < old.cost) next.set(k, x); };
    for (const before of states) {
      const { at, cost } = before, wish = at + s.length;
      if (s.fixed) { offer({ at: wish, cost, before }); continue; }
      const start = Math.round(at * o.fps) / o.fps, free = Math.min(s.length / 2, 1.5), most = s.hits?.length ? Infinity : s.max ?? Infinity;
      // A beat of preference: a bar may be a little further away than a plain beat, a drop more so.
      const ends = near(cuts, at + Math.min(shortest, s.length), wish + free + 0.02).filter((m) => m.frame - at <= most + 1e-6 && Math.abs(m.t - wish) <= free)
        .map((m) => ({ m: m as Mark | undefined, end: m.frame, cost: Math.abs(m.t - wish) - (m.on === "drop" ? 0.8 : m.on === "bar" ? 0.2 : 0) }));
      const plain = Math.max(start + 1 / o.fps, Math.floor(Math.min(Math.round(wish * o.fps), (at + most) * o.fps + 1e-6)) / o.fps);
      ends.push({ m: undefined, end: plain, cost: 2 });
      const place = s.hits?.length ? placeHits(s, near(all, start, wish + free), start) : undefined;
      for (const e of ends) {
        const placed = place?.(e.end);
        if (s.hits?.length && !placed && e.end - at > (s.max ?? Infinity) + 1e-6) continue;
        const lost = s.hits?.length ? s.hits.reduce((n, h) => n + (h.strong ? 6 : 3), 0) : 0;
        offer({ at: e.end, cost: cost + e.cost + (placed ? placed.cost : lost), before, end: e.m, ...(placed && { hits: placed.at }) });
      }
      // No beat, and less footage than wished: as long as it lasts.
      if (!next.size) offer({ at: Math.max(start + 1 / o.fps, Math.floor((at + (s.max ?? s.length)) * o.fps + 1e-6) / o.fps), cost: cost + 9, before });
    }
    states = [...next.values()].sort((x, y) => x.cost - y.cost).slice(0, 40);
  }
  const path: State[] = [];
  for (let x: State | undefined = states[0]; x?.before; x = x.before) path.unshift(x);
  return path.map((x, i) => {
    const s = shots[i]!, at = x.before!.at, start = Math.round(at * o.fps) / o.fps;
    return {
      length: six(x.at - at), moved: Math.round((x.at - at - s.length) * 1000) / 1000, on: x.end?.on ?? "none",
      hits: (s.hits ?? []).map((_, k) => { const m = x.hits?.[k]; return m && { t: m.frame, on: m.on, off: Math.round((m.frame - m.t) * 1e4) / 1e4 }; }),
      ...(x.hits && { pieces: cutPieces(s, x.hits, start, at, x.at) }),
    };
  });
}
