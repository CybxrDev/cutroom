/** Listens to generated voices: speaks test lines, transcribes them, and compares words, times, pauses and level. Heavy.
 *    scripts/heavy.sh node src/voice/verify.ts [voices, comma separated] [speed] */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worker } from "../analyze/index.ts";
import { ffmpeg } from "../core/ffmpeg.ts";
import { find, pairUp, tokens } from "./words.ts";

const LINES = ["Wait.", "No way!", "I made a Roblox game, and nobody played it.", "So I added one NPC with a broken GUI.", "It gave everyone 10k coins by accident.", "Overnight, the player count went from 3 to 4,000.",
  "This NPC wrote its own GUI, and honestly? It's better than mine.", "Dr. Smith vs. the FPS drop: 60fps down to 12.", "We spent $1.5M... on hats.", "Tip #1: never ship on a Friday, not even at 5:30.",
  "Then MrBeast tweeted it — 100k likes in 24 hours!", "Instead, I called it v2.0 and shipped it.", "Never fix a bug that people love."];
const [voices = "af_heart", speed = "1"] = process.argv.slice(2), dir = await mkdtemp(join(tmpdir(), "cutroom-verify-")), RATE = 24000;
type Spoken = { takes: { start: number; end: number }[]; lines: { words: ([number, number] | null)[] }[] };
const db = (x: number) => (20 * Math.log10(x + 1e-9)).toFixed(0), at = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
try {
  for (const voice of voices.split(",")) {
    const job = join(dir, "job.json"), raw = join(dir, "voice.s16"), spaced = join(dir, "spaced.s16"), pcm = join(dir, "pcm.s16"), sound = join(dir, "sound.json"), started = performance.now();
    await writeFile(job, JSON.stringify({ voice, speed: Number(speed), say: {}, lines: LINES }));
    const said = await worker<Spoken>("speak", [job, raw]), lines = said.takes.map((t, i) => ({ ...t, words: said.lines[i]!.words })), took = (performance.now() - started) / 1000, all = await readFile(raw), parts: Buffer[] = [], starts: number[] = [];
    let t = 0;
    for (const l of lines) { const part = all.subarray(Math.round(l.start * RATE) * 2, Math.round(l.end * RATE) * 2); parts.push(part, Buffer.alloc(RATE * 1.6)); starts.push(t); t += part.length / 2 / RATE + 0.8; }
    await writeFile(spaced, Buffer.concat(parts));
    await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", spaced, "-ar", "16000", "-f", "s16le", pcm]);
    await writeFile(sound, JSON.stringify(await worker("audio", [pcm])));
    const { words } = await worker<{ words: { text: string; start: number; end: number }[] }>("transcribe", [pcm, sound, "mlx-community/whisper-large-v3-turbo"]);
    const wrong: string[] = [], off: number[] = [], pauses: number[] = [], edges: number[] = [], levels: number[] = [];
    let total = 0, lost = 0;
    LINES.forEach((line, i) => {
      const script = line.split(" "), l = lines[i]!, shift = starts[i]! - l.start, here = words.filter((w) => w.start > starts[i]! - 0.4 && w.start < starts[i]! + l.end - l.start + 0.2), want = tokens(script), said = tokens(here.map((w) => w.text));
      const m = find(want, said, new Float64Array(said.length)), groups = m ? pairUp(script, want, here.map((w) => w.text), said, m.pairs) : [], hit = new Set(m?.pairs.map(([a]) => a)), missed = want.filter((_, k) => !hit.has(k));
      total += want.length; lost += missed.length;
      if (missed.length) wrong.push(`${missed.map((x) => x.key).join(" ")} (heard "${here.map((w) => w.text).join(" ")}")`);
      for (const g of groups) { const w = l.words[g.script[0]!]; if (w) off.push(Math.abs(w[0] + shift - here[g.said[0]!]!.start)); }
      const spoken = l.words.filter((w) => w !== null);
      spoken.slice(1).forEach((w, k) => pauses.push(w[0] - spoken[k]![1]));
      const x = new Int16Array(new Uint8Array(parts[2 * i]!).buffer), peak = (a: number, b: number) => x.subarray(a, b).reduce((n, v) => Math.max(n, Math.abs(v)), 0) / 32768;
      edges.push(peak(0, 240), peak(x.length - 240, x.length)); levels.push(Math.sqrt(x.reduce((n, v) => n + (v / 32768) ** 2, 0) / x.length));
    });
    const long = lines.reduce((n, l) => n + l.end - l.start, 0);
    console.log(`${voice}: ${long.toFixed(1)}s of speech in ${took.toFixed(1)}s, ${total - lost} of ${total} words understood, start times differ from the recognizer's by ${at(off, 0.5).toFixed(3)} median, ${at(off, 0.9).toFixed(3)} p90; longest pause ${Math.max(...pauses).toFixed(2)}s, loudest edge ${db(Math.max(...edges))} dB, lines ${db(Math.min(...levels))} to ${db(Math.max(...levels))} dB${wrong.length ? `\n  not understood: ${wrong.join("; ")}` : ""}`);
  }
} finally { await rm(dir, { recursive: true, force: true }); }
