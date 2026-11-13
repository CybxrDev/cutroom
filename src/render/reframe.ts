import type { FaceTrack } from "../analyze/types.ts";

/** A camera position held from time t (source seconds). `move` seconds are spent easing there; 0 is a hard cut. */
export type CameraKey = { t: number; x: number; y: number; move: number };

/** How far, as a share of the window, a face may drift before the camera follows. */
const DEAD_ZONE = 0.14, SETTLE = 0.4, MOVE = 0.7;
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s[s.length >> 1]!; };
const clamp = (v: number, half: number) => half >= 0.5 ? 0.5 : Math.min(1 - half, Math.max(half, v));

/**
 * Where to centre a crop window so the face stays in view, holding still until the subject really moves.
 * w and h are the window size as fractions of the source. Positions are window centres, 0..1.
 */
export function cameraPath(track: FaceTrack | undefined, from: number, to: number, w: number, h: number): CameraKey[] {
  // Faces sit a little above the middle of the window.
  const samples = (track?.samples ?? []).filter((s) => s.t >= from - 1 && s.t <= to + 1).map((s) => ({ t: s.t, x: clamp(s.x + s.w / 2, w / 2), y: clamp(s.y + s.h / 2 + h * 0.08, h / 2) }));
  if (!samples.length) return [{ t: from, x: 0.5, y: 0.5, move: 0 }];
  const cuts = track!.cuts.filter((c) => c > from && c < to);
  const keys: CameraKey[] = [];
  for (const [i, start] of [from, ...cuts].entries()) {
    const end = cuts[i] ?? to;
    const shot = samples.filter((s) => s.t >= start - (i ? 0 : 1) && s.t < end + (end === to ? 1 : 0));
    if (!shot.length) continue;
    const settled = (at: number) => { const near = shot.filter((s) => s.t >= at && s.t <= at + 1); return { x: median(near.map((s) => s.x)), y: median(near.map((s) => s.y)) }; };
    let held = settled(shot[0]!.t), away: number | undefined, free = start;
    keys.push({ t: start, ...held, move: 0 });
    for (const s of shot) {
      const out = Math.abs(s.x - held.x) > DEAD_ZONE * w || Math.abs(s.y - held.y) > DEAD_ZONE * h;
      if (!out || s.t < free) { away = undefined; continue; }
      away ??= s.t;
      if (s.t - away < SETTLE - 1e-6) continue;
      held = settled(s.t);
      // Start when the subject started moving, so the camera does not lag behind.
      const t = Math.max(free, away, start);
      keys.push({ t, ...held, move: MOVE });
      free = t + MOVE; away = undefined;
    }
  }
  return keys.length ? keys : [{ t: from, x: 0.5, y: 0.5, move: 0 }];
}

/** An ffmpeg expression in t for one axis; toLocal maps source time to the stream's time. */
export function cameraExpression(keys: CameraKey[], axis: "x" | "y", toLocal: (source: number) => number, speed: number, scale: (v: number) => number): string {
  const n = (v: number) => v.toFixed(4);
  let value = scale(keys[0]![axis]), out = n(value);
  for (const k of keys.slice(1)) {
    const next = scale(k[axis]), by = next - value, at = toLocal(k.t);
    value = next;
    if (Math.abs(by) < 0.5) { value -= by; continue; }
    const p = `clip((t-(${n(at)}))/${n(k.move / speed)},0,1)`;
    out += k.move ? `+(${n(by)})*(${p}*${p}*(3-2*${p}))` : `+(${n(by)})*gte(t,${n(at)})`;
  }
  return out;
}
/** The window centre at a source time: what cameraExpression draws, as numbers. */
export function cameraAt(keys: CameraKey[], t: number): { x: number; y: number } {
  let { x, y } = keys[0]!;
  for (const [i, k] of keys.slice(1).entries()) {
    const p = k.move ? Math.min(1, Math.max(0, (t - k.t) / k.move)) : +(t >= k.t), s = p * p * (3 - 2 * p), before = keys[i]!;
    x += (k.x - before.x) * s; y += (k.y - before.y) * s;
  }
  return { x, y };
}
