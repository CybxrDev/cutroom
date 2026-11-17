/** Plans how to steady a shaky picture from its measured movement. No files here; see prepare.ts. */

/** Movement of the picture's content since the frame before: x and y as parts of the width, turn in radians, log of scale; share of points that agree; leftover. */
export type Move = [x: number, y: number, turn: number, scale: number, agree: number, left: number];
export type Strength = "gentle" | "normal" | "strong";
export type SteadyPlan = {
  /** From output pixel to source pixel, 2x3 row by row, one per frame. */
  matrices: number[][];
  /** How much larger the picture is drawn, so that no edge shows: 1.08 loses 7.4% of the width. */
  zoom: number;
  /** Typical shake as a part of the width, before and after. */
  before: number; after: number;
  /** Median share of the picture that moves as one. Low when a subject fills the frame or it is blurred. */
  agree: number;
  /** Frames where the wanted smoothing was reduced to stay within the crop limit. */
  held: number;
};

const SETTINGS: Record<Strength, { sigma: number; zoom: number }> = { gentle: { sigma: 0.3, zoom: 1.06 }, normal: { sigma: 0.6, zoom: 1.12 }, strong: { sigma: 1.1, zoom: 1.2 } };
const median = (v: number[]) => v.length ? [...v].sort((a, b) => a - b)[v.length >> 1]! : 0;
const rms = (v: number[]) => Math.sqrt(v.reduce((n, x) => n + x * x, 0) / Math.max(1, v.length));

/** Gaussian over time. Ends are continued by point reflection, so a pan that starts or stops at the cut keeps its speed. */
export function smooth(v: number[], sigma: number): number[] {
  const n = v.length, r = Math.ceil(sigma * 3);
  if (sigma < 0.3 || n < 2) return [...v];
  const kernel = Array.from({ length: r + 1 }, (_, i) => Math.exp(-((i / sigma) ** 2) / 2)), sum = kernel.reduce((a, b, i) => a + (i ? 2 : 1) * b, 0);
  const at = (i: number): number => i < 0 ? 2 * v[0]! - v[Math.min(n - 1, -i)]! : i >= n ? 2 * v[n - 1]! - v[Math.max(0, 2 * (n - 1) - i)]! : v[i]!;
  return v.map((_, i) => { let t = kernel[0]! * v[i]!; for (let k = 1; k <= r; k++) t += kernel[k]! * (at(i - k) + at(i + k)); return t / sum; });
}
type Pose = [number, number, number, number];
/** Zoom needed so that this correction shows no edge. h is height over width. */
function need([x, y, turn, scale]: Pose, h: number): number {
  const c = Math.cos(turn), s = Math.abs(Math.sin(turn)), k = Math.exp(scale), tx = Math.abs(c * x + Math.sin(turn) * y), ty = Math.abs(-Math.sin(turn) * x + c * y);
  const a = (0.5 * k - tx) / (c * 0.5 + s * h / 2), b = (h / 2 * k - ty) / (s * 0.5 + c * h / 2);
  return 1 / Math.max(0.2, Math.min(a, b));
}
const blurAt = (path: number[][], sigma: number) => path.map((v) => smooth(v, sigma));

/** cuts: frame numbers where a new shot begins; each shot is steadied on its own. */
export function planSteady(moves: Move[], fps: number, w: number, h: number, strength: Strength = "normal", cuts: number[] = []): SteadyPlan {
  const { sigma, zoom: most } = SETTINGS[strength], ratio = h / w, matrices: number[][] = [], shakes: number[] = [], lefts: number[] = [];
  let zoom = 1, held = 0;
  // A frame where hardly anything can be followed is a cut or a blur: nothing is known there, so nothing is assumed.
  const starts = [...new Set([0, ...cuts.filter((c) => c > 0 && c < moves.length)])].sort((a, b) => a - b), poses: Pose[] = [];
  for (const [n, from] of starts.entries()) {
    const shot = moves.slice(from, starts[n + 1] ?? moves.length), path = [0, 1, 2, 3].map(() => [] as number[]), now = [0, 0, 0, 0];
    shot.forEach((m, i) => { for (let k = 0; k < 4; k++) { if (i && m[4] >= 0.15) now[k]! += m[k as 0]; path[k]!.push(now[k]!); } });
    // Several degrees of smoothing; each moment gets the strongest that fits in the crop, so a fast pan is followed instead of bent.
    const levels = [sigma, sigma * 0.6, sigma * 0.36, sigma * 0.2, sigma * 0.1, 0].map((s) => blurAt(path, s * fps));
    const fits = shot.map((_, i) => { const l = levels.findIndex((p) => need(p.map((v, k) => v[i]! - path[k]![i]!) as Pose, ratio) <= most * 0.985); return l < 0 ? levels.length - 1 : l; });
    held += fits.filter((l) => l > 0).length;
    const reach = Math.round(0.4 * fps), worst = fits.map((_, i) => { let m = 0; for (let j = Math.max(0, i - reach); j <= Math.min(fits.length - 1, i + reach); j++) m = Math.max(m, fits[j]!); return m; });
    const eased = smooth(worst, 0.2 * fps).map((v) => Math.min(levels.length - 1, Math.max(0, v)));
    const target = path.map((_, k) => shot.map((_, i) => { const l = Math.floor(eased[i]!), f = eased[i]! - l; return levels[l]![k]![i]! * (1 - f) + levels[Math.min(levels.length - 1, l + 1)]![k]![i]! * f; }));
    shot.forEach((_, i) => {
      let fix = target.map((v, k) => v[i]! - path[k]![i]!) as Pose;
      for (let t = 0; t < 20 && need(fix, ratio) > most; t++) fix = fix.map((v) => v * 0.9) as Pose;
      poses.push(fix); zoom = Math.max(zoom, need(fix, ratio));
    });
    for (const [out, v] of [[shakes, path], [lefts, target]] as const) for (const k of [0, 1]) { const calm = smooth(v[k]!, 0.25 * fps); out.push(...v[k]!.map((x, i) => x - calm[i]!)); }
  }
  zoom = Math.ceil(zoom * 1000 + 1) / 1000;
  for (const [x, y, turn, scale] of poses) {
    // source = centre + shrink * turn back * ((out - centre) / zoom - shift)
    const k = Math.exp(-scale), c = Math.cos(turn) * k, s = Math.sin(turn) * k, cx = (w - 1) / 2, cy = (h - 1) / 2, a = c / zoom, b = s / zoom, sx = x * w, sy = y * w;
    matrices.push([a, b, cx - a * cx - b * cy - c * sx - s * sy, -b, a, cy + b * cx - a * cy + s * sx - c * sy]);
  }
  return { matrices, zoom, before: rms(shakes), after: rms(lefts), agree: median(moves.slice(1).map((m) => m[4])), held: held / Math.max(1, moves.length) };
}
