/** Cloud, with the user's own account: ElevenLabs. The text of the script leaves this computer. Written from its API reference. */
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { respelled } from "../engine.ts";
import type { Engine, Line, Spoken, Times, Voicing } from "../engine.ts";
import { listen, trimmed } from "../sound.ts";

const MODEL = "eleven_multilingual_v2", ID = /^[A-Za-z0-9]{16,40}$/, SLOWEST = 0.7, FASTEST = 1.2;
const Alignment = z.object({ characters: z.array(z.string()), character_start_times_seconds: z.array(z.number()), character_end_times_seconds: z.array(z.number()) });
const Speech = z.object({ audio_base64: z.string(), alignment: Alignment.nullish() });
const Voices = z.object({ voices: z.array(z.object({ voice_id: z.string(), name: z.string().nullish(), category: z.string().nullish() })) });

function key(): string {
  const k = process.env.ELEVENLABS_API_KEY?.trim();
  if (!k) throw new Error("ElevenLabs needs the user's own key: ELEVENLABS_API_KEY in Cutroom's .env file. Then restart the assistant. Without one use a voice of this computer, such as af_heart.");
  return k;
}
/** The key only ever goes to ElevenLabs, or to an imitation on this computer. */
function server(): string {
  const url = new URL(process.env.ELEVENLABS_API_URL?.trim() || "https://api.elevenlabs.io"), own = url.protocol === "https:" && /(^|\.)elevenlabs\.io$/.test(url.hostname);
  if (!own && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("ELEVENLABS_API_URL must be an https address of elevenlabs.io.");
  return url.origin;
}
async function ask(path: string, body: object | undefined, signal: AbortSignal | undefined): Promise<unknown> {
  const secret = key(), url = server() + path;
  for (let tries = 0; ; tries++) {
    const limit = AbortSignal.timeout(180_000);
    let r: Response;
    // A redirect would take the key to another server.
    try { r = await fetch(url, { method: body ? "POST" : "GET", redirect: "error", headers: { "xi-api-key": secret, ...(body && { "content-type": "application/json" }) }, ...(body && { body: JSON.stringify(body) }), signal: signal ? AbortSignal.any([signal, limit]) : limit }); }
    catch (e) { signal?.throwIfAborted(); throw new Error(limit.aborted ? "ElevenLabs did not answer within three minutes. Try again." : `ElevenLabs cannot be reached (${(e as Error).name}). Check the internet connection.`); }
    if (r.ok) return r.json().catch(() => { throw new Error("ElevenLabs sent an answer that cannot be read. Try again."); });
    if ((r.status === 429 || r.status >= 500) && tries < 2) { await r.body?.cancel(); await wait((url.startsWith("https:") ? 2000 : 10) * (tries + 1), undefined, signal ? { signal } : {}); continue; }
    const { detail } = await r.json().catch(() => ({})) as { detail?: unknown }, d = detail as { message?: unknown } | string | undefined;
    const why = (typeof d === "string" ? d : typeof d?.message === "string" ? d.message : "").replaceAll(secret, "[key]").replace(/\s+/g, " ").slice(0, 240);
    throw new Error(`ElevenLabs refused (${r.status}${why ? `: ${why}` : ""}). ${r.status === 401 ? "Check ELEVENLABS_API_KEY in .env, and that the key may use text to speech." : r.status === 404 ? "Check the voice." : r.status === 429 ? "Its limit is reached; wait or check the plan." : "Nothing was changed."}`);
  }
}
async function voices(search?: string) {
  return Voices.parse(await ask(`/v2/voices?page_size=100${search ? `&search=${encodeURIComponent(search)}` : ""}`, undefined, undefined)).voices;
}

/** Times of the written words from those of the letters that were sent. Undefined when the answer is not about this text. */
export function fromLetters(sent: string[], a: z.infer<typeof Alignment>): Times | undefined {
  if (a.characters.join("") !== sent.join(" ") || a.character_start_times_seconds.length !== a.characters.length || a.character_end_times_seconds.length !== a.characters.length) return undefined;
  const owner = sent.flatMap((w, i) => [...Array(w.length).fill(i), -1]), out: Times = sent.map(() => null);
  let at = 0;
  a.characters.forEach((ch, k) => {
    const i = owner[at]!, start = a.character_start_times_seconds[k]!, end = a.character_end_times_seconds[k]!;
    at += ch.length;
    // A full stop lasts as long as the pause after it, which does not belong to the word.
    if (i >= 0 && /[\p{L}\p{N}]/u.test(ch)) out[i] = [out[i]?.[0] ?? start, Math.max(end, start)];
  });
  return out;
}

/** Lines that need a voice, next to each other, and what is said before and after them. */
function requests(takes: Line[][]): { lines: Line[]; before: string; after: string }[] {
  return takes.flatMap((t) => {
    const out: { lines: Line[]; before: string; after: string }[] = [], text = (ls: Line[]) => ls.map((l) => l.text).join(" ");
    for (let i = 0; i < t.length;) { if (t[i]!.known) { i++; continue; } let j = i; while (j < t.length && !t[j]!.known) j++; out.push({ lines: t.slice(i, j), before: text(t.slice(0, i)), after: text(t.slice(j)) }); i = j; }
    return out;
  });
}

export const elevenlabs: Engine = {
  id: "elevenlabs", prefix: "elevenlabs:", kind: "cloud voice, ElevenLabs", model: MODEL,
  tell: "Tell the user: the text of these lines was sent to ElevenLabs and used credits of their account. Its free plan does not allow commercial use and asks for credit to elevenlabs.io.",
  async choose(voice) {
    const m = /^(?:elevenlabs|eleven)(?::\s*(.*))?$/i.exec(voice);
    if (!m) return undefined;
    const name = m[1]?.trim();
    key();
    if (name && ID.test(name)) return `elevenlabs:${name}`;
    const known = await voices(name), same = (s: string) => s.toLowerCase().trim(), hits = name ? known.filter((v) => same(v.name ?? "") === same(name)) : [], near = name ? known.filter((v) => same(v.name ?? "").startsWith(same(name))) : [], hit = hits[0] ?? (near.length === 1 ? near[0] : undefined);
    if (hit) return `elevenlabs:${hit.voice_id}`;
    const all = name && !known.length ? await voices() : known;
    throw new Error(`${name ? `The ElevenLabs account has no voice "${name}".` : "Say which ElevenLabs voice."} Write "elevenlabs:" and a name or id: ${all.slice(0, 40).map((v) => `${(v.name ?? "?").replace(/[\s\p{Cc}]+/gu, " ").slice(0, 60)} (${v.voice_id})`).join(", ") || "it has none"}.`);
  },
  async speak(takes, v: Voicing, c) {
    if (v.speed < SLOWEST || v.speed > FASTEST) throw new Error(`ElevenLabs speaks at speeds from ${SLOWEST} to ${FASTEST}, not ${v.speed}.`);
    const todo = requests(takes), out: Spoken[] = [], lost: { lines: Line[]; sound: Buffer; at: number }[] = [];
    for (const [i, r] of todo.entries()) {
      c.report(0.03 + 0.55 * i / todo.length, "Speaking, at ElevenLabs");
      const sent = r.lines.flatMap((l) => respelled(l.text, v.say)), body = { text: sent.join(" "), model_id: MODEL, ...(r.before && { previous_text: r.before }), ...(r.after && { next_text: r.after }), ...(v.speed !== 1 && { voice_settings: { speed: v.speed } }) };
      const said = Speech.parse(await ask(`/v1/text-to-speech/${encodeURIComponent(v.voice.slice("elevenlabs:".length))}/with-timestamps?output_format=pcm_24000`, body, c.signal)), pcm = Buffer.from(said.audio_base64, "base64");
      const { sound, cut } = trimmed(pcm.subarray(0, pcm.length & ~1)), times = said.alignment && fromLetters(sent, said.alignment);
      if (!sound.length) throw new Error(`ElevenLabs made no sound for line ${r.lines[0]!.n}.`);
      if (!times) { lost.push({ lines: r.lines, sound, at: out.length }); out.push({ sound, lines: [] }); continue; }
      const end = sound.length / 48000, clip = (t: number) => Math.min(end, Math.max(0, t - cut));
      let k = 0;
      out.push({ sound, lines: r.lines.map((l) => ({ n: l.n, words: l.text.split(" ").map(() => { const t = times[k++]; return t ? [clip(t[0]), Math.max(clip(t[1]), clip(t[0]) + 0.01)] : null; }) })) });
    }
    if (lost.length) { const heard = await listen(lost.map((x) => x.lines), lost.map((x) => x.sound), c); heard.takes.forEach((t, i) => { out[lost[i]!.at] = t; }); return { takes: out, language: heard.language, ...(heard.unsure && { unsure: heard.unsure }) }; }
    return { takes: out, language: "en" };
  },
  credit: (voice) => ({ source: `ElevenLabs voice ${voice.slice("elevenlabs:".length)}`, license: "synthetic voice under the user's ElevenLabs plan: the free plan allows no commercial use and requires credit to elevenlabs.io", creditRequired: false }),
};
