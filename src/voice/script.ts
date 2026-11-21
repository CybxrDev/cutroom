/** What the writer asked for around a line: silence before or after it, in seconds, and that it is voiced apart from its neighbours. */
export type Mark = { alone?: true; before?: number; after?: number };
/** A script as the user pastes it, cut into lines. One line is one beat: what is said while one picture shows. */
export type Script = { lines: string[]; /** One for each line. */ marks: Mark[]; /** Other text in [square brackets], which is not spoken. */ directions: number };

/** Silence of a [pause] without a number, and the longest one a narration has room for. */
export const PAUSE = 0.8, LONGEST_PAUSE = 1.4;
const MARK = /\[\s*(?:(alone)|pause(?:\s+(\d+(?:\.\d+)?)\s*s?)?)\s*\]/iu, LEADING = new RegExp(`^[\\s\\-*•]*${MARK.source}`, "iu"), TRAILING = new RegExp(`${MARK.source}\\s*$`, "iu");
/** Takes [alone], [pause] and [pause 1.2] off both ends of a line. */
function marked(line: string): { text: string; mark: Mark } {
  const mark: Mark = {}, note = (m: RegExpExecArray, side: "before" | "after") => { if (m[1]) mark.alone = true; else mark[side] = Math.min(LONGEST_PAUSE, Math.max(0.05, Number(m[2] ?? PAUSE))); };
  for (let m = LEADING.exec(line); m; m = LEADING.exec(line)) { note(m, "before"); line = line.slice(m[0].length); }
  for (let m = TRAILING.exec(line); m; m = TRAILING.exec(line)) { note(m, "after"); line = line.slice(0, m.index); }
  return { text: line, mark };
}

const SENTENCE = /(?<=[.!?…]["'”’)]*)\s+(?=["'“‘(]?[\p{Lu}\p{N}])/u;
export const ABBREVIATION = /(?:\b(?:mr|mrs|ms|dr|vs|st|etc|no|e\.g|i\.e)|\b\p{L})\.$/iu;
function sentences(s: string): string[] {
  const out: string[] = [];
  for (const part of s.split(SENTENCE)) if (out.length && ABBREVIATION.test(out.at(-1)!)) out[out.length - 1] += ` ${part}`; else out.push(part);
  return out;
}

export function readScript(script: string | string[]): Script {
  let directions = 0;
  const clean = (s: string) => s.replace(/\[[^\]]*\]/g, () => { directions++; return " "; }).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").replace(/^\s*[-*•]\s+/, "").trim();
  const given = Array.isArray(script) ? script.flatMap((s) => s.split(/[\r\n]+/)) : script.split(/[\r\n]+/), lines: string[] = [], marks: Mark[] = [];
  let waiting: number | undefined;
  for (const raw of given) {
    const { text, mark } = marked(raw), line = clean(text), last = marks.at(-1), pause = mark.before ?? mark.after;
    // A pause on a line of its own belongs between its neighbours.
    if (!/[\p{L}\p{N}]/u.test(line)) { if (pause !== undefined) { if (last) last.after = Math.max(last.after ?? 0, pause); else waiting = pause; } continue; }
    if (waiting !== undefined) { mark.before ??= waiting; waiting = undefined; }
    lines.push(line); marks.push(mark);
  }
  if (lines.length !== 1 || Array.isArray(script)) return { lines, marks, directions };
  const parts = sentences(lines[0]!), { before, after, alone } = marks[0]!;
  return { lines: parts, marks: parts.map((_, i) => ({ ...(alone && { alone }), ...(i === 0 && before !== undefined && { before }), ...(i === parts.length - 1 && after !== undefined && { after }) })), directions };
}
/** One line given by itself, cleaned like a script. An empty text comes back when nothing in it can be said. */
export function readLine(line: string): { text: string; mark: Mark } { const { lines, marks } = readScript([line.replace(/\s+/g, " ")]); return { text: lines.join(" "), mark: marks[0] ?? {} }; }
