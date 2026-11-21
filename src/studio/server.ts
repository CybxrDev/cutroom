/** Local review server: JSON API, live updates, rendered video, and the built browser app. */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { z } from "zod";
import type { Job } from "../core/jobs.ts";
import { changeFolder, checkFolder, folderState, keepOldFolder, removeOldFolder, short } from "../core/folder.ts";
import { home, REPO } from "../core/paths.ts";
import { Note, Rect } from "../core/schema.ts";
import { getTimeline, updateNotes } from "../core/store.ts";
import { outputDuration } from "../core/time.ts";
import { pausePreviews, preview } from "./previews.ts";
import { hitMarks } from "../repair/hits.ts";
import { allRenders, sharedRender, shareRender, shown } from "./renders.ts";
import { shelf, styleFont } from "./shelf.ts";
import { poster, strip, wave } from "./thumbs.ts";
import type { ChangeEvent, FolderInfo, FolderWork, HitAnswer, Library, Quality } from "./types.ts";
import { agentPrompt, findVersion, HttpError, message, outputNotes, projectSummaries, renderFile, versionView, VIDEO_TYPES } from "./view.ts";
import { watchProjects } from "./watch.ts";

export const DEFAULT_PORT = 4747;
export const APP = "cutroom-studio";
const UI = join(REPO, "studio-ui"), DIST = join(UI, "dist");

export type RenderRequest = { projectId: string; outputId: string; version: number; quality: Quality };
export type StudioOptions = {
  /** Preferred port. If another program holds it, the next free one is used. 0 picks any. */
  port?: number;
  /** Starts a render and returns its core job, so Studio can show progress. Without it the app hides the action. */
  onRender?: (request: RenderRequest) => Job | Promise<Job>;
  /** Folder with the built app. The default is built on first use. */
  appDir?: string;
  /** Set when Studio runs as its own process: how others recognise it, and may ask it to stop. Without it, it cannot be stopped from outside. */
  control?: { code: string; token: string; /** finish: let a render that is running end first. */ stop: (finish: boolean) => void; /** The Cutroom folder is another one now. */ moved?: (from: string) => void };
};
export type Studio = {
  url: string; port: number;
  /** Link to one version, optionally at a time in seconds. */
  link: (target: { projectId: string; outputId?: string; version?: number; t?: number }) => string;
  /** Pages open now, and when the last request came. */
  viewers: () => number; lastRequest: () => number;
  close: () => Promise<void>;
};

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json" };
const SECURITY = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
};

const time = z.number().nonnegative();
const text = z.string().trim().min(1).max(4000);
const NewNote = z.strictObject({ start: time, end: time.nullish(), rect: Rect.nullish(), text });
const PatchNote = z.strictObject({ start: time, end: time.nullable(), rect: Rect.nullable(), text, status: z.enum(["open", "addressed", "dismissed"]) }).partial();
const RestoreNote = z.strictObject({ restore: Note });
const StopBody = z.strictObject({ token: z.string(), finish: z.boolean() });
const digest = (s: string) => createHash("sha256").update(s).digest();
const FolderBody = z.strictObject({ path: z.string().max(2000), mode: z.enum(["move", "switch"]), agreed: z.boolean() }), PathBody = z.strictObject({ path: z.string().max(2000) }), Empty = z.strictObject({});
const PreviewQuery = z.object({ style: z.string().max(64), shape: z.enum(["wide", "tall"]) });
const HitBody = z.strictObject({ t: time, strong: z.boolean().optional() });
const RenderBody = z.strictObject({ quality: z.enum(["draft", "final"]) });

/** Refuses requests that a website in the user's browser could cause: DNS rebinding, cross-site fetches and embeds. */
function guard(req: IncomingMessage, port: number) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host?.toLowerCase() ?? "")) throw new HttpError(403, "Studio only answers on 127.0.0.1.");
  const { origin } = req.headers;
  if (origin !== undefined && !hosts.some((h) => origin === `http://${h}`)) throw new HttpError(403, "Requests from other sites are not allowed.");
  const site = req.headers["sec-fetch-site"];
  const opensPage = req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
  if (site !== undefined && site !== "same-origin" && site !== "none" && !opensPage) throw new HttpError(403, "Requests from other sites are not allowed.");
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { ...SECURITY, "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
async function body<S extends z.ZodType>(req: IncomingMessage, schema: S): Promise<z.infer<S>> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Send JSON.");
  const parts: Buffer[] = [];
  let size = 0;
  // Keep the socket alive on refusal so the client receives the reason.
  for await (const b of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    if ((size += b.length) > 100_000) throw new HttpError(413, "That request is too large.");
    parts.push(b);
  }
  let raw: unknown;
  try { raw = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { throw new HttpError(400, "The request was not valid JSON."); }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
  return r.data;
}

/** Parses a single byte range. Undefined means send everything; null means unsatisfiable. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!m || (!m[1] && !m[2])) return undefined;
  if (!m[1]) { const n = Math.min(size, Number(m[2])); return n > 0 ? { start: size - n, end: size - 1 } : null; }
  const start = Number(m[1]), end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[2] && Number(m[2]) < start) return undefined;
  return start < size ? { start, end } : null;
}
function sendVideo(req: IncomingMessage, res: ServerResponse, file: { path: string; size: number; mtimeMs: number }, download?: string) {
  const etag = `"${file.size.toString(36)}-${Math.round(file.mtimeMs).toString(36)}"`;
  const fresh = req.headers["if-range"] === undefined || req.headers["if-range"] === etag;
  const range = fresh ? parseRange(req.headers.range, file.size) : undefined;
  const headers: Record<string, string | number> = { ...SECURITY, "Content-Type": VIDEO_TYPES[extname(file.path).toLowerCase()]!, "Accept-Ranges": "bytes", ETag: etag, "Cache-Control": "private, no-cache" };
  if (download) headers["Content-Disposition"] = `attachment; filename="${download}"`;
  if (range === null) { res.writeHead(416, { ...headers, "Content-Range": `bytes */${file.size}` }); return void res.end(); }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;
  res.writeHead(range ? 206 : 200, { ...headers, "Content-Length": end - start + 1 });
  if (req.method === "HEAD") return void res.end();
  const stream = createReadStream(file.path, { start, end });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

async function newest(dir: string): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true });
  return Math.max(0, ...await Promise.all(entries.filter((e) => e.name !== "dist").map((e) => e.isDirectory() ? newest(join(dir, e.name)) : stat(join(dir, e.name)).then((s) => s.mtimeMs))));
}
/** Builds the browser app when it is missing or older than its source. Returns what went wrong, if anything. */
async function ensureBuilt(): Promise<string | undefined> {
  const built = await stat(join(DIST, "index.html")).then((s) => s.mtimeMs, () => 0);
  if (built && built >= await newest(UI).catch(() => 0)) return undefined;
  try {
    const { build } = await import("vite");
    await build({ root: UI, configFile: join(UI, "vite.config.ts"), logLevel: "silent" });
    return undefined;
  } catch (e) { return built ? undefined : message(e); }
}

async function sendApp(res: ServerResponse, dir: string, path: string, problem?: string) {
  const file = resolve(dir, `.${path === "/" ? "/index.html" : path}`);
  if (!file.startsWith(resolve(dir) + sep)) throw new HttpError(404, "Not found.");
  const data = await readFile(file).catch(() => undefined);
  if (!data) {
    if (path !== "/") throw new HttpError(404, "Not found.");
    res.writeHead(503, { ...SECURITY, "Content-Type": "text/plain; charset=utf-8" });
    return void res.end(`The Studio app is not built yet. In the Cutroom folder run:\n\n  npm install\n  npm run studio:build\n\nthen reload this page.${problem ? `\n\n${problem}` : ""}`);
  }
  res.writeHead(200, { ...SECURITY, "Content-Type": MIME[extname(file)] ?? "application/octet-stream", "Cache-Control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache" });
  res.end(data);
}

const listen = (server: Server, port: number) => new Promise<boolean>((ok, fail) => {
  const onError = (e: NodeJS.ErrnoException) => { server.off("listening", onListening); if (e.code === "EADDRINUSE") ok(false); else fail(e); };
  const onListening = () => { server.off("error", onError); ok(true); };
  server.once("error", onError).once("listening", onListening).listen(port, "127.0.0.1");
});
export const linkFrom = (url: string): Studio["link"] => ({ projectId, outputId, version, t }) =>
  `${url}/#/${[projectId, outputId, outputId && version].filter((x) => x !== undefined && x !== "").join("/")}${t === undefined ? "" : `?t=${t}`}`;

export async function startStudio(options: StudioOptions = {}): Promise<Studio> {
  const wanted = options.port ?? DEFAULT_PORT;
  const streams = new Set<ServerResponse>();
  let problem: string | undefined, lastRequest = Date.now();

  const send = (event: string, data: unknown) => { for (const s of streams) s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const changed = (projects: string[]) => send("change", { projects } satisfies ChangeEvent);
  /** Only a render's state moved, so the app need not load the version again. */
  const progressed = (projects: string[]) => send("progress", { projects } satisfies ChangeEvent);
  const rendering = async (p: string, o: string, n: number) => shown(await sharedRender({ projectId: p, outputId: o, version: n }));
  // Renders may run in any process, so their files are looked at while somebody is watching.
  let was = new Map<string, string>(), looking = false;
  const look = async () => {
    const now = new Map([...(await allRenders()).states].map(([k, r]) => [k, JSON.stringify([r.status, Math.round(r.progress * 100), r.stage])]));
    const moved = [...new Set([...was.keys(), ...now.keys()])].filter((k) => was.get(k) !== now.get(k));
    was = now;
    if (moved.length) progressed([...new Set(moved.map((k) => k.split(".")[0]!))]);
  };
  const watcher = setInterval(() => { if (!streams.size || looking) return; looking = true; void look().catch(() => {}).finally(() => { looking = false; }); }, 400);

  // The folder may be moved here or by another process, such as setup in a terminal. Projects are then watched in the new one.
  let place = resolve(home()), unwatch = watchProjects(changed);
  const follow = () => {
    let next: string; try { next = resolve(home()); } catch { return; }
    if (next === place) return;
    const from = place; place = next;
    unwatch(); unwatch = watchProjects(changed);
    options.control?.moved?.(from);
    changed(["*"]);
  };
  const follower = setInterval(follow, 500);
  let folderWork: FolderWork | undefined, folderStop = new AbortController();
  const folderInfo = async (): Promise<FolderInfo> => { const s = await folderState(); return { ...s, shown: short(s.path), ...(folderWork && { work: folderWork }) }; };
  /** Runs on when the page is closed. One at a time. */
  const startFolderWork = (what: FolderWork["what"], to: string, run: (o: { signal: AbortSignal; report: (f: number, stage: string) => void }) => Promise<unknown>) => {
    if (folderWork?.status === "running") throw new HttpError(409, "The folder is already being changed.");
    const mine: FolderWork = folderWork = { what, to, status: "running", progress: 0, stage: "" };
    folderStop = new AbortController();
    void (async () => {
      await pausePreviews(true);
      try { await run({ signal: folderStop.signal, report: (f, stage) => { mine.progress = f; mine.stage = stage; } }); mine.status = "done"; mine.progress = 1; }
      catch (e) { mine.status = "failed"; mine.error = message(e); }
      finally { await pausePreviews(false); follow(); }
    })();
  };
  async function folderApi(req: IncomingMessage, res: ServerResponse, action?: string) {
    if (!action && req.method === "GET") return json(res, 200, await folderInfo());
    if (req.method !== "POST") throw new HttpError(405, "That action is not supported.");
    const refused = (e: unknown): never => { throw e instanceof HttpError ? e : new HttpError(400, message(e)); };
    if (action === "check") return json(res, 200, await checkFolder((await body(req, PathBody)).path).catch(refused));
    if (action === "move") {
      const { path, mode, agreed } = await body(req, FolderBody), check = await checkFolder(path).catch(refused);
      if (check.problem || check.warnings.length && !agreed) throw new HttpError(400, check.problem ?? check.warnings.join(" "));
      startFolderWork(mode, check.path, (o) => changeFolder(path, mode, { ...o, agreed }));
    } else {
      await body(req, Empty);
      if (action === "stop") folderStop.abort();
      else if (action === "remove") { const { old } = await folderState(); if (!old) throw new HttpError(409, "There is no old folder to remove."); startFolderWork("remove", old.path, (o) => removeOldFolder(o)); }
      else if (action === "keep") { await keepOldFolder(); folderWork = undefined; }
      else throw new HttpError(404, "Not found.");
    }
    return json(res, 202, await folderInfo());
  }

  async function api(req: IncomingMessage, res: ServerResponse, parts: string[]) {
    const { method } = req;
    if (parts[0] === "ping") return json(res, 200, { app: APP, home: resolve(home()), ...(options.control && { pid: process.pid, code: options.control.code }) });
    if (parts[0] === "stop" && method === "POST" && options.control) {
      const { token, finish } = await body(req, StopBody), { control } = options;
      if (!timingSafeEqual(digest(token), digest(control.token))) throw new HttpError(403, "That is not this Studio's token.");
      res.on("finish", () => setImmediate(() => control.stop(finish)));
      return json(res, 202, {});
    }
    if (parts[0] === "events" && method === "GET") {
      res.writeHead(200, { ...SECURITY, "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write("retry: 1000\nevent: hello\ndata: {}\n\n");
      streams.add(res);
      return void res.on("close", () => streams.delete(res));
    }
    if (parts[0] === "library" && method === "GET") {
      return json(res, 200, { home: home(), canRender: !!options.onRender, projects: await projectSummaries((await allRenders()).lookup) } satisfies Library);
    }
    if (parts[0] === "shelf" && parts.length === 1 && method === "GET") return json(res, 200, await shelf());
    if (parts[0] === "folder" && parts.length <= 2) return await folderApi(req, res, parts[1]);
    // projects/:p/outputs/:o/(notes|prompt|versions/:n[/(notes[/:id]|render)])
    const [a, p = "", b, o = "", c, nText = "", d, noteId] = parts;
    if (a !== "projects" || b !== "outputs") throw new HttpError(404, "Not found.");
    if (c === "notes" && method === "GET") return json(res, 200, await outputNotes(p, o));
    if (c === "prompt" && method === "GET") return json(res, 200, await agentPrompt(p, o));
    if (c !== "versions" || !/^\d{1,6}$/.test(nText)) throw new HttpError(404, "Not found.");
    const n = Number(nText);
    if (!d && method === "GET") return json(res, 200, await versionView(p, o, n));
    await findVersion(p, o, n);
    if (d === "render" && method === "POST") {
      if (!options.onRender) throw new HttpError(501, "Rendering is not available from this Studio. Ask your agent to render this version.");
      const { quality } = await body(req, RenderBody);
      const state = await rendering(p, o, n);
      if (state && state.status !== "failed") throw new HttpError(409, "This version is already being rendered.");
      shareRender({ projectId: p, outputId: o, version: n }, quality, await options.onRender({ projectId: p, outputId: o, version: n, quality }));
      return json(res, 202, await rendering(p, o, n) ?? {});
    }
    if (d === "hits") {
      const at = async (t: number, strong?: boolean): Promise<HitAnswer> => {
        const hits = await hitMarks(p, o, n, { add: t, ...(strong !== undefined && { strong }) }).catch((e) => { throw new HttpError(400, message(e)); });
        return { hits, id: hits.toSorted((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0]?.id };
      };
      if (!noteId && method === "GET") return json(res, 200, { hits: await hitMarks(p, o, n) } satisfies HitAnswer);
      if (!noteId && method === "POST") { const { t, strong } = await body(req, HitBody); return json(res, 201, await at(t, strong)); }
      if (noteId && method === "DELETE") return json(res, 200, { hits: await hitMarks(p, o, n, { remove: noteId }) } satisfies HitAnswer);
      if (noteId && method === "PATCH") {
        const { t, strong } = await body(req, HitBody), old = (await hitMarks(p, o, n)).find((h) => h.id === noteId);
        if (!old) throw new HttpError(404, "That mark no longer exists.");
        // The new one first: when it is refused, the old one is still there. A mark this close by usually has just taken its place.
        const made = await at(t, strong ?? old.strong ?? false);
        return json(res, 200, made.id === noteId ? made : { ...made, hits: await hitMarks(p, o, n, { remove: noteId }) });
      }
      throw new HttpError(405, "That action is not supported.");
    }
    if (d !== "notes") throw new HttpError(404, "Not found.");
    const duration = outputDuration(await getTimeline(p, o, n));
    /** Whole milliseconds inside the video, with a range only when it has length. */
    const span = (start: number, end?: number | null) => {
      const ms = (x: number) => Math.round(Math.min(duration, x) * 1000) / 1000;
      const [s, e] = end == null ? [ms(start), undefined] : [ms(Math.min(start, end)), ms(Math.max(start, end))];
      return e !== undefined && e > s ? { start: s, end: e } : { start: s };
    };
    if (!noteId && method === "POST") {
      const input = await body(req, z.union([NewNote, RestoreNote]));
      const note: Note = "restore" in input ? input.restore : { id: `n${randomUUID().slice(0, 8)}`, ...span(input.start, input.end), ...(input.rect && { rect: input.rect }), text: input.text, status: "open", createdAt: new Date().toISOString() };
      await updateNotes(p, o, n, (all) => [...all.filter((x) => x.id !== note.id), note].sort((x, y) => x.createdAt.localeCompare(y.createdAt)));
      return json(res, 201, { ...note, version: n });
    }
    if (noteId && (method === "PATCH" || method === "DELETE")) {
      const patch = method === "PATCH" ? await body(req, PatchNote) : undefined;
      let result: Note | undefined;
      await updateNotes(p, o, n, (all) => {
        const old = all.find((x) => x.id === noteId);
        if (!old) throw new HttpError(404, "That note no longer exists.");
        if (!patch) { result = old; return all.filter((x) => x !== old); }
        const { start, end, ...rest } = old;
        const next: Note = { ...rest, ...span(patch.start ?? start, patch.end === undefined ? end : patch.end) };
        if (patch.text) next.text = patch.text;
        if (patch.rect === null) delete next.rect; else if (patch.rect) next.rect = patch.rect;
        if (["text", "start", "end", "rect"].some((k) => JSON.stringify(next[k as keyof Note]) !== JSON.stringify(old[k as keyof Note]))) next.editedAt = new Date().toISOString();
        if (patch.status) { next.status = patch.status; if (patch.status === "open") delete next.addressedIn; }
        result = next;
        return all.map((x) => x === old ? next : x);
      });
      return json(res, 200, { ...result!, version: n });
    }
    throw new HttpError(405, "That action is not supported.");
  }

  /** Finished pictures and fonts only. Nothing here sends a page, script or drawing from a library item. */
  async function libraryMedia(res: ServerResponse, [kind, id = "", role = ""]: string[], query: URLSearchParams) {
    if (kind === "font") {
      const font = await styleFont(id, role);
      if (!font) throw new HttpError(404, "Not found.");
      res.writeHead(200, { ...SECURITY, "Content-Type": font.type, "Cache-Control": "private, max-age=86400" });
      return void res.end(font.body);
    }
    const q = PreviewQuery.safeParse(Object.fromEntries(query));
    if (kind !== "still" && kind !== "clip" || !q.success) throw new HttpError(404, "Not found.");
    const r = await preview({ scene: id, style: q.data.style, shape: q.data.shape, kind });
    if (!("file" in r)) return json(res, r.state === "failed" ? 422 : 202, r);
    const picture = await readFile(r.file);
    res.writeHead(200, { ...SECURITY, "Content-Type": kind === "clip" ? "video/mp4" : "image/jpeg", "Cache-Control": "no-store" });
    res.end(picture);
  }

  async function media(req: IncomingMessage, res: ServerResponse, parts: string[], query: URLSearchParams) {
    if (parts[0] === "~library") return await libraryMedia(res, parts.slice(1), query);
    const [p = "", o = "", nText = "", kind] = parts;
    if (parts.length !== 4 || !/^\d{1,6}$/.test(nText)) throw new HttpError(404, "Not found.");
    const n = Number(nText), { version } = await findVersion(p, o, n);
    const file = await renderFile(p, o, version);
    if (!file) throw new HttpError(404, "This version has not been rendered.");
    if (kind === "video") return sendVideo(req, res, file, query.has("download") ? `${o}-v${n}${extname(file.path)}` : undefined);
    if (kind !== "poster.jpg" && kind !== "strip.jpg" && kind !== "wave.png") throw new HttpError(404, "Not found.");
    const view = await versionView(p, o, n);
    const picture = kind === "poster.jpg" ? await poster(file, view.duration) : kind === "wave.png" ? await wave(file, view.duration) : await strip(file, view.duration, view.strip!);
    res.writeHead(200, { ...SECURITY, "Content-Type": kind === "wave.png" ? "image/png" : "image/jpeg", "Cache-Control": "private, max-age=86400" });
    res.end(picture);
  }

  const server = createServer((req, res) => void (async () => {
    guard(req, (server.address() as { port: number }).port);
    lastRequest = Date.now();
    const url = new URL(req.url ?? "/", "http://studio");
    let parts: string[];
    try { parts = url.pathname.split("/").slice(1).map(decodeURIComponent); } catch { throw new HttpError(400, "Bad address."); }
    if (parts[0] === "api") return await api(req, res, parts.slice(1));
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "That action is not supported.");
    if (parts[0] === "media") return await media(req, res, parts.slice(1), url.searchParams);
    await sendApp(res, options.appDir ?? DIST, `/${parts.join("/")}`, problem);
  })().catch((e: unknown) => {
    if (res.headersSent) return void res.destroy();
    if (!req.complete) { res.setHeader("Connection", "close"); req.resume(); }
    json(res, e instanceof HttpError ? e.status : 500, { error: message(e) });
  }));

  for (let i = 0; ; i++) {
    const candidate = wanted === 0 ? 0 : wanted + i;
    if (await listen(server, candidate)) break;
    if (i === 19) throw new Error(`Ports ${wanted} to ${candidate} are all in use. Close another program or choose a different port.`);
  }
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  const beat = setInterval(() => { for (const s of streams) s.write(": keep-alive\n\n"); }, 20_000);
  if (!options.appDir) problem = await ensureBuilt();

  return {
    url, port, link: linkFrom(url), viewers: () => streams.size, lastRequest: () => lastRequest,
    close: () => new Promise((done) => {
      folderStop.abort(); unwatch(); clearInterval(beat); clearInterval(watcher); clearInterval(follower);
      for (const s of streams) s.end();
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
