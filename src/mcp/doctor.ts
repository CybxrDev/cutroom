/** Checks what Cutroom needs on this computer, and sets up what it can. */
import { constants, existsSync, readdirSync } from "node:fs";
import { access, mkdir, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setupWorker } from "../analyze/index.ts";
import { FFMPEG, FFPROBE, run } from "../core/ffmpeg.ts";
import { home, REPO } from "../core/paths.ts";
import { installLarger, LARGER } from "../voice/engines/chatterbox.ts";
import { listLibrary, loadFormat, loadScene, loadStyle } from "../scenes/library.ts";

export type Check = { name: string; state: "ok" | "problem" | "optional"; detail: string; fix?: string };
const PYTHON = join(REPO, "worker/.venv/bin/python"), MODEL = "mlx-community/whisper-large-v3-turbo";
const first = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim().split("\n").at(-1)!.slice(0, 300);
const version = async (cmd: string, args: string[]) => (await run(cmd, args)).stdout.toString();

const downloaded = (model: string, files: string[]) => {
  const { HF_HUB_CACHE, HF_HOME, XDG_CACHE_HOME } = process.env;
  const at = join(HF_HUB_CACHE ?? join(HF_HOME ?? join(XDG_CACHE_HOME ?? join(homedir(), ".cache"), "huggingface"), "hub"), `models--${model.replace("/", "--")}`, "snapshots");
  try { return readdirSync(at).map((s) => join(at, s)).find((d) => files.some((f) => existsSync(join(d, f)))); } catch { return undefined; }
};
const modelFolder = () => downloaded(MODEL, ["weights.safetensors", "model.safetensors", "weights.npz"]);
const voiceFolder = () => downloaded("hexgrad/Kokoro-82M", ["kokoro-v1_0.pth"]);

const largerFolder = () => downloaded(LARGER.model, [LARGER.file]);

const CHECKS: [string, () => Promise<Omit<Check, "name">>][] = [
  ["Computer", async () => process.platform === "darwin" && process.arch === "arm64" ? { state: "ok", detail: "Mac with Apple silicon" }
    : { state: "problem", detail: `${process.platform} ${process.arch}`, fix: "Speech recognition needs a Mac with Apple silicon. Everything else may work, untested." }],
  ["Node", async () => { const [a, b] = process.versions.node.split(".").map(Number) as [number, number]; return a > 22 || (a === 22 && b >= 18) ? { state: "ok", detail: process.version } : { state: "problem", detail: process.version, fix: "brew upgrade node (22.18 or newer)" }; }],
  ["ffmpeg", async () => {
    const fix = "brew install ffmpeg-full";
    try {
      const v = /version (\S+)/.exec(await version(FFMPEG, ["-version"]))?.[1] ?? "?", have = new Set([...(await version(FFMPEG, ["-hide_banner", "-filters"])).matchAll(/^ \S+ +(\S+)/gm)].map((m) => m[1]));
      await version(FFPROBE, ["-version"]);
      const missing = ["zscale", "tonemap", "rubberband", "drawtext", "perspective", "xfade", "ebur128", "afftdn", "gblur"].filter((f) => !have.has(f));
      return missing.length ? { state: "problem", detail: `${FFMPEG} ${v} lacks ${missing.join(", ")}`, fix } : { state: "ok", detail: `${v} at ${FFMPEG}` };
    } catch (e) { return { state: "problem", detail: first(e), fix }; }
  }],
  ["Speech, voice and face worker", async () => {
    if (!existsSync(PYTHON)) return { state: "problem", detail: "not installed", fix: "cutroom setup (needs uv: brew install uv)" };
    try { await run(PYTHON, ["-I", "-c", "import mlx_whisper, onnxruntime, cv2, numpy, kokoro_mlx, misaki, spacy"]); return { state: "ok", detail: "installed" }; } catch (e) { return { state: "problem", detail: first(e), fix: "cutroom setup" }; }
  }],
  ["Speech model", async () => modelFolder() ? { state: "ok", detail: "large-v3-turbo downloaded" } : { state: "problem", detail: "not downloaded", fix: "cutroom setup (downloads 1.6 GB; otherwise the first analysis does)" }],
  ["Voice model", async () => voiceFolder() ? { state: "ok", detail: "Kokoro-82M downloaded" } : { state: "optional", detail: "not downloaded: the first narration does it (330 MB)", fix: "cutroom setup" }],
  ["Larger voice", async () => {
    const program = existsSync(LARGER.python), model = largerFolder();
    return program && model ? { state: "ok", detail: "Chatterbox Turbo installed: choose it with the voice \"chatterbox\"" } : { state: "optional", detail: program || model ? "only partly installed" : "not installed, and not needed: Chatterbox Turbo, for Macs with 16 GB of memory or more", fix: LARGER.fix };
  }],
  ["Cloud voice", async () => process.env.ELEVENLABS_API_KEY ? { state: "ok", detail: "ElevenLabs key set (not tried): choose it with \"elevenlabs:\" and a voice" } : { state: "optional", detail: "no ElevenLabs key, and none needed", fix: `Put ELEVENLABS_API_KEY in ${join(REPO, ".env")}. Scripts voiced with it leave this computer` }],
  ["Graphics browser", async () => {
    const { chromium } = await import("playwright-core"), fix = "cutroom setup, or npx playwright-core install chromium";
    try { const b = await chromium.launch(); const v = b.version(); await b.close(); return { state: "ok", detail: `Chromium ${v}` }; } catch (e) { return { state: "problem", detail: (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200), fix }; }
  }],
  ["Studio app", async () => existsSync(join(REPO, "studio-ui/dist/index.html")) ? { state: "ok", detail: "built" } : { state: "problem", detail: "not built", fix: "cutroom setup (it is also built when Studio first opens)" }],
  ["Library", async () => {
    const bad: string[] = [], kinds = [["scenes", loadScene], ["styles", loadStyle], ["formats", loadFormat]] as const;
    let n = 0;
    for (const [kind, load] of kinds) for (const id of await listLibrary(kind)) { n++; await load(id).catch((e: Error) => bad.push(`${kind}/${id}: ${e.message.split("\n").slice(0, 3).join(" ")}`)); }
    return bad.length ? { state: "problem", detail: bad.join("; ").slice(0, 600), fix: "Correct or delete those files" } : { state: "ok", detail: `${n} items load` };
  }],
  ["Storage", async () => {
    try {
      await mkdir(home(), { recursive: true }); await access(home(), constants.W_OK);
      const s = await statfs(home()), free = s.bavail * s.bsize / 1e9;
      return free < 5 ? { state: "problem", detail: `only ${free.toFixed(1)} GB free at ${home()}`, fix: "Free some space, or point CUTROOM_HOME to another disk" } : { state: "ok", detail: `${home()}, ${Math.round(free)} GB free` };
    } catch (e) { return { state: "problem", detail: `cannot write to ${home()}: ${first(e)}`, fix: "Allow access to that folder, or set CUTROOM_HOME" }; }
  }],
  ["yt-dlp", async () => { try { return { state: "ok", detail: (await version("yt-dlp", ["--version"])).trim() }; } catch { return { state: "optional", detail: "not installed: links to video sites will not work", fix: "brew install yt-dlp" }; } }],
  ["Stock media keys", async () => {
    const off = ["PEXELS_API_KEY", "PIXABAY_API_KEY", "GIPHY_API_KEY"].filter((k) => !process.env[k]);
    // One without the other does nothing, which is easy to miss.
    const id = !!process.env.OPENVERSE_CLIENT_ID, secret = !!process.env.OPENVERSE_CLIENT_SECRET, more = id && secret ? "" : id || secret ? `${id ? "OPENVERSE_CLIENT_SECRET" : "OPENVERSE_CLIENT_ID"} is missing, so Openverse is searched without an account` : "OPENVERSE_CLIENT_ID and OPENVERSE_CLIENT_SECRET not set: about ten Openverse searches a day";
    return off.length || more ? { state: "optional", detail: [off.length && `${off.join(", ")} not set: fewer stock videos and GIFs`, more].filter(Boolean).join("; "), fix: `Get free keys and put them in ${join(REPO, ".env")}` } : { state: "ok", detail: "all set" };
  }],
];
export const doctor = (): Promise<Check[]> => Promise.all(CHECKS.map(async ([name, check]) => ({ name, ...await check().catch((e): Omit<Check, "name"> => ({ state: "problem", detail: first(e) })) })));

export async function setup(say: (line: string) => void, o: { larger?: boolean } = {}): Promise<boolean> {
  const steps: [string, () => Promise<unknown>][] = [
    ["Python environment for speech, voices and faces (about 350 MB the first time)", setupWorker],
    ["Speech model (1.6 GB the first time)", async () => { if (!modelFolder()) await run(PYTHON, ["-I", "-c", "import sys; from huggingface_hub import snapshot_download; snapshot_download(sys.argv[1])", MODEL], { env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: "1" } }); }],
    ["Voice model (330 MB the first time)", async () => { if (!voiceFolder()) await run(PYTHON, ["-I", join(REPO, "worker/cutroom_voice.py"), "download"]); }],
    ...(o.larger ? [["Larger voice, Chatterbox Turbo (3.9 GB the first time)", installLarger] as [string, () => Promise<unknown>]] : []),
    ["Browser for graphics and captions", async () => { const { chromium } = await import("playwright-core"); if (!existsSync(chromium.executablePath())) await run(process.execPath, [join(REPO, "node_modules/playwright-core/cli.js"), "install", "chromium"]); }],
    ["Studio app", async () => { const { build } = await import("vite"); await build({ root: join(REPO, "studio-ui"), configFile: join(REPO, "studio-ui/vite.config.ts"), logLevel: "error" }); }],
  ];
  let good = true;
  for (const [name, work] of steps) { say(`... ${name}`); try { await work(); say("    done"); } catch (e) { good = false; say(`    failed: ${e instanceof Error ? e.message : e}`); } }
  return good;
}
