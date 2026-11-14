import { chromium } from "playwright-core";
import type { Browser, CDPSession, Page } from "playwright-core";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RUNTIME_SOURCE, hashOf, sceneAsset, scenePage } from "../scenes/index.ts";
import type { Scene, SceneInput, Style } from "../scenes/index.ts";

/** Local frames [from, to) of one scene instance. */
export type CaptureRequest = { scene: Scene; style: Style; input: SceneInput; images: Record<string, string>; imageKey: string; scale: number; from: number; to: number };
/** runs: consecutive frames sharing one picture; file is undefined when nothing is visible. Position and size are output pixels. */
export type Captured = { dir: string; x: number; y: number; w: number; h: number; runs: { file?: string; frames: number }[]; warnings: Warning[] };

type Warning = "frame" | "image";
/** Names given to captured pictures. */
export const PICTURE = /^\d{1,3}\.png$/;
const pixels = z.number().min(0).max(16_384);
/** Project folders are passed around, so a cached manifest may have been written by anyone. */
const Manifest = z.object({
  x: pixels, y: pixels, w: pixels.gt(0), h: pixels.gt(0),
  runs: z.array(z.object({ file: z.string().regex(PICTURE).optional(), frames: z.number().int().min(1).max(100_000) })).max(1000),
  warnings: z.array(z.enum(["frame", "image"])).max(2),
});
/** True for a real file, not a link, that carries the signature of its type at `at`. */
export async function startsWith(file: string, signature: string, at = 0): Promise<boolean> {
  try {
    if (!(await lstat(file)).isFile()) return false;
    const f = await open(file), head = Buffer.alloc(signature.length);
    try { await f.read(head, 0, head.length, at); } finally { await f.close(); }
    return head.toString("latin1") === signature;
  } catch { return false; }
}
/** A capture from the cache, or undefined when anything about it is not as captureOne leaves it. */
async function readCaptured(dir: string, frames: number): Promise<Captured | undefined> {
  try {
    const m = Manifest.parse(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
    if (m.runs.reduce((n, r) => n + r.frames, 0) !== frames) return undefined;
    for (const file of new Set(m.runs.flatMap((r) => r.file ?? []))) if (!await startsWith(join(dir, file), "\x89PNG\r\n\x1a\n")) return undefined;
    return { ...m, dir };
  } catch { return undefined; }
}

/** Text from a scene page goes into errors that an assistant reads: one short line, quoted, so it cannot pass for ours. */
const quoted = (text: unknown) => JSON.stringify(String(text).replace(/[^\p{L}\p{N}\p{P}\p{S} ]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200));
/** What the page may warn about. It sends only these names; the words are ours. */
export const WARNINGS: Record<Warning, string> = { frame: "uses requestAnimationFrame, which never fires; it should draw in update(t) instead", image: "could not load one of its images" };
const coordinate = z.number().min(-1e6).max(1e6);
const Scan = z.object({
  states: z.array(z.number().int().min(0)), frames: z.array(z.number().int().min(-1)),
  box: z.tuple([coordinate, coordinate, coordinate, coordinate]).nullable(), warnings: z.array(z.enum(["frame", "image"])).max(2),
});

/** A page kept busy by a broken scene must not hang the job. */
const STEP_MS = 30_000;
const ORIGIN = "http://scene.invalid";
/** Drawing time: 18.7ms a frame with one page, 12.7 with two, 10.4 with three, 9.5 with four. */
const PAGES = 3;

async function launch(): Promise<Browser> {
  try {
    return await chromium.launch({ chromiumSandbox: true, args: [
      "--force-color-profile=srgb", "--hide-scrollbars",
      // Headless Chromium otherwise waits for two 60Hz ticks per capture (33ms).
      "--disable-frame-rate-limit", "--disable-gpu-vsync",
      // Requests are answered by routing below; anything that slips past it meets a dead proxy and no DNS.
      "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ] });
  } catch (e) {
    throw new Error(`Could not start Chromium for graphics and captions. Run "npx playwright-core install chromium". (${(e as Error).message.split("\n")[0]})`);
  }
}

const withTimeout = <T>(work: Promise<T>, what: string): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${STEP_MS / 1000}s. Check it for an endless loop.`)), STEP_MS); })]).finally(() => clearTimeout(timer));
};

async function openScene(browser: Browser, r: CaptureRequest) {
  const { width, height } = r.input.format;
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block", acceptDownloads: false });
  const errors: string[] = [], html = await scenePage(r.scene, r.input);
  await context.routeWebSocket(/.*/, (ws) => { ws.close(); });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === "/scene/") return route.fulfill({ body: html, contentType: "text/html", headers: { "content-security-policy": "default-src 'self' 'unsafe-inline' data: blob:" } });
    const asset = await sceneAsset(url.pathname, r.scene, r.style, r.images);
    return asset ? route.fulfill({ body: asset.body, contentType: asset.type }) : route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => { d.dismiss().catch(() => {}); });
  const name = `Scene "${r.scene.id}"`;
  await withTimeout(page.goto(`${ORIGIN}/scene/`), `${name} loading`);
  const check = () => { if (errors.length) throw new Error(`${name} failed. Its page says: ${quoted(errors[0])}`); };
  check();
  await withTimeout(page.evaluate((input) => (window as any).cutroom.mount(input), r.input), `${name} mounting`).catch((e: Error) => { throw new Error(`${name} failed while mounting. Its page says: ${quoted(e.message.split("\n")[0])}`); });
  check();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  return { page, cdp, name, close: () => context.close() };
}

async function shoot(page: Page, cdp: CDPSession, t: number, clip: { x: number; y: number; width: number; height: number; scale: number }) {
  await page.evaluate((at) => (window as any).cutroom.seek(at), t);
  return Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, clip })).data, "base64");
}

async function captureOne(browser: Browser, r: CaptureRequest, dir: string, onFrame: () => void): Promise<Captured> {
  const { page, cdp, name, close } = await openScene(browser, r);
  try {
    const { fps, width, height } = r.input.format;
    const raw: unknown = await withTimeout(page.evaluate(([a, b, c]) => (window as any).cutroom.scan(a, b, c), [r.from, r.to, fps] as const), `${name} drawing`)
      .catch((e: Error) => { throw new Error(`${name} failed while drawing. Its page says: ${quoted(e.message.split("\n")[0])}`); });
    const parsed = Scan.safeParse(raw), scan = parsed.data;
    if (!scan || scan.frames.length !== r.to - r.from || scan.states.length > scan.frames.length || scan.states.some((f) => f < r.from || f >= r.to) || scan.frames.some((i) => i >= scan.states.length)) throw new Error(`${name} interferes with the runtime, so it cannot be drawn.`);
    // Multiples of 4 keep the region on whole pixels at half size and on chroma boundaries.
    const [l, t, right, bottom] = scan.box ?? [0, 0, 4, 4];
    const x = Math.floor(Math.min(width - 4, Math.max(0, l)) / 4) * 4, y = Math.floor(Math.min(height - 4, Math.max(0, t)) / 4) * 4;
    const w = Math.max(4, Math.ceil((Math.min(width, right) - x) / 4) * 4), h = Math.max(4, Math.ceil((Math.min(height, bottom) - y) / 4) * 4);
    const files: string[] = [];
    for (const [i, frame] of scan.states.entries()) {
      const png = await withTimeout(shoot(page, cdp, frame / fps, { x, y, width: w, height: h, scale: r.scale }), name);
      files.push(`${i}.png`);
      await writeFile(join(dir, `${i}.png`), png);
      onFrame();
    }
    const runs: Captured["runs"] = [];
    let last: number | undefined;
    for (const i of scan.frames) {
      if (i === last) runs.at(-1)!.frames++; else runs.push({ file: files[i], frames: 1 });
      last = i;
    }
    return { dir, x: x * r.scale, y: y * r.scale, w: w * r.scale, h: h * r.scale, runs, warnings: scan.warnings };
  } finally { await close().catch(() => {}); }
}

/** Draws every request, reusing pictures cached from earlier renders. Results keep the order of the requests. */
export async function captureAll(requests: CaptureRequest[], cacheDir: string, o: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}): Promise<{ captured: Captured[]; drawn: number }> {
  const captured: Captured[] = [], todo: { index: number; r: CaptureRequest; dir: string }[] = [];
  const total = requests.reduce((n, r) => n + r.to - r.from, 0) || 1;
  let done = 0, drawn = 0;
  for (const [index, r] of requests.entries()) {
    const dir = join(cacheDir, hashOf(RUNTIME_SOURCE, r.scene.hash, JSON.stringify(r.input), r.imageKey, `${r.scale} ${r.from} ${r.to}`));
    const saved = await readCaptured(dir, r.to - r.from);
    if (saved) { captured[index] = saved; const now = new Date(); await utimes(dir, now, now); done += r.to - r.from; } else todo.push({ index, r, dir });
  }
  if (!todo.length) return { captured, drawn };
  const browser = await launch();
  const stop = () => { browser.close().catch(() => {}); };
  o.signal?.addEventListener("abort", stop, { once: true });
  try {
    o.signal?.throwIfAborted();
    const work = async () => {
      for (let job; (job = todo.shift());) {
        o.signal?.throwIfAborted();
        const tmp = join(cacheDir, `.${randomUUID()}`);
        await mkdir(tmp, { recursive: true });
        try {
          const c = await captureOne(browser, job.r, tmp, () => { drawn++; });
          await writeFile(join(tmp, "manifest.json"), JSON.stringify(c));
          // Whatever is there was unusable, or another process has just made the same thing.
          await rm(job.dir, { recursive: true, force: true });
          await rename(tmp, job.dir).catch((e) => { if (!["ENOTEMPTY", "EEXIST"].includes(e.code)) throw e; });
          captured[job.index] = { ...c, dir: job.dir };
        } finally { await rm(tmp, { recursive: true, force: true }); }
        done += job.r.to - job.r.from;
        o.onProgress?.(done / total);
      }
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(PAGES, todo.length) }, () => work().catch((e) => { todo.length = 0; throw e; })));
    o.signal?.throwIfAborted();
    const failed = results.find((x) => x.status === "rejected");
    if (failed) throw failed.reason;
    return { captured, drawn };
  } finally { o.signal?.removeEventListener("abort", stop); await browser.close().catch(() => {}); }
}
