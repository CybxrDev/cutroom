/** A script as the user pastes it, cut into lines. One line is one beat: what is said while one picture shows. */
export type Script = { lines: string[]; /** Text in [square brackets], which is not spoken. */ directions: number };

const SENTENCE = /(?<=[.!?…]["'”’)]*)\s+(?=["'“‘(]?[\p{Lu}\p{N}])/u;
const ABBREVIATION = /(?:\b(?:mr|mrs|ms|dr|vs|st|etc|no|e\.g|i\.e)|\b\p{L})\.$/iu;
function sentences(s: string): string[] {
  const out: string[] = [];
  for (const part of s.split(SENTENCE)) if (out.length && ABBREVIATION.test(out.at(-1)!)) out[out.length - 1] += ` ${part}`; else out.push(part);
  return out;
}

export function readScript(script: string | string[]): Script {
  let directions = 0;
  const clean = (s: string) => s.replace(/\[[^\]]*\]/g, () => { directions++; return " "; }).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").replace(/^\s*[-*•]\s+/, "").trim();
  const given = Array.isArray(script) ? script.flatMap((s) => s.split(/[\r\n]+/)) : script.split(/[\r\n]+/), lines = given.map(clean).filter((s) => /[\p{L}\p{N}]/u.test(s));
  return { lines: lines.length === 1 && !Array.isArray(script) ? sentences(lines[0]!) : lines, directions };
}
/** One line given by itself, cleaned like a script. An empty text comes back when nothing in it can be said. */
export const readLine = (line: string): string => readScript([line.replace(/\s+/g, " ")]).lines.join(" ");
