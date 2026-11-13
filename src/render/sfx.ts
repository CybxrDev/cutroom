import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const RATE = 48_000;
/** Deterministic noise, so a cached sound never differs from a fresh one. */
const noise = () => { let s = 12345; return () => { s = (s * 48271) % 2147483647; return s / 1073741823.5 - 1; }; };
const TAU = Math.PI * 2;
const make = (seconds: number, f: (t: number, p: number) => number) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => f(i / RATE, i / RATE / seconds));
/** A tone whose frequency changes over time needs its phase accumulated. */
const sweep = () => { let phase = 0; return (hz: number) => Math.sin(phase += TAU * hz / RATE); };
/** Two-pole band-pass with a movable centre. */
const band = () => { let low = 0, mid = 0; return (x: number, hz: number, q: number) => { const f = 2 * Math.sin(Math.PI * Math.min(hz, RATE / 7) / RATE); low += f * mid; mid += f * (x - low - q * mid); return mid; }; };

const SOUNDS: Record<string, () => Float32Array> = {
  whoosh: () => { const n = noise(), b = band(); return make(0.5, (_, p) => b(n(), 300 + 3800 * Math.sin(Math.PI * p) ** 2, 0.5) * Math.sin(Math.PI * p ** 0.8) ** 2); },
  pop: () => { const s = sweep(); return make(0.11, (t, p) => s(320 + 700 * p) * Math.min(1, t / 0.002) * (1 - p) ** 2.5); },
  click: () => { const n = noise(); return make(0.03, (t) => (n() * Math.exp(-t * 900) + 0.6 * Math.sin(TAU * 2300 * t) * Math.exp(-t * 260))); },
  riser: () => { const n = noise(), b = band(), s = sweep(); return make(1.6, (_, p) => (b(n(), 250 + 5200 * p ** 2, 0.35) + 0.22 * s(110 + 520 * p ** 2)) * p ** 1.8 * Math.min(1, (1 - p) / 0.015)); },
  impact: () => { const n = noise(), b = band(), s = sweep(); return make(1.1, (t) => s(42 + 110 * Math.exp(-t * 22)) * Math.exp(-t * 4.2) + 0.5 * b(n(), 900 * Math.exp(-t * 9) + 80, 0.8) * Math.exp(-t * 14)); },
  ding: () => make(1.4, (t) => Math.min(1, t / 0.002) * [[1, 1, 3], [2.76, 0.45, 5], [5.4, 0.2, 9]].reduce((v, [m, a, d]) => v + a! * Math.sin(TAU * 1175 * m! * t) * Math.exp(-t * d!), 0)),
};
export const SFX = Object.keys(SOUNDS);

/** Writes a built-in sound as mono 48kHz float and returns its path, or undefined if the name is not built in. */
export async function sfxFile(name: string, dir: string): Promise<string | undefined> {
  if (!Object.hasOwn(SOUNDS, name)) return undefined;
  const file = join(dir, `${name}-1.f32`);
  if (existsSync(file)) return file;
  const data = SOUNDS[name]!(), peak = data.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  for (let i = 0; i < data.length; i++) data[i]! *= 0.7 / peak;
  await mkdir(dir, { recursive: true });
  await writeFile(file, new Uint8Array(data.buffer));
  return file;
}
