import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { importMedia } from "../analyze/index.ts";
import { FFMPEG, run } from "../core/ffmpeg.ts";
import { assetsDir, home } from "../core/paths.ts";
import type { Media } from "../core/schema.ts";
import { getProject, readJson, updateProject, writeJson } from "../core/store.ts";
import { HttpError, download, guardedProxy, parseUrl, publicAddress } from "./net.ts";
import { hash } from "./preview.ts";
import { enlargement, findItem, isSound, refOf, shape } from "./search.ts";
import { incompetechTrack } from "./incompetech.ts";
import { clean, decodeEntities } from "./text.ts";
import type { Item, StockResult, Variant } from "./types.ts";
import { verifyMedia } from "./verify.ts";

/** The licence record saved beside every downloaded file as <file>.json. */
export const Sidecar = z.object({
  source: z.string(), title: z.string(), author: z.string().optional(), license: z.string(), licenseUrl: z.string().optional(), creditRequired: z.boolean(), credit: z.string().optional(),
  pageUrl: z.string(), downloadedAt: z.string(), notes: z.array(z.string()).optional(),
});
export type Sidecar = z.infer<typeof Sidecar>;
export type Fetched = { media: Media; license: Sidecar; warnings: string[] };
export type FetchStockOptions = { target?: { width: number; height: number }; role?: Media["role"]; signal?: AbortSignal };
export type FetchUrlOptions = { start?: number; end?: number; role?: Media["role"]; signal?: AbortSignal };

const MAX_BYTES = 500e6, MAX_SITE_BYTES = 2e9, MAX_SITE_MS = 15 * 60_000;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "media";

/** Gives work a private folder inside the project, then files what it made under a safe name with its licence. The same key is downloaded once. */
async function adopt(projectId: string, key: string, role: Media["role"], work: (dir: string) => Promise<{ file: string; sidecar: Omit<Sidecar, "downloadedAt">; warnings: string[] }>): Promise<Fetched> {
  await getProject(projectId);
  const dir = assetsDir(projectId), tail = `-${hash(key).slice(0, 10)}.`;
  await mkdir(dir, { recursive: true });
  const attach = async (file: string, license: Sidecar, warnings: string[]): Promise<Fetched> => {
    const attribution = { source: license.source, url: license.pageUrl, ...(license.author && { author: license.author }), license: license.license, creditRequired: license.creditRequired };
    const media = await importMedia(projectId, file, role);
    await updateProject(projectId, (p) => { p.media.find((m) => m.id === media.id)!.attribution = attribution; });
    return { media: { ...media, attribution }, license, warnings };
  };
  const names = await readdir(dir), old = names.find((n) => n.includes(tail) && !n.endsWith(".json") && names.includes(`${n}.json`));
  if (old) {
    const license = await readJson(join(dir, `${old}.json`), Sidecar);
    if (license) return attach(join(dir, old), license, []);
  }
  const tmp = await mkdtemp(join(dir, ".download-"));
  try {
    const { file, sidecar, warnings } = await work(tmp);
    const final = join(dir, `${slug(sidecar.title)}${tail}${await verifyMedia(file)}`), license = Sidecar.parse({ ...sidecar, downloadedAt: new Date().toISOString() });
    await writeJson(`${final}.json`, license);
    await rename(file, final);
    try { return await attach(final, license, warnings); } catch (e) { await rm(final, { force: true }); await rm(`${final}.json`, { force: true }); throw e; }
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

const refusedForNow = (e: unknown): e is HttpError => e instanceof HttpError && (e.status === 429 || e.status === 503);
/** Hosts briefly answer 429 after a burst of previews. Waits as long as the host asks, or 5 seconds, and tries once more. */
async function patient(url: string, file: string, signal?: AbortSignal) {
  try { return await download(url, file, { maxBytes: MAX_BYTES, signal }); } catch (e) {
    const secs = refusedForNow(e) ? e.retryAfter ?? 5 : Infinity;
    if (secs > 30) throw e;
    await sleep(secs * 1000, undefined, { signal });
    return download(url, file, { maxBytes: MAX_BYTES, signal });
  }
}
/** Wikimedia keeps pictures ready in a few sizes. Its full-size files are refused far more readily. */
const readyMade = (v: Variant) => /\/thumb\//.test(v.url);

/** The smallest version that fills the target without enlarging, then the larger and the next best as fallbacks. */
export function chooseVariants(all: Variant[], target: { width: number; height: number }): Variant[] {
  const usable = all.filter((v) => (v.bytes ?? 0) <= MAX_BYTES), area = (v: Variant) => v.width * v.height, covers = (v: Variant) => enlargement(v, target) <= (readyMade(v) ? 1.1 : 1.01);
  return [...usable.filter(covers).sort((a, b) => area(a) - area(b)), ...usable.filter((v) => !covers(v)).sort((a, b) => area(b) - area(a))];
}

const licenceRecord = (item: Item): Omit<Sidecar, "downloadedAt"> => ({ source: item.source, title: item.title, ...(item.author && { author: item.author }), license: item.license, ...(item.licenseUrl && { licenseUrl: item.licenseUrl }), creditRequired: item.creditRequired, ...(item.credit && { credit: item.credit }), pageUrl: item.pageUrl, ...(item.notes && { notes: item.notes }) });

/** Takes a ref from searchStock, or the result itself. Only the ref is trusted: address and licence come from what the source answered. */
export async function fetchStock(projectId: string, result: string | Pick<StockResult, "ref">, o: FetchStockOptions = {}): Promise<Fetched> {
  const item = await findItem(typeof result === "string" ? result : result.ref);
  if (item.source === "giphy" && process.env.CUTROOM_GIPHY_DOWNLOADS !== "1") {
    throw new Error("GIPHY's API rules do not allow keeping copies of its GIFs, so Cutroom only shows them. Choose another source, or, if you have GIPHY's permission, set CUTROOM_GIPHY_DOWNLOADS=1.");
  }
  const target = o.target ?? (shape(item.width, item.height) === "portrait" ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 });
  const heard = isSound(item.kind);
  return adopt(projectId, heard ? refOf(item) : `${refOf(item)} ${target.width}x${target.height}`, o.role ?? (item.kind === "music" ? "music" : item.kind === "sound" ? "sfx" : "broll"), async (dir) => {
    const file = join(dir, "file"), all = heard ? item.variants : chooseVariants(item.variants, target), queue = all.slice(0, 3);
    if (!queue.length) throw new Error(`Every version of "${item.title}" is larger than ${MAX_BYTES / 1e6} MB. Choose another result.`);
    let used: Variant | undefined, failure: unknown;
    for (let v; !used && (v = queue.shift());) {
      try {
        const got = await patient(v.url, file, o.signal);
        if (got.html !== undefined) throw new Error("The source gave a web page instead of the file.");
        await verifyMedia(file, o.signal);
        used = v;
      } catch (e) {
        failure ??= e;
        await rm(file, { force: true });
        if (o.signal?.aborted) break;
        // A host that wants fewer requests gets one more, and only for a size it keeps ready.
        if (e instanceof HttpError && e.status === 429) { const ready = readyMade(v) ? undefined : all.find(readyMade); queue.splice(0, queue.length, ...(ready ? [ready] : [])); }
      }
    }
    if (!used) throw new Error(`Could not download "${item.title}" from ${item.source}: ${failure instanceof Error ? failure.message : String(failure)} Choose another result, or try again later.`);
    const large = enlargement(used, target);
    return {
      file, warnings: !heard && large > 1.5 && item.kind !== "meme" && item.kind !== "gif" ? [`Only ${used.width}x${used.height}: it is enlarged ${large.toFixed(1)}x when it fills ${target.width}x${target.height}, and will look soft. Use it smaller, or choose another.`] : [],
      sidecar: licenceRecord(item),
    };
  });
}

/** Media a page declares about itself, best first. */
export function declaredMedia(html: string, base: string): { videos: string[]; images: string[]; title: string } {
  const found = new Map<string, string[]>();
  for (const [tag] of html.matchAll(/<meta\b[^>]{0,4000}>/gi)) {
    const attr = (name: string) => { const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag); return decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? ""); };
    const name = (attr("property") || attr("name")).toLowerCase(), content = attr("content").trim();
    if (name && content) found.set(name, [...(found.get(name) ?? []), content]);
  }
  const links = (...names: string[]) => [...new Set(names.flatMap((k) => found.get(k) ?? []).flatMap((u) => { try { return [parseUrl(u, base).href]; } catch { return []; } }))].slice(0, 3);
  return {
    videos: links("og:video:secure_url", "og:video:url", "og:video", "twitter:player:stream"), images: links("og:image:secure_url", "og:image:url", "og:image", "twitter:image"),
    title: clean(found.get("og:title")?.[0] ?? /<title[^>]*>([^<]{0,500})/i.exec(html)?.[1] ?? ""),
  };
}

const VIDEO_SITES = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|instagram\.com|x\.com|twitter\.com|twitch\.tv|reddit\.com|facebook\.com|dailymotion\.com|streamable\.com)$/;
class Unsupported extends Error {}
class NotInstalled extends Error {}
const SiteInfo = z.object({ title: z.string().nullish(), uploader: z.string().nullish(), license: z.string().nullish(), webpage_url: z.string().nullish(), extractor_key: z.string().nullish() });

/** Site support without the generic extractor, config, cookies or plugins, and with all traffic through the address-checking proxy. */
export const siteArgs = (url: string, dir: string, proxy: string, range?: { start: number; end?: number }) => [
  "--ignore-config", "--no-plugin-dirs", "--no-cookies", "--no-cookies-from-browser", "--no-exec", "--no-remote-components", "--use-extractors", "default,-generic", "--proxy", proxy,
  "--cache-dir", join(home(), "cache", "yt-dlp"), "--js-runtimes", `node:${process.execPath}`, ...(isAbsolute(FFMPEG) ? ["--ffmpeg-location", dirname(FFMPEG)] : []),
  "--no-playlist", "--playlist-items", "1", "--match-filters", "!is_live", "--max-filesize", String(MAX_SITE_BYTES), "--socket-timeout", "20", "--retries", "3",
  "-S", "res:1080,vcodec:h264,acodec:aac", "--merge-output-format", "mp4/mkv", "--no-mtime", "--no-progress", "--no-warnings",
  ...(range ? ["--download-sections", `*${range.start}-${range.end ?? "inf"}`, "--force-keyframes-at-cuts"] : []),
  "--no-simulate", "--print", "after_move:%(.{title,uploader,license,webpage_url,extractor_key})j", "-o", join(dir, "site.%(ext)s"), "--", url,
];
async function fromSite(url: string, dir: string, range: { start: number; end?: number } | undefined, signal?: AbortSignal) {
  const { hostname, port, protocol } = parseUrl(url);
  await publicAddress(hostname, Number(port) || (protocol === "https:" ? 443 : 80));
  const proxy = await guardedProxy(), stop = new AbortController(), timer = AbortSignal.timeout(MAX_SITE_MS);
  const all = AbortSignal.any([stop.signal, timer, ...(signal ? [signal] : [])]);
  const watch = setInterval(() => {
    void readdir(dir).then((names) => Promise.all(names.map((n) => stat(join(dir, n)).then((s) => s.size, () => 0)))).then((sizes) => { if (sizes.reduce((a, b) => a + b, 0) > MAX_SITE_BYTES) stop.abort(); }, () => {});
  }, 1000);
  try {
    const { PATH, HOME, TMPDIR } = process.env;
    const { stdout } = await run("yt-dlp", siteArgs(url, dir, proxy.url, range), { signal: all, cwd: dir, env: { PATH, HOME, TMPDIR, LANG: "en_US.UTF-8" } });
    const file = (await readdir(dir)).find((n) => /^site\.\w+$/.test(n));
    if (!file) throw new Error("The site gave no file. It may be live, or larger than the 2 GB limit; try a shorter range.");
    const line = stdout.toString().trim().split("\n").at(-1) ?? "";
    let info: z.infer<typeof SiteInfo> = {};
    try { info = SiteInfo.parse(JSON.parse(line)); } catch { /* the file matters more than its description */ }
    return { file: join(dir, file), info };
  } catch (e) {
    if (signal?.aborted) throw new Error("Cancelled.");
    if (timer.aborted) throw new Error("The download took longer than 15 minutes. Ask for a shorter range with start and end.");
    if (stop.signal.aborted) throw new Error("The video is larger than the 2 GB limit. Ask for a shorter range with start and end.");
    const text = String(e instanceof Error ? e.message : e);
    if (/is not installed/.test(text)) throw new NotInstalled("Links to video sites need yt-dlp. Install it with: brew install yt-dlp");
    if (proxy.refused.length && !/Unsupported URL/.test(text)) throw new Error(`Refused: the site led to "${clean(proxy.refused[0], 100)}", which cannot be reached as a public address.`);
    if (/Unsupported URL|No suitable extractor|no video|There is no media/i.test(text)) throw new Unsupported("No video on that page.");
    const why = clean(/ERROR:\s*(.+)/.exec(text)?.[1] ?? text.split("\n").at(-1), 240);
    throw new Error(`The site did not give the video: ${why} Try another link, update yt-dlp, or download it yourself and import the file.`);
  } finally { clearInterval(watch); proxy.close(); }
}

async function trim(file: string, dir: string, range: { start: number; end?: number }, signal?: AbortSignal): Promise<string> {
  const ext = await verifyMedia(file, signal);
  if (["jpg", "png", "webp", "bmp", "tiff", "avif", "heic"].includes(ext)) return file; // a still has no range
  const sound = ["mp3", "wav", "flac", "aac"].includes(ext), out = join(dir, sound ? "cut.wav" : "cut.mp4");
  await run(FFMPEG, ["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", "-ss", String(range.start), ...(range.end !== undefined ? ["-t", String(range.end - range.start)] : []), "-i", file,
    ...(sound ? [] : ["-map", "0:V:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]), out], signal ? { signal } : {});
  return out;
}

/** Fetches a link the user gave: a media file, a video site, or a page that declares its own video or picture. */
export async function fetchUrl(projectId: string, raw: string, o: FetchUrlOptions = {}): Promise<Fetched> {
  const url = parseUrl(raw.trim()), ranged = o.start !== undefined || o.end !== undefined;
  const range = ranged ? { start: o.start ?? 0, ...(o.end !== undefined && { end: o.end }) } : undefined;
  if (range && !(Number.isFinite(range.start) && range.start >= 0 && (range.end === undefined || (Number.isFinite(range.end) && range.end > range.start)))) throw new Error("start and end are seconds, and end must be after start.");
  // Someone who types the address of a known track gets its licence and credit like someone who searched for it.
  const track = await incompetechTrack(url, o.signal).catch(() => undefined);
  return adopt(projectId, track && !range ? refOf(track) : `${track ? `${refOf(track)} ` : ""}${url.href} ${range ? `${range.start}-${range.end ?? ""}` : ""}`, o.role ?? (track ? "music" : "broll"), async (dir) => {
    const unknown = (title: string, source = url.hostname) => ({ source, title: title || "Untitled", license: "unknown", creditRequired: true, pageUrl: url.href, notes: ["Nobody has confirmed that this may be reused. Check with the owner before publishing."] });
    const site = async () => {
      const { file, info } = await fromSite(url.href, dir, range, o.signal), stated = clean(info.license, 100);
      const base = unknown(clean(info.title), info.extractor_key ? clean(info.extractor_key, 40) : undefined);
      return { file, warnings: [], sidecar: { ...base, ...(info.uploader && { author: clean(info.uploader, 80) }), ...(stated && { license: stated, notes: ["Licence as stated by the uploader."] }), pageUrl: info.webpage_url && URL.canParse(info.webpage_url) ? info.webpage_url : url.href } };
    };
    const file = join(dir, "file"), cut = async () => (range ? trim(file, dir, range, o.signal) : file);
    const known = VIDEO_SITES.test(url.hostname);
    if (known) try { return await site(); } catch (e) { if (!(e instanceof Unsupported)) throw e; }
    let got: Awaited<ReturnType<typeof download>>;
    try { got = await download(url.href, file, { maxBytes: MAX_BYTES, signal: o.signal }); } catch (e) {
      // Some sites refuse plain clients but are supported by yt-dlp.
      if (known || !(e instanceof HttpError)) throw e;
      try { return await site(); } catch (s) { throw s instanceof Unsupported ? e : s; }
    }
    if (got.html === undefined) {
      if (track) return { file: await cut(), warnings: [], sidecar: licenceRecord(track) };
      let name = "";
      try { name = decodeURIComponent(new URL(got.url).pathname.split("/").at(-1) ?? "").replace(/\.\w{2,5}$/, "").replace(/[_-]+/g, " "); } catch { /* badly encoded name */ }
      return { file: await cut(), warnings: [], sidecar: unknown(clean(name)) };
    }
    if (!known) try { return await site(); } catch (e) { if (!(e instanceof Unsupported || e instanceof NotInstalled)) throw e; }
    const page = declaredMedia(got.html, got.url);
    for (const link of [...page.videos, ...(range ? [] : page.images)]) {
      await rm(file, { force: true });
      try {
        if ((await download(link, file, { maxBytes: MAX_BYTES, signal: o.signal })).html !== undefined) continue;
        await verifyMedia(file, o.signal);
      } catch (e) { if (o.signal?.aborted) throw e; continue; }
      return { file: await cut(), warnings: page.videos.includes(link) ? [] : ["The page has no video that can be fetched, so its main picture was saved."], sidecar: unknown(page.title) };
    }
    throw new Error("That page does not offer a video or picture that can be fetched. Give a direct link to the file, or download it yourself and import it.");
  });
}
