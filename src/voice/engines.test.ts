import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
const HOME = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-engines-"));
delete process.env.CUTROOM_VOICE; delete process.env.ELEVENLABS_API_KEY;
const { chooseVoice } = await import("./engines/index.ts"), { fromLetters } = await import("./engines/elevenlabs.ts"), { groups, pauseAfter } = await import("./pacing.ts"), { readLine, readScript } = await import("./script.ts"), { divide } = await import("./sound.ts");
const { getPauses, narrate } = await import("./narrate.ts"), store = await import("../core/store.ts"), { Editor, loadContext } = await import("../mcp/build.ts"), { Timeline } = await import("../core/schema.ts"), { callTool } = await import("../mcp/server.ts");

const KEY = "sk_secret_of_the_user", VOICE = "21m00Tcm4TlvDq8ikWAM";
type Asked = { path: string; key: unknown; body: { text: string; previous_text?: string; next_text?: string; model_id: string; voice_settings?: object } };
const asked: Asked[] = [];
let answer: ((req: IncomingMessage) => { status: number; body: object; headers?: Record<string, string> } | undefined) | undefined;
/** Sound as the documented API returns it: a tone for each letter, silence for a space, longer after a sentence. */
function speech(text: string) {
  const starts: number[] = [], ends: number[] = [], parts: Buffer[] = [Buffer.alloc(4800 * 2)];
  let t = 0.2;
  [...text].forEach((ch, i) => {
    const long = /[\p{L}\p{N}]/u.test(ch) ? 0.06 : ch === " " ? (/[.!?]/.test(text[i - 1] ?? "") ? 0.4 : 0.03) : 0.01, b = Buffer.alloc(Math.round(long * 24000) * 2);
    if (long === 0.06) for (let k = 0; k < b.length / 2; k++) b.writeInt16LE(Math.round(9000 * Math.sin(k * 0.12)), k * 2);
    starts.push(t); t += long; ends.push(t); parts.push(b);
  });
  parts.push(Buffer.alloc(9600 * 2));
  return { audio_base64: Buffer.concat(parts).toString("base64"), alignment: { characters: [...text], character_start_times_seconds: starts, character_end_times_seconds: ends }, normalized_alignment: null };
}
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (d: Buffer) => { raw += d; }).on("end", () => {
    const body = raw ? JSON.parse(raw) as Asked["body"] : { text: "", model_id: "" }, own = answer?.(req);
    asked.push({ path: req.url!, key: req.headers["xi-api-key"], body });
    const { status, body: out, headers } = own ?? { status: 200, body: req.url!.startsWith("/v2/voices") ? { voices: [{ voice_id: VOICE, name: "Rachel", category: "premade" }], has_more: false } : speech(body.text), headers: undefined };
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(out));
  });
});
before(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); process.env.ELEVENLABS_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
after(() => { server.close(); server.closeAllConnections(); });

test("marks are read off a script, and other brackets stay directions", () => {
  const s = readScript("Then he checks the score. [pause]\n[alone] Zero?!\n[pause 1.2s]\nNine hours. [show clock]\n- [PAUSE 9] The end.");
  assert.deepEqual(s.lines, ["Then he checks the score.", "Zero?!", "Nine hours.", "The end."]); assert.equal(s.directions, 1);
  assert.deepEqual(s.marks, [{ after: 0.8 }, { alone: true, after: 1.2 }, {}, { before: 1.4 }]);
  assert.deepEqual(readScript("[alone] One. Two. [pause]").marks, [{ alone: true }, { alone: true, after: 0.8 }]);
  assert.deepEqual(readLine("[pause 0.5] Hi [wave] there"), { text: "Hi there", mark: { before: 0.5 } }); assert.equal(readLine("[pause]").text, "");
});

test("two to four lines are spoken together, and a reveal by itself", () => {
  const plan = (n: number, marks: Record<number, object> = {}, text = "It is a line.") => groups(Array(n).fill(text), Array.from({ length: n }, (_, i) => marks[i] ?? {})).map((g) => g.length);
  assert.deepEqual(plan(1), [1]); assert.deepEqual(plan(4), [4]); assert.deepEqual(plan(5), [3, 2]); assert.deepEqual(plan(9), [3, 3, 3]);
  assert.deepEqual(plan(6, { 3: { alone: true } }), [3, 1, 2]); assert.deepEqual(plan(4, { 1: { after: 1 } }), [2, 2]); assert.deepEqual(plan(4, { 1: { before: 1 } }), [1, 3]);
  assert.deepEqual(plan(4, {}, "x".repeat(100)), [2, 2]); assert.deepEqual(plan(2, {}, "x".repeat(400)), [1, 1]); assert.deepEqual(groups([], []), []);
});

test("silence after a line is what was asked for, or else natural", () => {
  assert.equal(pauseAfter("Done.", {}, {}, 0.1), 0.3); assert.equal(pauseAfter("Done.", {}, {}, 0.42), 0.42); assert.equal(pauseAfter("Done.", {}, {}, 2), 0.6); assert.equal(pauseAfter("Done.", {}, {}, undefined), 0.45);
  assert.equal(pauseAfter("Done.", {}, { alone: true }, undefined), 0.7); assert.equal(pauseAfter("Done.", { after: 1 }, { alone: true }, undefined), 1); assert.equal(pauseAfter("Done.", {}, { before: 0.2 }, 0.5), 0.2);
  assert.ok(pauseAfter("When she", {}, {}, 0) < 0.1); assert.ok(pauseAfter("I met Dr.", {}, {}, 0.05) < 0.1);
});

test("a take is cut in the silence between its lines, and short sentences get room", () => {
  const tone = (s: number) => { const b = Buffer.alloc(Math.round(s * 24000) * 2); for (let k = 0; k < b.length / 2; k++) b.writeInt16LE(Math.round(9000 * Math.sin(k * 0.12)), k * 2); return b; }, quiet = (s: number) => Buffer.alloc(Math.round(s * 24000) * 2);
  // "No sleep. No." with 0.05s between the sentences, then 0.4s, then "Go." The word times are a little off, as a recognizer's are.
  const sound = Buffer.concat([quiet(0.06), tone(0.5), quiet(0.05), tone(0.3), quiet(0.4), tone(0.3), quiet(0.09)]);
  const [a, b] = divide({ sound, lines: [{ n: 1, words: [[0.06, 0.3], [0.3, 0.56], [0.61, 0.95]] }, { n: 2, words: [[1.27, 1.61]] }] }, new Map([[1, "No sleep. No."], [2, "Go."]]));
  assert.ok(Math.abs(a!.rest! - 0.4) < 0.03, `${a!.rest}`); assert.ok(Math.abs(a!.words[2]![1] - a!.words[2]![0] - 0.3) < 0.03);
  assert.ok(a!.words[2]![0] - a!.words[1]![1] >= 0.2, "a breath between two sentences of one line"); assert.ok(Math.abs(b!.words[0]![0] - 0.2) < 0.03);
  assert.ok(Math.abs((a!.sound.length + b!.sound.length - sound.length) / 48000 - 0.17) < 0.03); assert.equal(b!.rest, undefined);
});

test("one name chooses the kind of voice, and nothing is fetched or sent for the others", async () => {
  const pick = async (v?: string) => { const r = await chooseVoice(v, ["Hi."]); return `${r.engine.id} ${r.voice}`; };
  assert.equal(await pick(), "kokoro af_heart"); assert.equal(await pick("Puck"), "kokoro am_puck"); await assert.rejects(pick("bob"), /chatterbox.*elevenlabs:.*say:/s); await assert.rejects(pick("chatterbox:me.wav"), /does not copy/);
  await assert.rejects(pick("elevenlabs:Rachel"), /ELEVENLABS_API_KEY/); assert.equal(asked.length, 0);
  process.env.CUTROOM_VOICE = "bm_george"; assert.equal(await pick(), "kokoro bm_george"); delete process.env.CUTROOM_VOICE;
  process.env.ELEVENLABS_API_KEY = KEY;
  assert.equal(await pick(`elevenlabs:${VOICE}`), `elevenlabs elevenlabs:${VOICE}`); assert.equal(asked.length, 0);
  assert.equal(await pick("ElevenLabs: rachel"), `elevenlabs elevenlabs:${VOICE}`); await assert.rejects(pick("elevenlabs:Bob"), /no voice "Bob".*Rachel \(21m00/); await assert.rejects(pick("elevenlabs"), /Rachel/);
  const real = process.env.ELEVENLABS_API_URL; process.env.ELEVENLABS_API_URL = "https://elevenlabs.io.example.com"; await assert.rejects(pick("elevenlabs:x"), /must be an https address/); process.env.ELEVENLABS_API_URL = real;
});

test("times of letters become times of words", () => {
  const a = { characters: [..."Win now. 5"], character_start_times_seconds: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], character_end_times_seconds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
  assert.deepEqual(fromLetters(["Win", "now.", "5"], a), [[0, 3], [4, 7], [9, 10]]); assert.equal(fromLetters(["Win", "then.", "5"], a), undefined);
});

test("a cloud narration, against an imitation of the documented API", async () => {
  process.env.ELEVENLABS_API_KEY = KEY; asked.length = 0;
  const p = (await store.createProject("Cloud")).id, script = ["Nobody played it.", "It gave everyone coins.", "Zero?!", "Never fix it."];
  const a = await narrate(p, { script, marks: [{}, {}, { alone: true }, {}], voice: `elevenlabs:${VOICE}`, say: { coins: "koynz" } });
  assert.deepEqual(asked.map((x) => x.body.text), ["Nobody played it. It gave everyone koynz.", "Zero?!", "Never fix it."]);
  assert.ok(asked.every((x) => x.key === KEY && x.path === `/v1/text-to-speech/${VOICE}/with-timestamps?output_format=pcm_24000` && x.body.model_id === "eleven_multilingual_v2" && !x.body.voice_settings));
  assert.deepEqual(a.lines.map((l) => +l.pause.toFixed(2)).slice(1), [0.7, 0.55, 0.45]); assert.ok(Math.abs(a.lines[0]!.pause - 0.41) < 0.03, `${a.lines[0]!.pause}`);
  assert.match(a.tell!, /sent to ElevenLabs/); assert.match(a.media.attribution!.license, /free plan/);
  const t = (await store.getTranscript(p, a.media.id))!; assert.deepEqual(t.phrases.map((x) => x.text), script); assert.equal(t.model, "eleven_multilingual_v2");
  // "Nobody" is six letters of 0.06s.
  assert.ok(Math.abs(t.words[0]!.end - t.words[0]!.start - 0.36) < 0.02);

  asked.length = 0;
  const b = await narrate(p, { narration: a.media.id, lines: { 2: "It gave everyone gems." } });
  assert.deepEqual(asked.map((x) => x.body), [{ text: "It gave everyone gems.", model_id: "eleven_multilingual_v2", previous_text: "Nobody played it." }]); // only the new line is paid for
  assert.deepEqual(b.replaced, [{ line: 2, before: "p1", now: "p4" }]);
  await narrate(p, { narration: a.media.id, script, marks: [{ after: 1.2 }, {}, { alone: true }, {}] }); assert.equal(asked.length, 1, "a changed pause voices nothing");
  const ctx = await loadContext(p); assert.equal(ctx.pauses!.get(`${a.media.id}:${t.phrases[0]!.wordIds.at(-1)}`), 1.2);
  await assert.rejects(narrate(p, { narration: a.media.id, voice: "af_heart" }), /separate narrations/); await assert.rejects(narrate(p, { script: ["Hi."], voice: `elevenlabs:${VOICE}`, speed: 1.5 }), /0\.7 to 1\.2/);
  // The key is in no file and no message.
  for (const f of ["project.json", `analysis/${a.media.id}/narration.json`, `analysis/${a.media.id}/transcript.json`]) assert.ok(!readFileSync(join(HOME, "projects", p, f), "utf8").includes(KEY));
  answer = () => ({ status: 401, body: { detail: { status: "invalid_api_key", message: `Invalid key ${KEY}` } } });
  const said = await callTool("narrate", { project: p, script: "Hi.", voice: `elevenlabs:${VOICE}` }); answer = undefined;
  assert.match(JSON.stringify(said), /401.*Check ELEVENLABS_API_KEY/); assert.ok(!JSON.stringify(said).includes(KEY));
  let tries = 0; answer = () => (++tries < 3 ? { status: 429, body: {} } : undefined);
  await narrate(p, { script: ["Hi."], voice: `elevenlabs:${VOICE}` }); assert.equal(tries, 3); answer = undefined;
  asked.length = 0; answer = (r) => (r.url === "/stolen" ? undefined : { status: 307, body: {}, headers: { location: "/stolen" } });
  await assert.rejects(narrate(p, { script: ["Hi."], voice: `elevenlabs:${VOICE}` }), /cannot be reached/); answer = undefined; assert.ok(!asked.some((x) => x.path === "/stolen"), "the key does not follow a redirect");
});

test("a line of an older narration is voiced again when its silence is too short for the pause", async () => {
  process.env.ELEVENLABS_API_KEY = KEY; asked.length = 0;
  const p = (await store.createProject("Older")).id, script = ["Nobody played it.", "It gave everyone coins."], a = await narrate(p, { script, voice: `elevenlabs:${VOICE}` }), t = (await store.getTranscript(p, a.media.id))!;
  const file = join(HOME, "projects", p, `analysis/${a.media.id}/transcript.json`), old = structuredClone(t), [one, two] = old.phrases; one!.end = two!.start - 0.4; old.words.find((w) => w.id === one!.wordIds.at(-1))!.end = one!.end;
  writeFileSync(file, JSON.stringify(old)); asked.length = 0;
  await narrate(p, { narration: a.media.id, script, marks: [{ after: 0.3 }, {}] }); assert.equal(asked.length, 0);
  const b = await narrate(p, { narration: a.media.id, script, marks: [{ after: 1.2 }, {}] }); assert.equal(asked.length, 1); assert.deepEqual(b.lines.map((l) => l.fresh), [true, false]); assert.equal(b.replaced.length, 1);
  asked.length = 0; await narrate(p, { narration: a.media.id, script, marks: [{ after: 1.3 }, {}] }); assert.equal(asked.length, 0, "only once");
});

test("the picture of a beat covers the pause after it, and a pause within a line stays", async () => {
  process.env.ELEVENLABS_API_KEY = KEY;
  const p = (await store.createProject("Picture")).id, voice = `elevenlabs:${VOICE}`, { media } = await narrate(p, { script: ["Nobody? Nobody at all.", "The end."], voice }), blank = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }] });
  const e = new Editor(await loadContext(p), blank, undefined, {}); e.insertClips(0, ["p0", "p1"].map((from) => ({ media: media.id, from, second: { scene: "big-number", props: { value: 1 } } }))); await e.queue();
  const t = e.finish(); assert.equal(t.main.length, 2, "not split at its question mark"); const long = (x: typeof t, i: number) => x.main[i]!.out - x.main[i]!.in;
  await narrate(p, { narration: media.id, lines: { 1: "[pause] Nobody? Nobody ever did. [pause 1.4]" } });
  const n = new Editor(await loadContext(p), t, undefined, {}, t); await n.apply({ op: "replace", ids: ["c1"], clips: [{ media: media.id, from: "p2" }] }); const u = n.finish();
  assert.ok(long(u, 0) > long(t, 0) + 0.7); assert.ok(Math.abs(u.overlays[0]!.duration - long(u, 0)) < 0.05, `${u.overlays[0]!.duration} for ${long(u, 0)}`);
});

test("clips of a narration keep its pauses, and add up to them", async () => {
  process.env.ELEVENLABS_API_KEY = KEY;
  const p = (await store.createProject("Pauses")).id, { media, lines } = await narrate(p, { script: ["Nobody played it.", "Then she said it.", "Zero?!", "The end."], marks: [{}, { after: 1 }, { alone: true }, {}], voice: `elevenlabs:${VOICE}` });
  const ctx = await loadContext(p), blank = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "c0", mediaId: "x", in: 0, out: 1 }] }), words = ctx.transcripts.get(media.id)!.words;
  const gaps = async (clips: object[]) => { const e = new Editor(ctx, blank, undefined, {}); e.insertClips(0, clips); await e.queue(); const { main } = e.finish(); return main.slice(1).map((c, i) => { const a = main[i]!, last = words.findLast((w) => w.end <= a.out + 0.001)!, first = words.find((w) => w.start >= c.in - 0.001)!; return a.out - last.end + first.start - c.in; }); };
  const want = lines.slice(0, 3).map((l) => l.pause);
  for (const clips of [lines.map((l) => ({ media: media.id, from: l.phrase })), [{ media: media.id, from: "p0", to: "p3" }], lines.map((l) => ({ media: media.id, from: l.phrase, tighten: false }))]) (await gaps(clips)).forEach((g, i) => assert.ok(Math.abs(g - want[i]!) < 0.02, `${g} for ${want[i]}`));
  assert.equal((await getPauses(p, { ...ctx.transcripts.get(media.id)!, mediaId: "m9" })).size, 0);
});
