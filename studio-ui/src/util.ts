import type { NoteView, OutputSummary, VersionView } from "../../src/studio/types.ts";

export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
/** 1:04.25 */
export const clock = (s: number) => `${Math.floor(s / 60)}:${(Math.floor((s % 60) * 100 + 1e-6) / 100).toFixed(2).padStart(5, "0")}`;
export const shortClock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
export const span = (n: { start: number; end?: number }) => n.end === undefined ? clock(n.start) : `${clock(n.start)} – ${clock(n.end)}`;
export function ago(iso: string) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
export const latest = (o: OutputSummary) => o.versions.at(-1);

/** Where the footage shown at time t of one version appears in another. Undefined when that moment was cut. */
export function sameMoment(from: VersionView, to: VersionView, t: number): number | undefined {
  const c = from.clips.find((x) => t >= x.start && t < x.end) ?? from.clips.at(-1);
  if (!c) return undefined;
  const source = c.in + (t - c.start) * c.speed;
  const hits = to.clips.filter((x) => x.mediaId === c.mediaId && source >= x.in - 1e-6 && source < x.out);
  const whole = (id: string) => id.replace(/_\d+$/, "");
  const hit = hits.find((x) => x.id === c.id) ?? hits.find((x) => whole(x.id) === whole(c.id)) ?? hits[0];
  return hit && clamp(hit.start + (source - hit.in) / hit.speed, hit.start, hit.end);
}
/** Like sameMoment, but moves on to the next surviving moment, then back to the previous one. */
export function nearestMoment(from: VersionView, to: VersionView, t: number): number {
  for (let d = 0; d <= from.duration; d += 0.1) {
    const hit = (t + d <= from.duration ? sameMoment(from, to, t + d) : undefined) ?? (t - d >= 0 ? sameMoment(from, to, t - d) : undefined);
    if (hit !== undefined) return hit;
  }
  return Math.min(t, to.duration);
}
export const wordsIn = (v: VersionView, start: number, end = start) => {
  const hits = v.words.filter((w) => w.start < Math.max(end, start + 0.01) && w.end > start).map((w) => w.text);
  return hits.length > 7 ? `${hits.slice(0, 3).join(" ")} … ${hits.slice(-3).join(" ")}` : hits.join(" ");
};
/** The frame of the preview sheet nearest to a time, as a background `height` pixels tall. */
export function stripTile(v: VersionView, t: number, height: number) {
  const s = v.strip!, w = height * v.width / v.height, i = clamp(Math.floor(t / v.duration * s.count), 0, s.count - 1);
  return { backgroundImage: `url("${s.url}")`, backgroundSize: `${s.columns * w}px ${s.rows * height}px`, backgroundPosition: `${-(i % s.columns) * w}px ${-Math.floor(i / s.columns) * height}px` };
}
export const byTime = (a: NoteView, b: NoteView) => a.version - b.version || a.start - b.start;
export const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
