import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { groupTakes, markFillers, toPhrases } from "../analyze/text.ts";
import type { Transcript } from "../core/schema.ts";
import { laid } from "./sound.ts";
import { pairLines } from "./lines.ts";
import { readLine, readScript } from "./script.ts";
import { matchTakes, matchTakesAside } from "./takes.ts";
import { tokens } from "./words.ts";
process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-voice-test-"));

/** What a recognizer would return: words of 0.3s, lines two seconds apart unless they begin with a number of seconds. */
function recording(lines: string[], mediaId = "m1"): Transcript {
  let t = 0;
  const words = markFillers(lines.flatMap((line) => {
    const m = /^(\d+(?:\.\d+)?)\| /.exec(line);
    t += m ? Number(m[1]) : 2;
    return line.slice(m?.[0].length ?? 0).split(" ").map((text) => { const w = { text, start: +t.toFixed(3), end: +(t + 0.3).toFixed(3), confidence: 0.95 }; t += 0.35; return w; });
  }));
  return { mediaId, language: "en", model: "test", words, phrases: groupTakes(toPhrases(words), words) };
}
const said = (t: Transcript, x: { from: string; to: string }) => { const a = t.words.findIndex((w) => w.id === x.from), b = t.words.findIndex((w) => w.id === x.to); return t.words.slice(a, b + 1).map((w) => w.text).join(" "); };
/** Milliseconds of processor time: other programs make a clock run on, but not this. */
const worked = (from: NodeJS.CpuUsage) => { const c = process.cpuUsage(from); return Math.round((c.user + c.system) / 1000); };

test("spellings of one thing look the same", () => {
  const key = (s: string) => tokens(s.split(" ")).map((t) => t.key).join(" ");
  for (const [a, b] of [["10k players", "10 ,000 players"], ["10k players", "ten thousand players"], ["$1.5M", "$1 .5 million"], ["1.5M", "1.5 million dollars"], ["v2.0", "version 2 .0"], ["version v2.0", "version 2.0"], ["60fps", "60 FPS"], ["#1:", "number one."], ["5:30.", "5 .30."], ["4,000.", "4 ,000."], ["twenty four", "24"], ["50%", "50 percent"], ["Don’t", "don't"]] as const) assert.equal(key(a), key(b), `${a} / ${b}`);
  assert.notEqual(key("3 players"), key("4 players"));
});

test("a pasted script becomes lines, and directions are left out", () => {
  assert.deepEqual(readScript("Hello there.\n\n[show logo] - Second line\r\n  * Third [beat] line.  \n---"), { lines: ["Hello there.", "Second line", "Third line."], marks: [{}, {}, {}], directions: 2 });
  assert.deepEqual(readScript("Dr. Smith left. He said \"no.\" Then v2.0 came! OK?").lines, ["Dr. Smith left.", "He said \"no.\"", "Then v2.0 came!", "OK?"]);
  assert.deepEqual(readScript(["One. Two.", "Three."]).lines, ["One. Two.", "Three."]);
  assert.deepEqual(readScript("a\u0000b\u202ec").lines, ["a b c"]);
});

test("the best take of each line is found, whatever its order, and a missing line is named", () => {
  const script = ["I made a Roblox game, and nobody played it.", "So I added one NPC with a broken GUI.", "It gave everyone 10k coins by accident.", "Overnight, the player count exploded.", "Never fix a bug that people love.", "Never fix a bug."];
  const t = recording(["I made a Roblox game and no", "Sorry, let me start again.", "I made a Roblox game and nobody played it.", "So I added one NPC with a, um, with a broken GUI.", "So I added one NPC with a broken gooey.",
    "It gave everyone 10 ,000 coins by accident.", "It gave everyone 10 ,000 coins by accident, I think whatever.", "Never fix a bug that people love.", "Never fix a bug."]);
  const m = matchTakes(script, [t]), best = m.lines.map((l) => l.takes[0] && said(t, l.takes[0]));
  assert.deepEqual(best, ["I made a Roblox game and nobody played it.", "So I added one NPC with a broken gooey.", "It gave everyone 10 ,000 coins by accident.", undefined, "Never fix a bug that people love.", "Never fix a bug."]);
  assert.deepEqual(m.lines.map((l) => l.state), ["good", "good", "good", "missing", "good", "good"]);
  assert.equal(m.lines[2]!.takes.length, 2); assert.equal(m.lines[2]!.takes[1]!.runsOn, true);
  // Captions take the script's spelling, and a number said as two words is written once.
  const spelled = t.words.slice(t.words.findIndex((w) => w.text === "10")).slice(0, 5).map((w) => m.spelling.get("m1")![w.id]);
  assert.deepEqual(spelled, ["10k", "", "coins", "by", "accident."]);
});

test("what the speaker changed stays as it was said", () => {
  const t = recording(["We opened cut rum and shipped the big update on Monday."]), m = matchTakes(["We opened Cutroom and shipped the tiny update on Friday."], [t]), s = m.spelling.get("m1")!;
  assert.deepEqual(t.words.map((w) => s[w.id] ?? w.text), ["We", "opened", "Cutroom", "", "and", "shipped", "the", "big", "update", "on", "Monday."]);
  assert.match(m.lines[0]!.takes[0]!.missing.join(" "), /tiny/);
});

test("a missing line can come from a second recording", () => {
  const a = recording(["First we build the engine.", "Then nobody came."]), b = recording(["Finally the servers melted completely."], "m2");
  const m = matchTakes(["First we build the engine.", "Finally the servers melted completely.", "Then nobody came."], [a, b]);
  assert.deepEqual(m.lines.map((l) => l.takes[0]?.mediaId), ["m1", "m2", "m1"]);
});

test("a long script and recording are matched quickly", () => {
  const nouns = "engine camera player server sword castle dragon button texture shader pixel level quest armor potion".split(" "), line = (i: number) => `Part ${i} the ${nouns[i % 15]} meets another ${nouns[(i * 7 + 3) % 15]} near house ${i * 13}.`;
  const script = Array.from({ length: 200 }, (_, i) => line(i)), started = process.cpuUsage(), m = matchTakes(script, [recording([...script, ...script.slice(0, 100)])]);
  assert.ok(m.lines.every((l) => l.state === "good")); assert.ok(worked(started) < 6000, `${worked(started)}ms`);
});

test("times from a recognizer are laid on written words, and gaps are shared out", () => {
  const w = (text: string, start: number, end: number) => ({ text, start, end });
  const times = laid(["We", "hit", "10k", "NPCs", "today."], [w("We", 0.1, 0.3), w("hit", 0.3, 0.6), w("10", 0.6, 0.8), w(",000", 0.8, 1.2), w("today.", 1.8, 2.2)], 0, 2.3);
  assert.deepEqual(times[2], [0.6, 1.2]); assert.deepEqual(times[4], [1.8, 2.2]);
  assert.ok(times[3]![0] >= 1.2 - 1e-9 && times[3]![1] <= 1.8 + 1e-9);
});

test("one line is cleaned like a script", () => {
  assert.equal(readLine("Hello [show the\n menu]  friend.").text, "Hello friend."); assert.equal(readLine("- Next").text, "Next");
  for (const s of ["", "[pause]", "\u{1F389}", "..."]) assert.equal(readLine(s).text, "");
});

test("a reworded line is found by its words, not by its place", () => {
  const script = (...lines: string[]) => lines.map((l) => { const [phrase, text] = l.split("|"); return { phrase: phrase!, text: text! }; }), old = script("a|Nobody played it.", "b|It gave everyone coins.", "c|Never fix it.");
  const pairs = (...now: string[]) => pairLines(old, script(...now)).map(([i, j]) => `${i}${j}`).join(" ");
  assert.equal(pairs("a|Nobody played it.", "x|This is a brand new line.", "y|It gave everyone gems.", "c|Never fix it."), "00 12 23");
  assert.equal(pairs("a|Nobody played it.", "y|It gave everyone gems.", "x|This is a brand new line.", "c|Never fix it."), "00 11 23");
  assert.equal(pairs("a|Nobody played it.", "y|Players got rich overnight.", "c|Never fix it."), "00 11 22"); // one for one in the same place
  assert.equal(pairs("a|Nobody played it.", "x|This is new.", "y|Another idea entirely.", "c|Never fix it."), "00 23");
  assert.equal(pairs("a|Nobody played it.", "c|Never fix it.", "x|And that was that."), "00 21");
  assert.equal(pairs("y|Nobody ever played it.", "z|It gave everybody coins.", "w|Never, ever fix it."), "00 11 22");
  assert.equal(pairs("c|Never fix it.", "a|Nobody played it.", "b|It gave everyone coins."), "01 12"); // moved, not reworded
});

test("an hour of speech and a long script take a moment, and other calls get their turn", async () => {
  const vocabulary = Array.from({ length: 3000 }, (_, i) => `w${(i * 7919).toString(36).replace(/\d/g, "x")}`), common = "the a and it was then we made of to in on with that is camera player server sword".split(" ");
  let seed = 1, turns = 0;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647, word = () => { const from = random() < 0.6 ? common : vocabulary; return from[Math.floor(random() * from.length)]!; };
  const spoken = Array.from({ length: 450 }, () => Array.from({ length: 20 }, word)), t: Transcript = { mediaId: "m1", language: "en", model: "test", phrases: [], words: spoken.flatMap((l, i) => l.map((text, k) => ({ id: `w${i * 20 + k}`, text, start: i * 9 + k * 0.35, end: i * 9 + k * 0.35 + 0.3 }))) }, script = spoken.slice(0, 400).map((l) => l.slice(0, 14).join(" "));
  const timer = setInterval(() => turns++, 5), started = process.cpuUsage(), m = await matchTakesAside(script, [t]), took = worked(started);
  clearInterval(timer);
  assert.ok(m.lines.filter((l) => l.state === "good").length > 390); assert.ok(took < 6000, `${Math.round(took)}ms`); assert.ok(turns > 5, `${turns} turns`);
});

test("words that every object has are words", () => {
  const m = matchTakes(["Call the constructor of 2 constructor objects."], [recording(["Call the constructor of 2 constructor objects."])]);
  assert.equal(m.lines[0]!.state, "good"); assert.ok(tokens(["2", "constructor"]).every((t) => typeof t.key === "string"));
});
