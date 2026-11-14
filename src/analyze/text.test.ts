import assert from "node:assert/strict";
import { test } from "node:test";
import { groupTakes, markFillers, toPhrases } from "./text.ts";
import type { RawWord } from "./text.ts";

/** "~1.2" is a pause; every word lasts 0.25s. */
function say(script: string) {
  let t = 0;
  const raw: RawWord[] = [];
  for (const part of script.trim().split(/\s+/)) {
    if (part.startsWith("~")) { t += Number(part.slice(1)); continue; }
    raw.push({ text: part, start: t, end: (t += 0.25) });
  }
  const words = markFillers(raw);
  return { words, phrases: groupTakes(toPhrases(words), words) };
}
/** Lines in the same group, by index: [[0, 2]] means lines 0 and 2 are takes of one line. */
function groups(script: string) {
  const by = new Map<string, number[]>();
  say(script).phrases.forEach((p, i) => { if (p.takeGroup) by.set(p.takeGroup, [...by.get(p.takeGroup) ?? [], i]); });
  return [...by.values()];
}

test("repeated attempts share a group", () => {
  assert.deepEqual(groups("Today I built a video editor for my laptop. ~1 Um, let me try again. ~1 Today I built a video editor that runs on my laptop. ~2 It took three weeks of evenings."), [[0, 2]]);
  assert.deepEqual(groups("The enemy AI uses a simple state machine. ~2 The enemy A.I. uses simple state machines. ~2 So the enemy AI is using a simple state machine."), [[0, 1, 2]]);
});
test("reworded retakes of a long line are found", () => {
  assert.deepEqual(groups("The oldest buildings here are stone farmhouses and barns from the late nineteenth century, spread across the whole valley. ~2 Let me redo that. ~2 Most old buildings around here come in the form of stone farmhouses and barns built in the late nineteenth century."), [[0, 2]]);
});
test("false starts join the finished line", () => {
  assert.deepEqual(groups("So the first thing I ~0.8 The first thing I want to talk about is sound. ~1 Sound matters more than picture."), [[0, 1]]);
  assert.deepEqual(groups("So today I want to. ~1 So today I want to show you my editor."), [[0, 1]]);
  assert.deepEqual(groups("This inventory sys- ~0.6 This inventory system was the hardest part."), [[0, 1]]);
  assert.deepEqual(groups("I want to I want to show you the final boss."), [[0, 1]]);
  assert.deepEqual(groups("We shipped the- we shipped the update on Friday."), [[0, 1]]);
});
test("a whole multi-line passage said twice pairs line by line", () => {
  assert.deepEqual(groups("Welcome back to the channel. ~0.3 Today we fix the lighting. ~0.3 Then we add rain. ~2 Welcome back to the channel. ~0.3 Today we are fixing the lighting. ~0.3 Then we add some rain."), [[0, 3], [1, 4], [2, 5]]);
});
test("lines that only share common words or a pattern stay apart", () => {
  for (const s of [
    "I think that this is going to be the best part. ~1 I think that this is what you want to know about it.",
    "The player can jump, dash, and climb walls. ~1 The enemy can jump, but it cannot climb walls.",
    "First we add the player sprite. ~1 Next we add the enemy sprite. ~1 Then we add the sound.",
    "The more you practice the more you learn.",
    "The game is really fun. ~1 The game is really slow on old phones.",
    "Okay. ~1 Okay. ~1 Yeah. ~1 Yeah.",
    "It was a long, long road to get here.",
    "I love the music. ~1 I love the way the light moves through the trees.",
    "Level one has ten coins. ~1 Level two has twenty enemies and a boss.",
  ]) assert.deepEqual(groups(s), [], s);
});
test("fillers are marked, meaningful uses are not", () => {
  const f = (s: string) => say(s).words.filter((w) => w.filler).map((w) => w.text);
  assert.deepEqual(f("Um, so I, uh, made it, like, in a week, you know, and hmm it works."), ["Um,", "uh,", "like,", "you", "know,", "hmm"]);
  assert.deepEqual(f("I like games like this and you know that that is fine."), []);
  assert.deepEqual(f("I I think the the door had had enough."), ["I", "the"]);
});
test("phrases split at pauses and sentence ends, and cover every word once", () => {
  const { words, phrases } = say("Dr. Smith said no. He left ~0.7 and never came back. It costs 3.5 dollars");
  assert.deepEqual(phrases.map((p) => p.text), ["Dr. Smith said no.", "He left", "and never came back.", "It costs 3.5 dollars"]);
  assert.deepEqual(phrases.flatMap((p) => p.wordIds), words.map((w) => w.id));
  assert.equal(Math.max(...say("word ".repeat(130)).phrases.map((p) => p.wordIds.length)) <= 40, true);
  assert.deepEqual(toPhrases([]), []);
});
test("an hour of speech groups quickly", () => {
  const vocabulary = Array.from({ length: 400 }, (_, i) => `w${(i * 7919) % 1000}x`);
  let seed = 1; const pick = () => vocabulary[(seed = (seed * 48271) % 2147483647) % 400]!;
  const script = Array.from({ length: 900 }, () => `The ${Array.from({ length: 10 }, pick).join(" ")}. ~0.5`).join(" ");
  const t = performance.now(); groups(script);
  assert.ok(performance.now() - t < 3000, `took ${performance.now() - t}ms`);
});
