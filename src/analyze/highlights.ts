import type { Analysis } from "./types.ts";

const STEP = 0.1;
const smooth = (v: number[], half: number) => {
  const sum = [0];
  for (const x of v) sum.push(sum.at(-1)! + x);
  return v.map((_, i) => { const a = Math.max(0, i - half), b = Math.min(v.length, i + half + 1); return (sum[b]! - sum[a]!) / (b - a); });
};
const at = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
/** How far each moment stands out from the minute around it: 0 is typical, 1 is as strong as this file gets. */
function standOut(v: number[]): number[] {
  if (!v.length) return [];
  const s = smooth(v, 5), out: number[] = [];
  const all = [...s].sort((a, b) => a - b), spread = Math.max(at(all, 0.98) - at(all, 0.5), 1e-6);
  let typical = 0;
  for (let i = 0; i < s.length; i++) {
    if (i % 50 === 0) typical = at(s.slice(Math.max(0, i - 300), i + 300).sort((a, b) => a - b), 0.5);
    out.push(Math.max(0, Math.min(1.5, (s[i]! - typical) / spread)));
  }
  return out;
}

/** How abruptly movement starts or stops: falls, deaths, teleports and rides show here, steady running does not. */
function jolts(motion: number[]): number[] {
  const w = 15, sum = [0];
  for (const x of motion) sum.push(sum.at(-1)! + x);
  const d = motion.map((_, i) => i < w || i + w > motion.length ? 0 : Math.abs(sum[i + w]! - 2 * sum[i]! + sum[i - w]!) / w);
  const top = Math.max(at([...d].sort((a, b) => a - b), 0.995), 1e-6);
  return d.map((v) => Math.min(1, v / top));
}

/** Loudness and motion are both sampled every 0.1s. */
export function findHighlights(duration: number, loudness: number[], motion: number[], shots: number[]): { windows: Analysis["highlights"]; heard: boolean } {
  if (duration < 20) return { windows: [], heard: true };
  const n = Math.floor(duration / STEP);
  // Below about -50dB the level says nothing; a file with constant sound or picture has no peaks.
  const loud = loudness.map((v) => Math.max(v, -50)), flat = (v: number[], least: number) => { const s = [...v].sort((a, b) => a - b); return at(s, 0.98) - at(s, 0.5) < least; };
  const a = flat(loud, 1.5) ? [] : standOut(loud), still = flat(motion, 0.5);
  const jolt = still ? [] : jolts(motion), m = still ? [] : standOut(motion).map((v, i) => Math.max(0.6 * v, jolt[i]!));
  const score = smooth(Array.from({ length: n }, (_, i) => a.length && m.length ? 0.6 * (a[i] ?? 0) + 0.4 * (m[i] ?? 0) : a[i] ?? m[i] ?? 0), 3);
  const free = new Uint8Array(n).fill(1), found: Analysis["highlights"] = [];
  const wanted = Math.max(3, Math.min(20, Math.round(duration / (a.length ? 25 : 60))));
  while (found.length < wanted) {
    let best = -1;
    for (let i = 0; i < n; i++) if (free[i] && (best < 0 || score[i]! > score[best]!)) best = i;
    if (best < 0 || score[best]! < 0.25) break;
    // Viewers need the lead-up more than the aftermath.
    const peak = best * STEP, start = Math.max(0, peak - 5), end = Math.min(duration, peak + 3);
    free.fill(0, Math.max(0, best - 80), Math.min(n, best + 80));
    const reasons = [(a[best] ?? 0) > 0.5 && "loud peak", (jolt[best] ?? 0) > 0.6 ? "movement suddenly changes" : (m[best] ?? 0) > 0.5 && "fast motion", shots.filter((t) => t >= start && t <= end).length >= 3 && "quick cuts"].filter((r) => r !== false);
    found.push({ start: +start.toFixed(2), end: +end.toFixed(2), peak: +peak.toFixed(2), score: +Math.min(1, score[best]!).toFixed(2), reasons: reasons.length ? reasons : ["louder and busier than its surroundings"] });
  }
  return { windows: found, heard: a.length > 0 };
}
