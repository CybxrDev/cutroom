import { open } from "node:fs/promises";
import type { Media, Word } from "../core/schema.ts";
import { FFMPEG, run, SAFE_INPUT } from "../core/ffmpeg.ts";

/** What the viewer hears instead of a word. */
export type MaskSound = "bleep" | "mute";
export type MaskSpan = { word: string; start: number; end: number };

const STEP = 0.005;
/** Loudness of a short stretch in 5ms steps, in dB, from source time `from`. */
async function loudness(media: Media, from: number, to: number, signal?: AbortSignal): Promise<{ from: number; db: number[] }> {
  const RATE = 16_000, start = Math.max(0, from), size = RATE * STEP;
  const { stdout } = await run(FFMPEG, ["-v", "error", "-nostdin", "-ss", start.toFixed(4), "-t", (to - start).toFixed(4), ...SAFE_INPUT, "-i", media.path, "-map", `0:a:${media.voiceTrack ?? media.audioTracks?.[0]?.index ?? 0}`,
    "-af", `aresample=${RATE}:async=1:first_pts=0,highpass=f=80`, "-ac", "1", "-f", "s16le", "-"], { signal });
  const pcm = new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + (stdout.length & ~1)));
  return { from: start, db: Array.from({ length: Math.floor(pcm.length / size) }, (_, i) => { let n = 0; for (let k = i * size; k < (i + 1) * size; k++) n += pcm[k]! ** 2; return 10 * Math.log10(n / size / 32768 ** 2 + 1e-9); }) };
}
/** The quietest instant between a and b. */
function quietest(l: { from: number; db: number[] }, a: number, b: number): number {
  let at = (a + b) / 2, least = Infinity;
  for (let i = 0; i < l.db.length; i++) {
    const t = l.from + (i + 0.5) * STEP;
    if (t < a || t > b) continue;
    // Smoothed over 15ms, and nearer the middle wins among equals.
    const v = ((l.db[i - 1] ?? l.db[i]!) + l.db[i]! + (l.db[i + 1] ?? l.db[i]!)) / 3 + 20 * Math.abs(t - (a + b) / 2);
    if (v < least) { least = v; at = t; }
  }
  return at;
}

/**
 * Source times to cover so that a word cannot be made out and its neighbours stay whole. In a pause the cover reaches a little past the word, whose
 * first and last sounds are often quieter than the recognizer notices; where words run together it ends at the quietest instant between them.
 */
export async function maskSpans(media: Media, words: Word[], ids: string[], o: { signal?: AbortSignal } = {}): Promise<MaskSpan[]> {
  const out: MaskSpan[] = [];
  for (const id of new Set(ids)) {
    const i = words.findIndex((w) => w.id === id);
    if (i < 0) throw new Error(`Word "${id}" is not in the transcript of "${media.id}". Read the transcript for word ids.`);
    const w = words[i]!, before = words[i - 1]?.end ?? 0, after = words[i + 1]?.start ?? media.duration;
    const heard = await loudness(media, w.start - 0.15, w.end + 0.2, o.signal);
    const start = w.start - before >= 0.03 ? Math.max(before + 0.01, w.start - 0.06) : quietest(heard, Math.min(before, w.start) - 0.03, Math.max(before, w.start) + 0.03);
    const end = after - w.end >= 0.03 ? Math.min(after - 0.01, w.end + 0.08) : quietest(heard, Math.min(after, w.end) - 0.03, Math.max(after, w.end) + 0.03);
    out.push({ word: id, start: Math.max(0, start), end: Math.max(start + 0.03, end) });
  }
  return out.sort((a, b) => a.start - b.start);
}

const RAMP = 0.004;
/** Covers spans, given in seconds from the first sample, in interleaved sound. Every sample outside them stays exactly as it was. */
export function coverSound(data: Float32Array, channels: number, rate: number, spans: { start: number; end: number }[], sound: MaskSound): void {
  const frames = data.length / channels, ramp = Math.round(RAMP * rate);
  for (const s of spans) {
    const a = Math.max(0, Math.round(s.start * rate)), b = Math.min(frames, Math.round(s.end * rate));
    if (b - a < 2) continue;
    let sum = 0;
    for (let i = a * channels; i < b * channels; i++) sum += data[i]! ** 2;
    // As loud as the word it replaces: a bleep at full scale hurts in headphones.
    const level = Math.min(0.3, Math.max(0.02, Math.sqrt(sum / ((b - a) * channels)) * 1.1));
    for (let i = a; i < b; i++) {
      const edge = Math.min(1, (i - a) / ramp, (b - 1 - i) / ramp), tone = sound === "bleep" ? level * edge * Math.sin(2 * Math.PI * 1000 * (i - a) / rate) : 0;
      for (let c = 0; c < channels; c++) data[i * channels + c] = data[i * channels + c]! * (1 - edge) + tone;
    }
  }
}
/** The same in a file of raw 32-bit samples, however long it is. */
export async function coverFile(file: string, channels: number, rate: number, spans: { start: number; end: number; sound: MaskSound }[]): Promise<void> {
  const f = await open(file, "r+");
  try {
    const count = Math.floor((await f.stat()).size / 4 / channels);
    for (const s of spans) {
      const a = Math.max(0, Math.round(s.start * rate)), b = Math.min(count, Math.round(s.end * rate));
      if (b <= a) continue;
      const data = new Float32Array((b - a) * channels), bytes = new Uint8Array(data.buffer), at = a * channels * 4;
      await f.read(bytes, 0, bytes.length, at);
      coverSound(data, channels, rate, [{ start: 0, end: (b - a) / rate }], s.sound);
      await f.write(bytes, 0, bytes.length, at);
    }
  } finally { await f.close(); }
}
