import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { home } from "../core/paths.ts";
import { HttpError, download } from "./net.ts";
import type { Item, StockResult } from "./types.ts";
import { verifyMedia } from "./verify.ts";

export const cacheDir = () => join(home(), "cache", "stock");
export const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const MAX_BYTES = 12e6;

/** Failures are remembered briefly, so making the sheet does not wait again for what the search just tried. */
const failed = new Map<string, number>();

/** A checked picture of the result, kept for a day like the answers; undefined when neither the preview nor the smallest source file can be loaded. */
export async function loadPreview(r: Pick<StockResult, "ref" | "previewUrl">, item: Item | undefined, signal?: AbortSignal): Promise<string | undefined> {
  const key = hash(`${r.ref}\n${r.previewUrl}`), file = join(cacheDir(), `preview-${key}`);
  if (existsSync(file)) return file;
  if (Date.now() - (failed.get(key) ?? 0) < 60_000) return undefined;
  const source = item?.kind === "video" ? undefined : item?.variants.filter((v) => (v.bytes ?? 0) <= MAX_BYTES).sort((a, b) => a.width * a.height - b.width * b.height)[0];
  await mkdir(cacheDir(), { recursive: true });
  for (const url of new Set([r.previewUrl, ...(source ? [source.url] : [])])) for (const last of [false, true]) {
    const part = `${file}.${randomUUID()}`;
    try {
      await download(url, part, { maxBytes: MAX_BYTES, timeoutMs: 15_000, signal });
      await verifyMedia(part, signal);
      await rename(part, file);
      return file;
    } catch (e) {
      await rm(part, { force: true });
      if (signal?.aborted) return undefined;
      if (last || !(e instanceof HttpError && e.status === 429 && (e.retryAfter ?? 5) <= 10)) break;
      await sleep((e.retryAfter ?? 5) * 1000, undefined, { signal }).catch(() => {});
    }
  }
  failed.set(key, Date.now());
  return undefined;
}
/** Runs two at a time: the most Wikimedia allows for media. */
export async function inPairs<T>(list: T[], work: (x: T, i: number) => Promise<void>): Promise<void> {
  const queue = list.map((x, i) => [x, i] as const);
  await Promise.all([1, 2].map(async () => { for (let next = queue.shift(); next; next = queue.shift()) await work(...next); }));
}
