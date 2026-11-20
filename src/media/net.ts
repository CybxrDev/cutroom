import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo, LookupFunction } from "node:net";
import { Transform } from "node:stream";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

/** Generic on purpose: never add anything that identifies the user or the project. */
export const USER_AGENT = "Cutroom/0.1 (local video editor)";

const blocked = new net.BlockList();
for (const [range, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) blocked.addSubnet(range, bits, "ipv4");
// Inside global unicast, but these tunnel to an embedded IPv4 address or are not routed.
for (const [range, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) blocked.addSubnet(range, bits, "ipv6");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

/** True only for addresses on the public internet. IPv6 outside 2000::/3 (loopback, local, IPv4-mapped, NAT64) is refused whole. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && !address.includes("%") && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

/** For tests only: not exported from the module index. */
export const hooks = {
  resolve: async (host: string): Promise<string[]> => (await dnsLookup(host, { all: true })).map((a) => a.address),
  /** Lets a test reach its own server at exactly one address and port. */
  allow: (_address: string, _port: number): boolean => false,
  /** Answers API requests from fixtures instead of the network. */
  json: undefined as undefined | ((url: URL, headers: Record<string, string>, form?: Record<string, string>) => unknown),
};

const refuse = (host: string) => new Error(`Refused to connect to "${host}": it is a private or local network address. Only public web addresses can be fetched.`);

/** Resolves once and checks every address. The socket then connects to that checked address, so a later DNS answer cannot change it. */
export async function publicAddress(host: string, port: number): Promise<{ address: string; family: 4 | 6 }> {
  const bare = host.replace(/^\[|\]$/g, "");
  let all: string[];
  try { all = net.isIP(bare) ? [bare] : await hooks.resolve(bare); } catch { throw new Error(`Cannot find "${host}". Check the address and the internet connection.`); }
  if (!all.length) throw new Error(`Cannot find "${host}". Check the address and the internet connection.`);
  if (!all.every((a) => isPublicAddress(a) || hooks.allow(a, port))) throw refuse(host);
  const address = all.find((a) => net.isIP(a) === 4) ?? all[0]!;
  return { address, family: net.isIP(address) as 4 | 6 };
}
const pinned = (a: { address: string; family: 4 | 6 }): LookupFunction => (_host, options, done) =>
  options.all ? done(null, [a]) : done(null, a.address, a.family);

export function parseUrl(raw: string, base?: string): URL {
  let url: URL;
  try { url = new URL(raw, base); } catch { throw new Error(`"${raw.slice(0, 200)}" is not a web address. Give a full http(s) link.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Only http and https links can be fetched, not "${url.protocol}".`);
  if (url.username || url.password) throw new Error("Links that contain a user name or password are refused. Remove that part.");
  return url;
}

export class HttpError extends Error {
  status: number;
  retryAfter: number | undefined;
  constructor(host: string, status: number, retryAfter: number | undefined) {
    super(`${host} answered ${status}${status === 429 ? " (too many requests)" : status === 404 ? " (not found)" : status === 401 || status === 403 ? " (not allowed)" : ""}.`);
    this.status = status; this.retryAfter = retryAfter;
  }
}
export type FetchOptions = {
  headers?: Record<string, string>;
  /** Sent as a POST. A redirect is then refused, so that what is in it stays with the site it is for. */
  form?: Record<string, string>;
  timeoutMs?: number; maxBytes?: number; signal?: AbortSignal };
type Response = { url: URL; type: string; headers: http.IncomingHttpHeaders; body: http.IncomingMessage };

const MAX_REDIRECTS = 6;
const tooBig = (max: number) => new Error(`The file is larger than the ${Math.round(max / 1e6)} MB limit. Choose a smaller version.`);

/** Error messages name only the host: query strings may hold API keys. */
async function open(raw: string, o: FetchOptions, signal: AbortSignal): Promise<Response> {
  const body = o.form && new URLSearchParams(o.form).toString();
  let url = parseUrl(raw), headers: Record<string, string> = { ...o.headers, ...(body !== undefined && { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) }) };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const address = await publicAddress(url.hostname, Number(url.port) || (url.protocol === "https:" ? 443 : 80));
    signal.throwIfAborted();
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = (url.protocol === "https:" ? https : http).request(url, {
        method: body === undefined ? "GET" : "POST", agent: false, signal, lookup: pinned(address), headers: { "user-agent": USER_AGENT, accept: "*/*", ...headers },
      }, resolve);
      req.on("error", reject);
      req.end(body);
    }).catch((e: Error) => { throw signal.aborted ? e : new Error(`Could not reach ${url.hostname}: ${(e as NodeJS.ErrnoException).code ?? e.message}.`); });
    res.on("error", () => {});
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.destroy();
      if (body !== undefined) throw new Error(`${url.hostname} sent the request on to another address, which is refused.`);
      const next = parseUrl(res.headers.location, url.href);
      if (next.origin !== url.origin) headers = {}; // credentials stay with the site they are for
      url = next;
      continue;
    }
    if (status !== 200) {
      res.destroy();
      const after = res.headers["retry-after"], secs = Number(after);
      throw new HttpError(url.hostname, status, after === undefined ? undefined : Number.isFinite(secs) ? secs : Math.max(0, (Date.parse(after) - Date.now()) / 1000) || undefined);
    }
    if (o.maxBytes && Number(res.headers["content-length"] ?? 0) > o.maxBytes) { res.destroy(); throw tooBig(o.maxBytes); }
    return { url, type: (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase(), headers: res.headers, body: res };
  }
  throw new Error(`${url.hostname} redirects too many times.`);
}
async function timed<T>(o: FetchOptions, fallbackMs: number, host: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ms = o.timeoutMs ?? fallbackMs, timer = AbortSignal.timeout(ms);
  try { return await work(o.signal ? AbortSignal.any([o.signal, timer]) : timer); } catch (e) {
    if (o.signal?.aborted) throw new Error("Cancelled.");
    if (timer.aborted) throw new Error(`${host} took longer than ${Math.round(ms / 1000)}s.`);
    throw e;
  }
}
async function readText(res: Response, max: number, truncate = false): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const b of res.body as AsyncIterable<Buffer>) {
    chunks.push(b); size += b.length;
    if (size > max) { if (truncate) break; throw tooBig(max); }
  }
  const raw = Buffer.concat(chunks), coding = res.headers["content-encoding"];
  const limit = { maxOutputLength: max * 4 };
  return (coding === "gzip" ? gunzipSync(raw, limit) : coding === "br" ? brotliDecompressSync(raw, limit) : coding === "deflate" ? inflateSync(raw, limit) : raw).toString("utf8");
}

export const getJson = async (url: string, o: FetchOptions = {}): Promise<{ data: unknown; headers: http.IncomingHttpHeaders }> =>
  timed(o, 12_000, parseUrl(url).hostname, async (signal) => {
    if (hooks.json) return { data: await hooks.json(new URL(url), o.headers ?? {}, o.form), headers: {} };
    const res = await open(url, o, signal), text = await readText(res, o.maxBytes ?? 8e6);
    try { return { data: JSON.parse(text) as unknown, headers: res.headers }; } catch { throw new Error(`${res.url.hostname} sent an answer that is not JSON.`); }
  });

/** Saves a link to file, or returns the text when it turns out to be a web page. */
export const download = async (url: string, file: string, o: FetchOptions = {}): Promise<{ url: string; bytes: number; html?: string }> =>
  timed(o, 300_000, parseUrl(url).hostname, async (signal) => {
    const max = o.maxBytes ?? 500e6, res = await open(url, o, signal);
    if (res.type === "text/html" || res.type === "application/xhtml+xml") return { url: res.url.href, bytes: 0, html: await readText(res, 3e6, true) };
    if (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") { res.body.destroy(); throw new Error(`${res.url.hostname} sent the file compressed in a way that was not asked for.`); }
    let bytes = 0;
    // Wikimedia's robot policy: at most 25 Mbit/s (and two connections, see previewSheet).
    const rate = /(^|\.)wikimedia\.org$/.test(res.url.hostname) ? 3e6 : Infinity, began = Date.now();
    const count = new Transform({ transform(b: Buffer, _e, done) {
      bytes += b.length;
      if (bytes > max) return done(tooBig(max));
      const early = (bytes / rate) * 1000 - (Date.now() - began);
      if (early > 20) setTimeout(done, early, null, b); else done(null, b);
    } });
    try { await pipeline(res.body as Readable, count, createWriteStream(file, { flags: "wx" }), { signal }); } catch (e) { await rm(file, { force: true }); throw e; }
    if (!bytes) { await rm(file, { force: true }); throw new Error(`${res.url.hostname} sent an empty file.`); }
    return { url: res.url.href, bytes };
  });

/**
 * A forward proxy on loopback that applies the same address checks, for programs that open their own connections (yt-dlp and the ffmpeg it starts).
 * It only reaches public addresses, so it grants other local programs nothing new.
 */
export async function guardedProxy(): Promise<{ url: string; refused: string[]; close: () => void }> {
  const refused: string[] = [], sockets = new Set<net.Socket>();
  const track = (s: net.Socket) => { sockets.add(s); s.on("close", () => sockets.delete(s)); s.on("error", () => s.destroy()); };
  const check = async (host: string, port: number) => {
    try { return await publicAddress(host, port); } catch (e) { refused.push(host); throw e; }
  };
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = parseUrl(req.url ?? "");
      if (url.protocol !== "http:") throw new Error("Use CONNECT for https.");
      const address = await check(url.hostname, Number(url.port) || 80);
      const { "proxy-connection": _p, "proxy-authorization": _a, ...headers } = req.headers;
      const up = http.request(url, { method: req.method, agent: false, lookup: pinned(address), headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); r.on("error", () => res.destroy()); });
      up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on("close", () => up.destroy());
      req.pipe(up);
    })().catch(() => { if (!res.headersSent) res.writeHead(403); res.end(); });
  });
  server.on("connection", track);
  server.on("connect", (req, client, head) => {
    void (async () => {
      const target = new URL(`http://${req.url ?? ""}`), port = Number(target.port) || 80;
      const { address } = await check(target.hostname, port);
      const up = net.connect(port, address, () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(client); client.pipe(up); });
      track(up);
      up.on("close", () => client.destroy());
      client.on("close", () => up.destroy());
    })().catch(() => client.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, refused, close: () => { server.close(); sockets.forEach((s) => s.destroy()); } };
}
