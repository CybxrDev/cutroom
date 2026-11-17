import type { Media } from "../core/schema.ts";
import type { Cutout, Steady } from "./prepare.ts";

/** How far to trust a result, in words an assistant can pass on. */
export type Verdict = { sure: "high" | "medium" | "low"; why: string[] };
const median = (v: number[]) => v.length ? [...v].sort((a, b) => a - b)[v.length >> 1]! : 0;
const percent = (v: number) => `${Math.round(v * 1000) / 10}%`;
const grade = (bad: number, soft: number): Verdict["sure"] => bad ? "low" : soft ? "medium" : "high";

export function judgeSteady(media: Pick<Media, "role">, s: Pick<Steady, "zoom" | "before" | "after" | "agree" | "held">): Verdict & { worthIt: boolean; /** Part of the width that is cut away. */ cropped: number } {
  const why: string[] = [], cropped = Math.round((1 - 1 / s.zoom) * 1000) / 1000;
  let bad = 0, soft = 0;
  if (media.role === "gameplay" || media.role === "screen") { bad++; why.push(`This is ${media.role === "screen" ? "a screen recording" : "gameplay"}: its movement comes from the player, not from a shaky hand. Steadying makes the interface swim and bends turns. Leave it as it is.`); }
  if (s.before < 0.0012) { why.push("It is steady already; there is nothing to gain."); return { sure: bad ? "low" : "high", worthIt: false, cropped, why }; }
  why.push(`Shake went from ${percent(s.before)} to ${percent(s.after)} of the picture's width; ${percent(cropped)} of the width is cut away.`);
  if (s.agree < 0.25) { bad++; why.push("Little of the picture moves as one (a subject fills it, or it is blurred), so it may wobble. Watch it before using it."); }
  else if (s.agree < 0.45) { soft++; why.push("The background is partly hidden or blurred; check for wobble."); }
  if (s.held > 0.2) { soft++; why.push(`The camera moves too far to hold still in ${percent(s.held)} of the time; there it is followed instead.`); }
  if (s.after > 0.75 * s.before) { soft++; why.push("The gain is small."); }
  if (media.role === "talking") why.push("The surroundings are held still, not the face: someone filming themselves still moves in the frame.");
  return { sure: grade(bad, soft), worthIt: !bad && s.after < 0.85 * s.before, cropped, why };
}

/** `purpose`: text behind the person forgives much more than a new background. */
export function judgeCutout(c: Cutout, r: { start: number; end: number }, purpose: "behind" | "background"): Verdict {
  const a = Math.max(0, Math.floor((r.start - c.from) * c.fps)), b = Math.max(a + 1, Math.ceil((r.end - c.from) * c.fps)), cover = c.cover.slice(a, b), typical = median(cover), why: string[] = [];
  if (typical < 0.01) return { sure: "low", why: ["No person was found in this stretch."] };
  let bad = 0, soft = 0;
  const gone = cover.filter((v) => v < 0.25 * typical).length / cover.length;
  if (gone > 0.02) { bad++; why.push(`The person is missing in ${percent(gone)} of the frames: the shot changes or they leave. Choose a shorter stretch.`); }
  if (typical < 0.03) { soft++; why.push("The person is small in the picture, so edges will look rough."); }
  if (median(c.soft.slice(a, b)) > 0.2) { soft++; why.push("The edges are soft or uncertain, often from a dark background or fast movement."); }
  const jumps = c.change.slice(a + 1, b).filter((v, i) => v > 0.25 && cover[i]! > 0.25 * typical).length;
  if (jumps > 0.02 * cover.length) { soft++; why.push("The outline jumps in places; look at several frames in a row."); }
  if (purpose === "background" && median(c.gaps.slice(a, b)) > 0.25) { bad++; why.push("Something stands in front of the person (microphone, desk, laptop). It would vanish with the old background and leave a hole. Use text behind them instead, or a green screen."); }
  if (!why.length) why.push("The outline is complete and calm.");
  return { sure: grade(bad, soft), why };
}
