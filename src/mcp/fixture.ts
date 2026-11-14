/** Spoken footage with known words, for the tests. */
import type { Project, Transcript } from "../core/schema.ts";
import { Media, Project as ProjectSchema, Transcript as TranscriptSchema } from "../core/schema.ts";
import { groupTakes, markFillers, toPhrases } from "../analyze/text.ts";

/** Lines with pauses before them. Every word lasts 0.3s with 0.05s between; "|" is a pause of a second inside a line. */
const LINES: [number, string][] = [
  [0.5, "So this is, um, my level editor."], // w0-w6
  [1, "The hardest bug took three | weeks to find."], // w7-w14
  [1.5, "It turned out that the camera was upside down the whole"], // w15-w25
  [1.2, "It turned out that the camera was upside down the whole time."], // w26-w37
  [1, "Never trust your camera."], // w38-w41
];
export function speech(mediaId: string): Transcript {
  let t = 0;
  const raw = LINES.flatMap(([gap, line]) => { t += gap; return line.split(" ").flatMap((text) => { if (text === "|") { t += 1; return []; } const w = { text, start: +t.toFixed(3), end: +(t + 0.3).toFixed(3), confidence: 0.95 }; t += 0.35; return [w]; }); });
  const words = markFillers(raw);
  return TranscriptSchema.parse({ mediaId, language: "en", model: "test", words, phrases: groupTakes(toPhrases(words), words) });
}
export const footage = (dir: string): Project["media"] => [
  { id: "m1", path: `${dir}/talk.mp4`, name: "talk.mp4", kind: "video", duration: 24, width: 640, height: 360, fps: 30, hasAudio: true, role: "talking" },
  { id: "m2", path: `${dir}/game.mp4`, name: "game.mp4", kind: "video", duration: 30, width: 640, height: 360, fps: 30, hasAudio: true, role: "gameplay" },
  { id: "m3", path: `${dir}/pic.png`, name: "pic.png", kind: "image", duration: 0, width: 400, height: 400, hasAudio: false, role: "broll" },
].map((m) => Media.parse(m));
export const testProject = (dir = "/nowhere"): Project => ProjectSchema.parse({ schema: 1, id: "p", title: "P", createdAt: "2026-01-01", media: footage(dir), outputs: [] });
