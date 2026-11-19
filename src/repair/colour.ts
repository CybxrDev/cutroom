import { createHash } from "node:crypto";
import { mkdir, open, rename, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Media } from "../core/schema.ts";
import { FFMPEG } from "../core/ffmpeg.ts";
import { worker } from "../analyze/index.ts";
import { pictureFilter } from "./picture.ts";

/**
 * One correction. Zero everywhere changes nothing.
 * exposure: stops, about -2 to 2. contrast, saturation, warmth (blue to orange), tint (green to magenta): -1 to 1.
 */
export type Grade = { exposure: number; contrast: number; saturation: number; warmth: number; tint: number; /** The user's look on top, 0 to 1 of it. file is a full path. */ lut?: { file: string; strength: number } | undefined };
export const NEUTRAL: Grade = { exposure: 0, contrast: 0, saturation: 0, warmth: 0, tint: 0 };
const LIMITS = { exposure: 2, contrast: 1, saturation: 1, warmth: 1, tint: 1 } as const;
const KNOBS = Object.keys(LIMITS) as (keyof typeof LIMITS)[];
export const isNeutral = (g: Grade) => KNOBS.every((k) => Math.abs(g[k]) < 0.005) && !(g.lut && g.lut.strength > 0);
export function checkGrade(g: Partial<Grade>): Grade {
  const out = { ...NEUTRAL, ...g };
  for (const k of KNOBS) if (!Number.isFinite(out[k]) || Math.abs(out[k]) > LIMITS[k]) throw new Error(`${k} must be a number from -${LIMITS[k]} to ${LIMITS[k]}.`);
  if (out.lut && !(out.lut.strength >= 0 && out.lut.strength <= 1)) throw new Error("The look's strength must be from 0 to 1.");
  return out;
}

type Rgb = [number, number, number];
const toLinear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const toDisplay = (v: number) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const luma = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
/** Stops per channel for a warmth or tint of 1. Neither changes brightness much. */
const WARM = 0.8, TINT = 0.5;
const stops = (g: Pick<Grade, "exposure" | "warmth" | "tint">): Rgb => [g.exposure + WARM * g.warmth + TINT / 2 * g.tint, g.exposure - TINT * g.tint, g.exposure - WARM * g.warmth + TINT / 2 * g.tint];
/** Brightens or darkens linear light with black and white held in place, so nothing clips and a blown sky does not turn grey or orange. */
const bend = (x: number, stop: number) => { const k = 2 ** stop; return k * x / (1 + (k - 1) * x); };
/** The stops that take a to b on that curve. */
const between = (a: number, b: number) => { const f = (v: number) => { const x = clamp(v, 0.002, 0.98); return Math.log2(x / (1 - x)); }; return f(b) - f(a); };

/** 1 for the colour of skin of any darkness, falling to 0 away from it. Skin differs in brightness far more than in hue. */
export function skinLikeness([r, g, b]: Rgb): number {
  const y = luma([r, g, b]), cb = (b - y) / 1.8556, cr = (r - y) / 1.5748, amount = Math.hypot(cb, cr);
  if (amount < 0.02) return 0;
  return clamp(1.6 - Math.abs(skinAngle([r, g, b])) / 18) * clamp((amount - 0.02) / 0.03) * clamp((0.42 - amount) / 0.1);
}
/** Degrees off the line that skin follows on a vectorscope; positive is towards yellow, negative towards magenta. Display values. */
export function skinAngle([r, g, b]: Rgb): number {
  const y = luma([r, g, b]);
  return Math.atan2((r - y) / 1.5748, (b - y) / 1.8556) * 180 / Math.PI - 123;
}

/** The correction for one colour, display values in and out. */
export function applyGrade(rgb: Rgb, g: Grade): Rgb {
  const s = stops(g);
  let c = rgb.map((v, i) => toDisplay(bend(toLinear(clamp(v)), s[i]!))) as Rgb;
  if (g.contrast) {
    const y = luma(c), k = 2 ** (g.contrast * 0.9), pivot = 0.42;
    // An S-curve that keeps black and white, worked out on brightness so that hue and skin stay put.
    const to = y < pivot ? pivot * (y / pivot) ** k : 1 - (1 - pivot) * ((1 - y) / (1 - pivot)) ** k;
    c = c.map((v) => y > 1e-4 ? v * (1 + (to / y - 1) * (y < pivot ? 1 : (1 - v) / Math.max(1e-4, 1 - y))) : v) as Rgb;
  }
  if (g.saturation) {
    const y = luma(c), much = g.saturation > 0 ? g.saturation * (1 - 0.65 * skinLikeness(c)) * 0.8 : g.saturation;
    c = c.map((v) => y + (v - y) * (1 + much)) as Rgb;
  }
  return c.map((v) => clamp(v)) as Rgb;
}

// ---------- the user's look ----------

export type Cube = { size: number; values: Float32Array; title: string };
const MAX_CUBE = 12_000_000;
/**
 * Reads a .cube file that anyone may have made. It is only ever parsed here as numbers; ffmpeg is given a file that Cutroom writes itself.
 */
export async function readCube(file: string): Promise<Cube> {
  const name = basename(file), bad = (why: string) => new Error(`"${name}" cannot be used as a look: ${why}. Export it again as a 3D .cube file with 17, 33 or 65 points.`);
  const handle = await open(file, "r").catch(() => { throw new Error(`Cannot open the look file ${file}. Check the path.`); });
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw bad("it is not a file");
    if (info.size > MAX_CUBE) throw bad(`it is ${Math.round(info.size / 1e6)}MB, more than any real look needs`);
    text = (await handle.readFile()).toString("latin1");
  } finally { await handle.close(); }
  if (text.includes("\0")) throw bad("it is not text");
  let size = 0, n = 0, low: number[] = [0, 0, 0], high: number[] = [1, 1, 1], values = new Float32Array(0);
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || /^TITLE\b/i.test(line)) continue;
    const [word, ...rest] = line.split(/\s+/) as [string, ...string[]];
    if (/^[A-Z]/i.test(word) && !/^(inf|nan)/i.test(word)) {
      const nums = rest.map(Number);
      if (word === "LUT_3D_SIZE") {
        size = nums[0]!;
        if (values.length || !Number.isInteger(size) || size < 2 || size > 65) throw bad("its LUT_3D_SIZE is not a single whole number from 2 to 65");
        values = new Float32Array(size ** 3 * 3);
      } else if (word === "LUT_1D_SIZE") throw bad("it is a 1D curve, not a 3D look");
      else if (word === "DOMAIN_MIN" || word === "DOMAIN_MAX" || word === "LUT_3D_INPUT_RANGE") {
        const [a, b] = word === "LUT_3D_INPUT_RANGE" ? [Array(3).fill(nums[0]), Array(3).fill(nums[1])] : word === "DOMAIN_MIN" ? [nums, high] : [low, nums];
        if (a.length !== 3 || b.length !== 3 || ![...a, ...b].every((v) => Number.isFinite(v) && Math.abs(v) <= 100)) throw bad(`its ${word} line is wrong`);
        low = a; high = b;
      } else throw bad(`it has an unknown line, "${word.slice(0, 30)}"`);
      continue;
    }
    if (!size) throw bad("numbers come before LUT_3D_SIZE");
    const v = [word, ...rest].map(Number);
    if (v.length !== 3 || !v.every((x) => Number.isFinite(x) && Math.abs(x) <= 100)) throw bad(`line ${n + 1} of its table is not three numbers`);
    if (n >= size ** 3) throw bad("its table is longer than LUT_3D_SIZE says");
    values.set(v.map((x) => clamp(x)), n++ * 3);
  }
  if (!size) throw bad("it has no LUT_3D_SIZE");
  if (n !== size ** 3) throw bad(`its table has ${n} colours instead of ${size ** 3}`);
  if (low.some((v, i) => Math.abs(v) > 1e-6 || Math.abs(high[i]! - 1) > 1e-6)) throw bad("it expects a colour range other than 0 to 1, as looks for log or HDR footage do");
  return { size, values, title: name.replace(/\.cube$/i, "") };
}
export function sampleCube({ size, values }: Cube, rgb: Rgb): Rgb {
  const at = rgb.map((v) => clamp(v) * (size - 1)), base = at.map((v) => Math.min(size - 2, Math.floor(v))), f = at.map((v, i) => v - base[i]!), out: Rgb = [0, 0, 0];
  for (let k = 0; k < 8; k++) {
    const [r, g, b] = [k & 1, k >> 1 & 1, k >> 2] as Rgb, w = (r ? f[0]! : 1 - f[0]!) * (g ? f[1]! : 1 - f[1]!) * (b ? f[2]! : 1 - f[2]!);
    if (!w) continue;
    const i = 3 * (base[0]! + r + size * (base[1]! + g + size * (base[2]! + b)));
    for (let c = 0; c < 3; c++) out[c]! += w * values[i + c]!;
  }
  return out;
}
/** What to tell the user about a look before it is used on their footage. */
export function cubeWarnings(cube: Cube): string[] {
  const grey = (v: number) => luma(sampleCube(cube, [v, v, v])), out: string[] = [];
  // Log footage keeps black near 0.1 and white near 0.7 and its conversion stretches that.
  if (grey(0.12) < 0.03 && grey(0.65) > 0.85) out.push("This look seems made for log footage (it adds a lot of contrast). On ordinary footage it will crush shadows and blow out faces.");
  const skin = sampleCube(cube, [0.78, 0.58, 0.47]), dark = sampleCube(cube, [0.42, 0.27, 0.2]);
  if ([skin, dark].some((c) => Math.abs(skinAngle(c)) > 14)) out.push("This look moves skin colours a lot. Use a lower strength on people.");
  return out;
}

/** Keeps a look with the project: checked, and written afresh as plain numbers. Returns its name for a grade. */
export async function saveLook(dir: string, file: string): Promise<{ name: string; warnings: string[] }> {
  const cube = await readCube(file), rows = Array.from({ length: cube.size ** 3 }, (_, i) => Array.from(cube.values.subarray(i * 3, i * 3 + 3), (v) => v.toFixed(6)).join(" "));
  const text = `LUT_3D_SIZE ${cube.size}\n${rows.join("\n")}\n`, slug = cube.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "look";
  const name = `look-${slug}-${createHash("sha256").update(text).digest("hex").slice(0, 8)}.cube`, to = join(dir, name);
  if (!existsSync(to)) { await mkdir(dir, { recursive: true }); const tmp = `${to}.${randomUUID()}.tmp`; await writeFile(tmp, text); await rename(tmp, to); }
  return { name, warnings: cubeWarnings(cube) };
}

// ---------- to ffmpeg ----------

const POINTS = 33;
/** The whole correction as one table, so the renderer needs a single fast filter whatever is combined. */
export function gradeTable(g: Grade, cube?: Cube): string {
  const lines = [`LUT_3D_SIZE ${POINTS}`];
  for (let b = 0; b < POINTS; b++) for (let gr = 0; gr < POINTS; gr++) for (let r = 0; r < POINTS; r++) {
    let c = applyGrade([r / (POINTS - 1), gr / (POINTS - 1), b / (POINTS - 1)], g);
    if (cube && g.lut) { const look = sampleCube(cube, c); c = c.map((v, i) => v + (look[i]! - v) * g.lut!.strength) as Rgb; }
    lines.push(c.map((v) => v.toFixed(6)).join(" "));
  }
  return lines.join("\n") + "\n";
}
/** Writes the table and returns its name, which is always hex digits and safe in a filter graph. ffmpeg must run with `dir` as its folder. */
export async function gradeFile(dir: string, grade: Grade): Promise<string> {
  const g = checkGrade(grade), cube = g.lut && g.lut.strength > 0 ? await readCube(g.lut.file) : undefined, table = gradeTable(g, cube);
  const name = `${createHash("sha256").update(table).digest("hex").slice(0, 16)}.cube`;
  const now = new Date();
  // Its time says when it was last used, for clearing out old ones.
  if (!await utimes(join(dir, name), now, now).then(() => true, () => false)) {
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `${name}.${randomUUID()}.tmp`);
    await writeFile(tmp, table); await rename(tmp, join(dir, name));
  }
  return name;
}
/** Takes and gives bt709 yuv420p, or yuva420p with alpha. Ten bits in between avoid bands in skies and walls. */
export function gradeFilter(name: string, alpha = false): string {
  if (!/^[0-9a-f]{16}\.cube$/.test(name)) throw new Error("Internal error: unexpected colour table name.");
  return `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,zscale=m=gbr:r=pc,format=${alpha ? "gbrap10le" : "gbrp10le"},lut3d=${name}:interp=tetrahedral,zscale=m=709:r=tv:d=ordered,format=${alpha ? "yuva420p" : "yuv420p"}`;
}

// ---------- measuring and suggesting ----------

export type ColourSample = { t: number; /** Brightness of the 2nd, 25th, 50th, 75th and 98th percentile. */ light: number[]; blown: number; /** Linear light of the middle tones. */ mean: Rgb; skin?: Rgb };
export type Colour = { samples: ColourSample[] };
/** Looks at frames spread over a stretch. `source` may be the preview copy. */
export const measureColour = (media: Media, source: string, range: { start: number; end: number }, o: { samples?: number; signal?: AbortSignal } = {}) => {
  const k = 640 / Math.max(media.width!, media.height!), w = Math.round(media.width! * k / 2) * 2, h = Math.round(media.height! * k / 2) * 2;
  return worker<Colour>("colours", [FFMPEG, source, String(range.start), String(range.end - range.start), String(o.samples ?? 12), String(w), String(h), pictureFilter(media, source, w, h, "area")], { signal: o.signal });
};
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2 : 0; };
const middle = (v: Rgb[]) => [0, 1, 2].map((i) => median(v.map((c) => c[i]!))) as Rgb;
const spread = (v: number[]) => { const m = median(v); return median(v.map((x) => Math.abs(x - m))) * 1.48; };
const round = (v: number) => Math.round(v * 100) / 100 || 0;
const display = (c: Rgb) => c.map(toDisplay) as Rgb;

export type Suggestion = { grade: Grade; sure: "high" | "medium" | "low"; worthIt: boolean; why: string[] };
const skins = (c: Colour) => c.samples.flatMap((s) => s.skin ? [s.skin] : []);
/** Pulls warmth and tint back until skin stays within a natural hue, however strongly the numbers argue for more. */
function keepSkin(g: Grade, skin: Rgb, why: string[]): Grade {
  const off = Math.abs(skinAngle(display(skin)));
  for (let k = 1; k > 0.05; k -= 0.1) {
    const t = { ...g, warmth: g.warmth * k, tint: g.tint * k }, now = Math.abs(skinAngle(applyGrade(display(skin), t)));
    if (now <= Math.max(12, off)) { if (k < 1) why.push("Held back so that skin keeps a natural colour."); return t; }
  }
  return { ...g, warmth: 0, tint: 0 };
}
const finish = (g: Grade): Grade => ({ ...g, exposure: round(g.exposure), warmth: round(g.warmth), tint: round(g.tint), saturation: Math.abs(g.saturation) < 0.05 ? 0 : round(g.saturation) });
const small = (g: Grade) => Math.abs(g.saturation) < 0.08 && Math.abs(g.exposure) < 0.12 && Math.abs(g.warmth) < 0.06 && Math.abs(g.tint) < 0.08;

/** What would make `clip` look like `reference`. A suggestion: show it before using it. */
export function suggestMatch(clip: Colour, reference: Colour): Suggestion {
  const a = skins(clip), b = skins(reference), why: string[] = [];
  const enough = (n: number, c: Colour) => n >= 3 && n >= 0.4 * c.samples.length, faces = enough(a.length, clip) && enough(b.length, reference);
  const from = faces ? middle(a) : middle(clip.samples.map((s) => s.mean)), to = faces ? middle(b) : middle(reference.samples.map((s) => s.mean));
  const [r, g, bl] = from.map((v, i) => between(v, to[i]!)) as Rgb;
  // The three channel shifts, told as brightness, warmth and tint.
  const exposure = (r + g + bl) / 3, warmth = (r - bl) / (2 * WARM), tint = ((r + bl) / 2 - g) / (1.5 * TINT);
  // Without a face the two pictures may simply show different things, so only part of the difference is light.
  const part = faces ? 0.9 : 0.5, most = faces ? { e: 1.1, w: 0.45, t: 0.35 } : { e: 0.6, w: 0.2, t: 0.12 };
  const limit = (v: number, m: number) => { const x = v * part; return Math.abs(x) > m ? Math.sign(x) * m : x; };
  let grade: Grade = { ...NEUTRAL, exposure: limit(exposure, most.e), warmth: limit(warmth, most.w), tint: limit(tint, most.t) };
  why.push(faces ? "Compared the skin of the face in both clips." : "No face in both clips, so only the overall light was compared and half of the difference is suggested. If the clips show different things, trust your eyes over this.");
  const far = Math.abs(exposure * part) > most.e || Math.abs(warmth * part) > most.w || Math.abs(tint * part) > most.t;
  if (far) why.push("The clips differ by more than a modest correction can hide, so they will not match completely.");
  if (faces) {
    grade = keepSkin(grade, from, why);
    // Darkening strengthens colour, and phones differ in how vivid they draw a face.
    const vivid = (c: Rgb) => { const y = luma(c); return Math.hypot((c[2] - y) / 1.8556, (c[0] - y) / 1.5748) / Math.max(0.1, y); };
    grade.saturation = clamp((vivid(display(to)) / Math.max(0.01, vivid(applyGrade(display(from), grade))) - 1) * 0.8, -0.35, 0.15);
  }
  const light = (c: Colour) => (faces ? c.samples.flatMap((s) => s.skin ? [Math.log2(luma(s.skin))] : []) : c.samples.map((s) => Math.log2(Math.max(0.002, luma(s.mean)))));
  const drift = Math.max(spread(light(clip)), spread(light(reference)));
  // What suits the bright part of such a clip would ruin the dark part.
  if (drift > 0.35) grade.exposure *= Math.max(0.5, 0.35 / drift);
  if (drift > 0.35) why.push(`The light changes inside a clip by about ${drift.toFixed(1)} stops; one correction cannot follow that. Split the clip where it changes.`);
  grade = finish(grade);
  const worthIt = !small(grade);
  if (!worthIt) why.push("The clips already match closely; leave them.");
  return { grade: worthIt ? grade : NEUTRAL, sure: !faces || far && drift > 0.35 ? "low" : far || drift > 0.35 || a.length < 5 || b.length < 5 ? "medium" : "high", worthIt, why };
}

/** A modest correction for one clip on its own: too dark, too flat, or a cast on the skin. Leaves pictures that are dark or coloured on purpose alone. */
export function suggestFix(clip: Colour): Suggestion {
  const why: string[] = [], at = (i: number) => median(clip.samples.map((s) => s.light[i]!)), black = at(0), mid = at(2), white = at(4), found = skins(clip);
  let grade: Grade = { ...NEUTRAL }, sure: Suggestion["sure"] = "medium";
  // Judged by the brightest parts, never by how dark the skin is.
  if (white < 0.72 && mid < 0.45) {
    grade.exposure = Math.min(0.7, 0.6 * between(toLinear(white), toLinear(0.85)));
    why.push(`Underexposed: even the brightest parts reach only ${Math.round(white * 100)}% of white.`);
    if (mid < 0.2) { sure = "low"; grade.exposure *= 0.6; why.push("The picture is very dark overall, which may be intended (night, a game, a moody shot)."); }
  } else if (mid > 0.72 && at(1) > 0.5) { grade.exposure = -Math.min(0.6, 0.6 * between(toLinear(0.6), toLinear(mid))); why.push("Bright and washed out. Areas that are fully white cannot be brought back."); }
  if (white - black < 0.55) { grade.contrast = round(Math.min(0.35, (0.55 - (white - black)) * 1.2)); why.push("Flat: little difference between dark and bright."); }
  if (found.length >= 3) {
    const skin = middle(found), off = skinAngle(display(skin)), y = luma(display(skin)), [r, , b] = display(skin), strong = (r - b) / Math.max(0.05, y);
    if (Math.abs(off) > 14 && strong > -0.1) {
      let best = { ...grade }, least = Math.abs(off);
      // The smallest move that brings skin back near its line.
      for (let w = -0.2; w <= 0.201; w += 0.05) for (let t = -0.2; t <= 0.201; t += 0.05) {
        const left = Math.abs(skinAngle(applyGrade(display(skin), { ...grade, warmth: w, tint: t }))) + 12 * Math.hypot(w, t);
        if (left < least - 0.01) { least = left; best = { ...grade, warmth: w, tint: t }; }
      }
      grade = best; why.push(`Skin is ${off > 0 ? "greenish or yellow" : "pinkish or purple"}. If that is coloured light in the room, leave it.`);
      if (Math.abs(off) > 40) sure = "low";
    }
  }
  grade = finish(grade);
  const worthIt = !small(grade) || grade.contrast >= 0.08;
  if (!worthIt) why.push("Light and colour look fine; leave them.");
  return { grade: worthIt ? grade : NEUTRAL, sure, worthIt, why };
}
