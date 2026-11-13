import type { FaceSample, FaceTrack } from "./types.ts";

type Box = [x: number, y: number, w: number, h: number, score: number];
const cx = (b: FaceSample) => b.x + b.w / 2, cy = (b: FaceSample) => b.y + b.h / 2;
const far = (a: FaceSample, b: FaceSample) => Math.hypot(cx(a) - cx(b), cy(a) - cy(b));

/** Picks one subject from raw detections and smooths it. frames[i] is at start + i * step. */
export function follow(mediaId: string, frames: Box[][], start: number, step: number, shots: number[]): FaceTrack {
  const picked: FaceSample[] = [];
  let last: FaceSample | undefined;
  frames.forEach((boxes, i) => {
    const t = start + i * step;
    const faces = boxes.map(([x, y, w, h, score]): FaceSample => ({ t, x, y, w, h, score }));
    const main = faces.reduce<FaceSample | undefined>((a, b) => (!a || b.w * b.h * b.score > a.w * a.h * a.score ? b : a), undefined);
    if (!main) return;
    // Stay with the same person unless someone else is far bigger or they were gone for a while.
    const held = last && t - last.t <= 1.5 && !shots.some((s) => s > last!.t && s <= t)
      ? faces.filter((f) => far(f, last!) < 1.2 * Math.max(f.w, last!.w)).sort((a, b) => far(a, last!) - far(b, last!))[0] : undefined;
    last = held && held.w * held.h * 2.5 > main.w * main.h ? held : main;
    picked.push(last);
  });

  const runs: FaceSample[][] = [];
  for (const s of picked) {
    const run = runs.at(-1), prev = run?.at(-1);
    const jumped = prev && (far(prev, s) > Math.max(prev.w, 0.06) || (shots.some((x) => x > prev.t && x <= s.t) && far(prev, s) > 0.03));
    if (run && !jumped) run.push(s); else runs.push([s]);
  }
  // A lone detection between longer stretches is a false alarm (a poster, a pattern).
  const kept = runs.filter((r) => r.length >= 3 || runs.every((x) => x.length < 3));
  const joined: FaceSample[][] = [];
  for (const r of kept) {
    const prev = joined.at(-1);
    if (prev && far(prev.at(-1)!, r[0]!) <= Math.max(r[0]!.w, 0.06) && !shots.some((x) => x > prev.at(-1)!.t && x <= r[0]!.t)) prev.push(...r);
    else joined.push([...r]);
  }
  const cuts = joined.slice(1).map((r, i) => {
    const from = joined[i]!.at(-1)!.t, to = r[0]!.t;
    return shots.find((s) => s > from && s <= to) ?? to;
  });
  return { mediaId, step, samples: joined.flatMap((r) => steady(r)), cuts: cuts.map((t) => Math.round(t * 1000) / 1000) };
}

/** Median of 5 removes jitter spikes, then a Gaussian of about 0.4s. */
function steady(run: FaceSample[]): FaceSample[] {
  const keys = ["x", "y", "w", "h"] as const;
  const median = run.map((s, i) => {
    const near = run.slice(Math.max(0, i - 2), i + 3), out = { ...s };
    for (const k of keys) out[k] = near.map((n) => n[k]).sort((a, b) => a - b)[near.length >> 1]!;
    return out;
  });
  return median.map((s, i) => {
    const out = { ...s };
    for (const k of keys) {
      let sum = 0, weight = 0;
      for (let j = Math.max(0, i - 6); j <= Math.min(run.length - 1, i + 6); j++) {
        const g = Math.exp(-(((median[j]!.t - s.t) / 0.4) ** 2) / 2);
        sum += g * median[j]![k]; weight += g;
      }
      out[k] = Math.round((sum / weight) * 1e4) / 1e4;
    }
    // Faces at the edge are detected partly outside the frame.
    const x = Math.max(0, out.x), y = Math.max(0, out.y);
    return { ...out, t: Math.round(s.t * 1000) / 1000, w: Math.min(1, out.x + out.w) - x, h: Math.min(1, out.y + out.h) - y, x, y };
  });
}
