import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const RATE = 48_000;
/** Deterministic noise, so a cached sound never differs from a fresh one. */
const noise = () => { let s = 12345; return () => { s = (s * 48271) % 2147483647; return s / 1073741823.5 - 1; }; };
const TAU = Math.PI * 2;
const make = (seconds: number, f: (t: number, p: number) => number) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => f(i / RATE, i / RATE / seconds));
/** A tone whose frequency changes over time needs its phase accumulated. */
const sweep = () => { let phase = 0; return (hz: number) => Math.sin(phase += TAU * hz / RATE); };
/** Two-pole band-pass with a movable centre. */
const band = () => { let low = 0, mid = 0; return (x: number, hz: number, q: number) => { const f = 2 * Math.sin(Math.PI * Math.min(hz, RATE / 7) / RATE); low += f * mid; mid += f * (x - low - q * mid); return mid; }; };

/** A square-like tone as old consoles made it, without the harshest overtones. */
const chip = () => { let phase = 0; return (hz: number) => { phase += TAU * hz / RATE; return [1, 3, 5, 7].reduce((v, k) => v + Math.sin(phase * k) / k, 0); }; };
/** Notes one after another: [start, length, hz]. Each fades in and out, so no step clicks. */
const notes = (t: number, list: [number, number, number][], tone: (hz: number, t: number) => number, decay = 6) =>
  list.reduce((v, [at, long, hz]) => { const x = t - at; return x < 0 || x > long ? v : v + tone(hz, x) * Math.min(1, x / 0.003, (long - x) / 0.008) * Math.exp(-x * decay); }, 0);

const SOUNDS: Record<string, () => Float32Array> = {
  whoosh: () => { const n = noise(), b = band(); return make(0.5, (_, p) => b(n(), 300 + 3800 * Math.sin(Math.PI * p) ** 2, 0.5) * Math.sin(Math.PI * p ** 0.8) ** 2); },
  pop: () => { const s = sweep(); return make(0.11, (t, p) => s(320 + 700 * p) * Math.min(1, t / 0.002) * (1 - p) ** 2.5); },
  click: () => { const n = noise(); return make(0.03, (t) => (n() * Math.exp(-t * 900) + 0.6 * Math.sin(TAU * 2300 * t) * Math.exp(-t * 260))); },
  riser: () => { const n = noise(), b = band(), s = sweep(); return make(1.6, (_, p) => (b(n(), 250 + 5200 * p ** 2, 0.35) + 0.22 * s(110 + 520 * p ** 2)) * p ** 1.8 * Math.min(1, (1 - p) / 0.015)); },
  impact: () => { const n = noise(), b = band(), s = sweep(); return make(1.1, (t) => s(42 + 110 * Math.exp(-t * 22)) * Math.exp(-t * 4.2) + 0.5 * b(n(), 900 * Math.exp(-t * 9) + 80, 0.8) * Math.exp(-t * 14)); },
  coin: () => { const s = chip(); return make(0.55, (t) => s(t < 0.075 ? 988 : 1319) * Math.min(1, t / 0.002) * (t < 0.075 ? 1 : Math.exp(-(t - 0.075) * 7))); },
  jump: () => { const s = chip(); return make(0.24, (t, p) => s(210 + 520 * p ** 0.7) * Math.min(1, t / 0.003) * (1 - p) ** 0.8); },
  success: () => make(1.1, (t) => notes(t, [[0, 0.9, 523], [0.09, 0.9, 659], [0.18, 0.9, 784], [0.27, 0.83, 1047]], (hz, x) => Math.sin(TAU * hz * x) + 0.3 * Math.sin(TAU * hz * 2 * x), 5)),
  error: () => { const s = chip(), low = chip(); return make(0.42, (t) => { const x = t % 0.21; return x > 0.15 ? 0 * (s(155) + low(116)) : (s(155) + 0.7 * low(116)) * Math.min(1, x / 0.004, (0.15 - x) / 0.01); }); },
  // The falling "wah wah wah waaah" of a joke that did not land.
  fail: () => { let phase = 0; return make(2.1, (t) => { const i = Math.min(3, Math.floor(t / 0.36)), x = t - i * 0.36, long = i === 3 ? 1.02 : 0.34, hz = [311, 294, 277, 262][i]! * (i === 3 ? 1 + 0.018 * Math.sin(TAU * 6 * x) - 0.05 * x : 1);
    phase += TAU * hz / RATE; const open = 2 + 6 * Math.sin(Math.PI * Math.min(1, x / long)); let v = 0; for (let k = 1; k <= 9; k++) v += Math.sin(phase * k) / k * Math.exp(-((k - open) ** 2) / 14); return x > long ? 0 : v * Math.min(1, x / 0.03, (long - x) / 0.06); }); },
  boom: () => { const n = noise(), b = band(), s = sweep(); return make(2.4, (t) => s(31 + 48 * Math.exp(-t * 9)) * Math.min(1, t / 0.004) * Math.exp(-t * 1.7) + 0.35 * b(n(), 160 * Math.exp(-t * 2) + 60, 0.7) * Math.exp(-t * 2.6)); },
  glitch: () => { const n = noise(), pick = noise(), s = chip(); let hold = 0, hz = 400, on = 1; return make(0.38, (t, p) => { const step = Math.floor(t / 0.021); if (step !== hold) { hold = step; hz = 160 + 2600 * Math.abs(pick()); on = pick() > -0.45 ? 1 : 0; } const x = t % 0.021; return on * (0.6 * s(hz) + 0.5 * n()) * Math.min(1, x / 0.0008, (0.021 - x) / 0.0008) * Math.min(1, (1 - p) / 0.05); }); },
  typing: () => { const n = noise(), gap = noise(), hits: [number, number][] = []; for (let t = 0.01; t < 1.05; t += 0.075 + 0.05 * Math.abs(gap())) hits.push([t, 0.6 + 0.4 * Math.abs(gap())]);
    return make(1.2, (t) => hits.reduce((v, [at, loud]) => { const x = t - at; return x < 0 || x > 0.05 ? v : v + loud * (n() * Math.exp(-x * 420) + 0.5 * Math.sin(TAU * (1500 + 500 * loud) * x) * Math.exp(-x * 200)); }, 0)); },
  shutter: () => { const n = noise(), b = band(); return make(0.2, (t) => b(n(), 3600, 0.9) * [0, 0.075].reduce((v, at) => (t < at ? v : v + Math.exp(-(t - at) * 130)), 0)); },
  tick: () => make(0.05, (t) => Math.sin(TAU * 3100 * t) * Math.min(1, t / 0.0005) * Math.exp(-t * 170) + 0.4 * Math.sin(TAU * 1250 * t) * Math.exp(-t * 120)),
  ding: () => make(1.4, (t) => Math.min(1, t / 0.002) * [[1, 1, 3], [2.76, 0.45, 5], [5.4, 0.2, 9]].reduce((v, [m, a, d]) => v + a! * Math.sin(TAU * 1175 * m! * t) * Math.exp(-t * d!), 0)),
};
export const SFX = Object.keys(SOUNDS);

/** Small steady randomness: the same seed always gives the same row of numbers, from 0 to 1. */
const dice = (seed: number) => { let s = (seed * 7919 + 17) % 2147483647 || 1; for (let i = 0; i < 5; i++) s = (s * 48271) % 2147483647; return () => (s = (s * 48271) % 2147483647) / 2147483647; };
/** What tells one kind of key from another: length, the pitch of its body, how long that rings, how bright the click is, and how much it rattles. */
type Key = { seconds: number; body: number; ring: number; click: number; rattle: number; weight: number };
const KEY: Record<string, Key & { variants: number }> = {
  key: { variants: 24, seconds: 0.15, body: 255, ring: 1, click: 1, rattle: 0.2, weight: 0.8 },
  space: { variants: 6, seconds: 0.19, body: 150, ring: 1.7, click: 0.6, rattle: 0.5, weight: 0.95 },
  return: { variants: 4, seconds: 0.24, body: 118, ring: 2.1, click: 0.85, rattle: 0.6, weight: 1.15 },
};
/** One press of a mechanical key: the cap is touched, the switch hits the plate a few milliseconds later, and the key comes up again. */
function press(k: Key, seed: number): Float32Array {
  const r = dice(seed), n = noise(), click = band(), plate = band(), up = band(), vary = (by: number) => 1 + by * (r() * 2 - 1);
  for (let i = Math.floor(r() * 5000); i > 0; i--) n();
  const f = k.body * vary(0.13), f2 = f * 3.1 * vary(0.1), f3 = 1900 * vary(0.2), bright = 3600 * vary(0.25), low = 1150 * vary(0.2), land = 0.0065 * vary(0.35), lift = (k.seconds * 0.55) * vary(0.18), soft = 0.75 + 0.25 * r();
  const from = (t: number, at: number, attack: number, decay: number) => (t < at ? 0 : Math.min(1, (t - at) / attack) * Math.exp(-(t - at) * decay));
  return make(k.seconds, (t) => {
    const x = n(), hit = t - land;
    return 1.15 * k.click * click(x, bright, 0.7) * from(t, 0, 0.0003, 420) + 1.5 * soft * plate(x, low, 0.6) * from(t, land, 0.0005, 170 / k.ring)
      + 0.42 * Math.sin(TAU * f * hit) * from(t, land, 0.001, 62 / k.ring) + 0.3 * Math.sin(TAU * f2 * hit) * from(t, land, 0.0007, 120 / k.ring) + 0.22 * k.click * Math.sin(TAU * f3 * hit) * from(t, land, 0.0005, 230)
      + (0.16 + 0.2 * k.rattle) * up(x, bright * 0.8, 0.8) * from(t, lift, 0.0006, 330) + 0.16 * k.rattle * Math.sin(TAU * f2 * 1.5 * (t - lift)) * from(t, lift, 0.001, 150);
  });
}
/** Heard only in scenes: a sent message, rising and soft. */
const SEND = () => { const n = noise(), b = band(), s = sweep(); return make(0.34, (t, p) => (0.5 * b(n(), 700 + 3200 * p ** 1.4, 0.45) + 0.45 * s(380 + 620 * p ** 0.8)) * Math.sin(Math.PI * p ** 0.55) ** 2); };

const BUZZY = new Set(["coin", "jump", "error", "glitch"]);

/** Writes a built-in sound as mono 48kHz float and returns its path, or undefined if the name is not built in. */
export async function sfxFile(name: string, dir: string): Promise<string | undefined> {
  if (!Object.hasOwn(SOUNDS, name)) return undefined;
  const file = join(dir, `${name}-2.f32`);
  if (existsSync(file)) return file;
  const data = SOUNDS[name]!(), peak = data.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  // Peaks alone would make the buzzing console tones far louder than the rest. The last few milliseconds fade, so nothing ends in a click.
  const level = (BUZZY.has(name) ? 0.34 : 0.7) / peak;
  for (let i = 0; i < data.length; i++) data[i]! *= level * Math.min(1, (data.length - 1 - i) / 240);
  await mkdir(dir, { recursive: true });
  await writeFile(file, new Uint8Array(data.buffer));
  return file;
}

// ---- Sounds that scenes make

/** What a scene may play. key, space and return are a new variation at every press. */
export const SCENE_SOUNDS = [...Object.keys(KEY), "send", ...SFX];
export type SceneSound = { sound: string; at: number; volume: number; pan: number };
/** A scene is not trusted: its list is short, its names are known, and none of it is loud. */
const MOST = 600;
export const SceneSounds = z.array(z.object({ sound: z.enum(SCENE_SOUNDS as [string, ...string[]]), at: z.number().min(0).max(3600), volume: z.number().min(0).max(1), pan: z.number().min(-1).max(1) })).max(MOST);
/** The list as a scene page gave it, checked. Throws words of ours only. */
export function sceneSounds(raw: unknown, name: string): SceneSound[] {
  const r = SceneSounds.safeParse(raw);
  if (r.success) return r.data;
  if (Array.isArray(raw) && raw.length > MOST) throw new Error(`${name} asks for ${raw.length} sounds. The most is ${MOST}.`);
  throw new Error(`${name} asks for a sound that cannot be played. Give cutroom.sound a name, a time in seconds from the start, and a volume and pan in range. Names: ${SCENE_SOUNDS.join(", ")}.`);
}

const pressed = new Map<string, Float32Array[]>();
/** All variations of a key at one loudness, so that no press sticks out. */
const presses = (kind: string) => { let all = pressed.get(kind); if (!all) { const k = KEY[kind]!; pressed.set(kind, all = Array.from({ length: k.variants }, (_, i) => levelled(press(k, i * 31 + k.body), 0.4 * k.weight))); } return all; };
/** Brought to a peak, with the last milliseconds faded, so that nothing ends in a click. */
const levelled = (x: Float32Array, to: number) => { const top = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1; return x.map((v, i) => v * to / top * Math.min(1, (x.length - 1 - i) / 240)); };
const others = new Map<string, Float32Array>();
const played = (name: string) => { let x = others.get(name); if (!x) others.set(name, x = levelled((name === "send" ? SEND : SOUNDS[name]!)(), BUZZY.has(name) ? 0.34 : 0.7)); return x; };

/** Mixes the sounds of one scene to stereo samples: at most `seconds` long, the same every time, and never clipping. Undefined when there is nothing to hear. */
export function mixScene(sounds: SceneSound[], seconds: number, volume: number): Float32Array | undefined {
  const list = sounds.filter((s) => s.volume > 0 && s.at < seconds && volume > 0).sort((a, b) => a.at - b.at), limit = Math.round(seconds * RATE), r = dice(list.length + 3), recent = new Map<string, number[]>();
  if (!list.length) return undefined;
  const parts = list.map((s) => {
    let data: Float32Array, gain = s.volume;
    if (Object.hasOwn(KEY, s.sound)) {
      const all = presses(s.sound), last = recent.get(s.sound) ?? [], free = all.map((_, i) => i).filter((i) => !last.includes(i)), i = free[Math.floor(r() * free.length)]!;
      // A key does not come back until half of the others were heard, and no two are pressed equally hard.
      recent.set(s.sound, [...last, i].slice(-Math.floor(all.length / 2)));
      data = all[i]!; gain *= 10 ** ((r() * 4 - 2) / 20);
    } else data = played(s.sound);
    return { data, start: Math.round(s.at * RATE), left: gain * volume * Math.min(1, 1 - s.pan), right: gain * volume * Math.min(1, 1 + s.pan) };
  });
  const length = Math.min(limit, Math.max(...parts.map((p) => p.start + p.data.length))), out = new Float32Array(length * 2);
  for (const p of parts) for (let i = 0, n = Math.min(p.data.length, length - p.start); i < n; i++) { out[(p.start + i) * 2]! += p.data[i]! * p.left; out[(p.start + i) * 2 + 1]! += p.data[i]! * p.right; }
  const top = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0), down = Math.min(1, 0.89 / (top || 1));
  // Where the edit ends before the last sound does, it fades.
  for (let i = 0; i < length; i++) { const k = down * Math.min(1, (length - 1 - i) / 240); out[i * 2]! *= k; out[i * 2 + 1]! *= k; }
  return out;
}
