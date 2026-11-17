import { worker } from "../analyze/index.ts";
import { FFMPEG } from "../core/ffmpeg.ts";
import type { Media } from "../core/schema.ts";
import { pictureFilter } from "./picture.ts";

export type Screen = { /** "#rrggbb" of the screen. */ colour: string; similarity: number; blend: number };
export type ScreenResult = { screen?: Screen; sure: "high" | "medium" | "low"; why: string[] };
type Found = { screen: number; rgb?: [number, number, number]; spread?: number; uneven?: number; between?: number; area?: number };

/** Looks for a green or blue screen around the subject and works out settings for it. */
export async function findScreen(media: Media, source: string, r: { start: number; end: number }, o: { signal?: AbortSignal } = {}): Promise<ScreenResult> {
  const k = 640 / Math.max(media.width!, media.height!), w = Math.round(media.width! * k / 2) * 2, h = Math.round(media.height! * k / 2) * 2;
  return readScreen(await worker<Found>("key", [FFMPEG, source, String(r.start), String(r.end - r.start), "8", String(w), String(h), pictureFilter(media, source, w, h, "area")], { signal: o.signal }));
}
export function readScreen(f: Found): ScreenResult {
  const [r, g, b] = f.rgb ?? [0, 0, 0], green = g > 1.25 * Math.max(r, b), blue = b > 1.25 * Math.max(r, g);
  if (!f.rgb || f.screen < 0.6 || !(green || blue)) return { sure: "low", why: ["No green or blue screen around the edges of this picture. Cut the person out instead."] };
  const why: string[] = [], spread = f.spread!, similarity = Math.min(0.16, Math.max(0.05, (1.5 * spread + 8) / 360));
  if (f.screen < 0.75) why.push(`Only ${Math.round(f.screen * 100)}% of the picture's edge is screen: whatever stands there stays in the picture. Crop it away.`);
  if (f.uneven! > 0.12 || spread > 14) why.push("The screen is unevenly lit or creased; look for patches that stay.");
  if (f.between! > 0.06) why.push("Parts of the subject are close to the screen's colour and may turn see-through.");
  return { screen: { colour: `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`, similarity: Math.round(similarity * 1000) / 1000, blend: 0.07 }, sure: why.length === 0 ? "high" : why.length === 1 ? "medium" : "low", why };
}
/** Takes bt709 yuv420p and gives the subject with transparency, its green or blue rim removed. */
export function screenFilter(s: Screen): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(s.colour);
  if (!m || ![s.similarity, s.blend].every((v) => Number.isFinite(v) && v > 0 && v <= 0.5)) throw new Error("The screen needs a colour like #20c040, and similarity and blend between 0 and 0.5.");
  // ffmpeg turns an RGB colour into YUV with the old matrix, so the YUV values are given directly.
  const [r, g, b] = m.slice(1).map((v) => parseInt(v, 16) / 255) as [number, number, number], y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const hex = (v: number, off: number, range: number) => Math.round(Math.min(255, Math.max(0, off + v * range))).toString(16).padStart(2, "0");
  return `chromakey=0x${hex(y, 16, 219)}${hex((b - y) / 1.8556, 128, 224)}${hex((r - y) / 1.5748, 128, 224)}:${s.similarity}:${s.blend}:yuv=1,despill=type=${g > b ? "green" : "blue"}:mix=0.5:expand=0`;
}
