/** Every kind of voice, in the order in which a name is offered to them. */
import type { Engine } from "../engine.ts";
import { chatterbox } from "./chatterbox.ts";
import { elevenlabs } from "./elevenlabs.ts";
import { kokoro, VOICES } from "./kokoro.ts";
import { mac } from "./mac.ts";

const ENGINES: Engine[] = [mac, chatterbox, elevenlabs, kokoro];
/** The engine that a full name belongs to. */
export const engineOf = (voice: string) => ENGINES.find((e) => voice.startsWith(e.prefix))!;

/** The engine and full name of a voice. With no name: the one in CUTROOM_VOICE, or else Kokoro's best. */
export async function chooseVoice(name: string | undefined, lines: string[]): Promise<{ engine: Engine; voice: string }> {
  const wanted = name?.trim() || process.env.CUTROOM_VOICE?.trim() || "af_heart";
  for (const engine of ENGINES) { const voice = await engine.choose(wanted, lines); if (voice) return { engine, voice }; }
  throw new Error(`There is no voice "${wanted}". Voices: ${Object.entries(VOICES).map(([k, d]) => `${k} (${d})`).join(", ")}. Or "chatterbox" (larger, on this computer), "elevenlabs:" and a voice (cloud), "say:" and a voice of this Mac.`);
}
