// Generated footage with known answers, shared by the tests and verify.ts.
import { join } from "node:path";
import { getProxy } from "../analyze/index.ts";
import { FFMPEG, FFPROBE, ffmpeg, run } from "../core/ffmpeg.ts";
import { analysisDir } from "../core/paths.ts";
import { Media } from "../core/schema.ts";
import type { Timeline, Transcript } from "../core/schema.ts";
import { createProject, updateProject, writeJson } from "../core/store.ts";
import { clipSpans, sourceToOutput } from "../core/time.ts";

/** A three-frame white flash and a 1kHz beep start together at every whole second. */
export const flashBeep = (file: string, o: { seconds: number; fps?: number; size?: string; args?: string[] }) => ffmpeg([
  "-f", "lavfi", "-i", `color=c=0x203040:s=${o.size ?? "640x360"}:r=${o.fps ?? 30}:d=${o.seconds},drawbox=c=white:t=fill:enable='lt(mod(n,${o.fps ?? 30}),3)'`,
  "-f", "lavfi", "-i", `aevalsrc='0.5*sin(2*PI*1000*t)*lt(mod(t,1),0.1)':s=48000:d=${o.seconds}`,
  "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", ...(o.args ?? []), file]);

export async function project(title: string, media: Record<string, Partial<Media> & { path: string }>) {
  const p = await createProject(title);
  await updateProject(p.id, (x) => { x.media = Object.entries(media).map(([id, m]) => Media.parse({ id, kind: "video", name: id, duration: 0, hasAudio: true, ...m })); });
  return p.id;
}
/** Pretends one word is spoken at each given time. */
export async function transcript(projectId: string, mediaId: string, words: [string, number, number][]) {
  const t: Transcript = { mediaId, language: "en", model: "test", phrases: [], words: words.map(([text, start, end], i) => ({ id: `w${i}`, text, start, end })) };
  // Analysis for a file it has not seen is discarded, so the file is introduced first.
  await getProxy(projectId, mediaId);
  await writeJson(join(analysisDir(projectId, mediaId), "transcript.json"), t);
}

/** Output times where flashes and beeps start. */
export async function detect(file: string) {
  const v = await run(FFMPEG, ["-v", "error", "-i", file, "-vf", "scale=16:16:flags=area,format=gray", "-f", "rawvideo", "-"]);
  const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]);
  const pts = stdout.toString().trim().split("\n").map(parseFloat).sort((a, b) => a - b), flashes: number[] = [], beeps: number[] = [];
  const light = pts.map((_, i) => v.stdout.subarray(i * 256, i * 256 + 256).reduce((a, b) => a + b, 0) / 256);
  light.forEach((y, i) => { if (y > 170 && !(light[i - 1]! > 170)) flashes.push(pts[i]!); });
  const a = await run(FFMPEG, ["-v", "error", "-i", file, "-map", "0:a", "-ac", "1", "-ar", "8000", "-f", "f32le", "-"]);
  const s = new Float32Array(a.stdout.buffer.slice(a.stdout.byteOffset, a.stdout.byteOffset + (a.stdout.length & ~3)));
  let quiet = Infinity;
  for (let i = 0; i + 8 <= s.length; i += 8) {
    let peak = 0;
    for (let j = 0; j < 8; j++) peak = Math.max(peak, Math.abs(s[i + j]!));
    if (peak > 0.08) { if (quiet >= 30) beeps.push(i / 8000); quiet = 0; } else quiet++;
  }
  return { pts, flashes, beeps };
}
/** Where the flashes must land, from the timeline alone. One that begins on a clip's last frame, or right after another, cannot be told apart. */
export const expectedFlashes = (t: Timeline) => clipSpans(t).flatMap((s) => {
  const out: number[] = [];
  for (let k = Math.ceil(s.clip.in); k < s.clip.out; k++) if (sourceToOutput(s, k) < s.end - 2 / t.format.fps) out.push(sourceToOutput(s, k));
  return out;
}).filter((x, i, all) => !i || x - all[i - 1]! > 0.25);
/** Largest distance from each expected time to the nearest detected one. */
export const worst = (expected: number[], found: number[]) => Math.max(0, ...expected.map((e) => Math.min(...found.map((f) => Math.abs(f - e)))));
