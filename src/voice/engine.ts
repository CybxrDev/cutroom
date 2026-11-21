/** What every kind of voice has in common. A new one is a file in engines/ with an Engine in it, and its name in the list in engines/index.ts. */
import type { Media } from "../core/schema.ts";

export type Voicing = { voice: string; speed: number; say: Record<string, string> };
/** A line to voice, with its number in the script. `known`: its sound exists; it is only given so that the lines beside it keep their tone. */
export type Line = { text: string; n: number; known?: boolean };
/** Start and end of each written word, in seconds. Null for a sign that is not spoken. */
export type Times = ([number, number] | null)[];
/** Lines spoken in one go: 24kHz mono 16-bit, with the times of each line's words from the start of this sound. Lines that were `known` may be missing. */
export type Spoken = { sound: Buffer; lines: { n: number; words: Times }[] };
export type Voiced = { takes: Spoken[]; language: string; /** Numbers of lines in which too few of the words were heard again. */ unsure?: number[] };
export type EngineContext = { /** An empty folder for this work. */ dir: string; signal?: AbortSignal | undefined; report: (progress: number, stage?: string) => void };

export type Engine = {
  id: string;
  /** How the full names of its voices begin. */
  prefix: string;
  /** Shown to the caller: size and place of the voice, and the model. */
  kind: string;
  /** Written into transcripts. */
  model: string;
  /** The full name of a voice of this engine, or undefined when the name is meant for another one. Says what to do when it cannot be used now. */
  choose(voice: string, lines: string[]): Promise<string | undefined>;
  /** Speaks each group of lines in one go. */
  speak(takes: Line[][], v: Voicing, c: EngineContext): Promise<Voiced>;
  credit(voice: string): NonNullable<Media["attribution"]>;
  /** What the user must be told each time this voice is used. */
  tell?: string;
};

export const RATE = 24000, BYTES = 2;
export const plain = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
/** The words as the voice should read them. Spellings in phonemes ("/.../") only mean something to Kokoro. */
export const respelled = (text: string, say: Record<string, string>): string[] => {
  const known = new Map(Object.entries(say).filter(([, s]) => !s.startsWith("/")).map(([w, s]) => [plain(w), s]));
  return text.split(" ").map((w) => { const s = known.get(plain(w)); return s === undefined ? w : (/^[^\p{L}\p{N}]*/u.exec(w)![0]) + s + (/[^\p{L}\p{N}]*$/u.exec(w)![0]); });
};
export function englishOnly(name: string, lines: string[]) {
  const text = lines.join(""), foreign = text.replace(/[\p{Script=Latin}\P{L}]/gu, "").length;
  if (foreign > 0.1 * text.replace(/\P{L}/gu, "").length) throw new Error(`The voice ${name} speaks English only. For another language use ElevenLabs ("elevenlabs:" and a voice, with the user's own key), or a voice of this Mac, such as "say:Thomas" for French; those may not be used in published videos.`);
}
