/** Studio as its own process: links outlive the session, and nothing else is ever stopped by it. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const dir = await realpath(await mkdtemp(join(tmpdir(), "cutroom-service-"))), HOME = process.env.CUTROOM_HOME = join(dir, "home");
const { ensureStudio, serveStudio, stopStudio } = await import("./service.ts"), { startStudio } = await import("./server.ts"), { shareRender, sharedRender } = await import("./renders.ts");
const { makeFixture } = await import("./fixture.ts"), store = await import("../core/store.ts"), { enqueue } = await import("../core/jobs.ts"), { REPO } = await import("../core/paths.ts"), { startRender } = await import("../mcp/studio.ts");
const stateFile = join(HOME, ".locks", "studio.json"), state = async () => JSON.parse(await readFile(stateFile, "utf8")) as { pid: number; port: number; token: string; code: string };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (what: string, f: () => unknown, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await f()) return; assert.fail(`${what} did not happen`); };
const status = (port: number, path: string, method = "GET", headers: Record<string, string> = {}, body?: string) => new Promise<number>((ok, bad) => { request({ host: "127.0.0.1", port, path, method, headers }, (r) => { r.resume(); ok(r.statusCode!); }).on("error", bad).end(body); });
const ask = (method: string, body: unknown) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
let fx: Awaited<ReturnType<typeof makeFixture>>;
before(async () => { fx = await makeFixture(); });
after(async () => { await stopStudio(); await rm(dir, { recursive: true, force: true }); });

test("a link keeps working, notes and renders included, after the MCP server that gave it is gone", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(REPO, "src/cli.ts"), "mcp"], env: { ...process.env as Record<string, string>, CUTROOM_HOME: HOME }, stderr: "ignore" }), client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  const server = transport.pid!, { projectId, outputId } = fx.short;
  const said = await client.callTool({ name: "open_studio", arguments: { project: projectId, output: outputId } }) as { content: { text: string }[] }, link = /http:\/\/127\.0\.0\.1:(\d+)\/#\S+/.exec(said.content[0]!.text)!, port = Number(link[1]);
  const { pid } = await state();
  assert.notEqual(pid, server); assert.equal((await stat(stateFile)).mode & 0o077, 0, "only the user can read the token");
  await client.close(); await until("the MCP server's end", () => !alive(server));
  await sleep(300);
  assert.match(await (await fetch(link[0])).text(), /<div id="root"|<title>/);
  const api = `http://127.0.0.1:${port}/api/projects/${projectId}/outputs`;
  assert.equal((await fetch(`${api}/${outputId}/versions/2/notes`, ask("POST", { start: 1, text: "Still here" }))).status, 201);
  assert.ok((await store.getNotes(projectId, outputId, 2)).some((n) => n.text === "Still here"));
  assert.equal((await fetch(`${api}/square-teaser/versions/1/render`, ask("POST", { quality: "draft" }))).status, 202);
  // The same render asked for by an agent in another process waits for this one instead of doing it twice.
  await until("the shared state", async () => (await sharedRender({ projectId, outputId: "square-teaser", version: 1 }))?.pid === pid);
  const job = await startRender({ projectId, outputId: "square-teaser", version: 1, quality: "draft" });
  assert.notEqual(job.stage, "Waiting for heavy work in another Cutroom process");
  await until("the render", () => job.status !== "queued" && job.status !== "running", 90_000);
  assert.equal(job.status, "done", job.error); assert.match(JSON.stringify(job.result), /Rendered square-teaser v1 \(draft\)/);
  assert.equal((await store.getProject(projectId)).outputs.find((o) => o.id === "square-teaser")!.versions[0]!.render!.quality, "draft");
  // Found again, not started again.
  const again = await ensureStudio(); assert.deepEqual([again.port, again.started, (await state()).pid], [port, false, pid]);
});
test("the detached Studio keeps every refusal, and stops only for its own token", async () => {
  const { port } = await ensureStudio(), { pid, token } = await state(), Host = `127.0.0.1:${port}`, type = { "Content-Type": "application/json" }, stop = (t: string) => JSON.stringify({ token: t, finish: false });
  assert.equal(await status(port, "/api/library", "GET", { Host: "evil.example" }), 403);
  assert.equal(await status(port, "/api/library", "GET", { Host, Origin: "https://evil.example" }), 403);
  assert.equal(await status(port, "/api/stop", "POST", { Host, Origin: "https://evil.example", ...type }, stop(token)), 403);
  assert.equal(await status(port, "/api/stop", "POST", { Host, ...type }, stop("0".repeat(64))), 403);
  assert.equal(await status(port, "/api/stop", "GET", { Host }), 404);
  assert.equal(await status(port, "/..%2f.locks/studio.json", "GET", { Host }), 404);
  assert.doesNotMatch(await (await fetch(`http://${Host}/api/ping`)).text(), new RegExp(token));
  assert.ok(alive(pid));
});
test("a render in another process shows its progress in Studio, and vanishes when that process dies", async () => {
  const { port } = await ensureStudio(), { projectId, outputId } = fx.wide, target = { projectId, outputId, version: 1 };
  const seen = async () => ((await (await fetch(`http://127.0.0.1:${port}/api/library`)).json()) as { projects: { id: string; outputs: { versions: { rendering?: unknown }[] }[] }[] }).projects.find((p) => p.id === projectId)!.outputs[0]!.versions[0]!.rendering;
  let done = () => {};
  shareRender(target, "final", enqueue("render", "test", ({ report }) => { report(0.4, "Encoding"); return new Promise<void>((r) => { done = r; }); }));
  await until("the progress", async () => JSON.stringify(await seen()) === '{"status":"running","progress":0.4,"stage":"Encoding"}');
  done(); await until("the end", async () => await seen() === undefined);
  await writeFile(join(HOME, "cache", "renders", `${projectId}.${outputId}.1.json`), JSON.stringify({ job: "x", pid: 1, quality: "draft", status: "running", progress: 0.5, stage: "", at: Date.now() - 20_000 }));
  assert.equal(await seen(), undefined);
});
test("another Cutroom folder gets its own Studio, and --stop ends only the one of its folder", async () => {
  const first = await ensureStudio(), one = await state();
  process.env.CUTROOM_HOME = join(dir, "other");
  try {
    const second = await ensureStudio();
    assert.ok(second.started && second.port !== first.port);
    const { pid } = JSON.parse(await readFile(join(dir, "other", ".locks", "studio.json"), "utf8")) as { pid: number };
    assert.equal(await stopStudio(), true); await until("its end", () => !alive(pid)); assert.equal(await stopStudio(), false);
  } finally { process.env.CUTROOM_HOME = HOME; }
  assert.ok(alive(one.pid));
  assert.equal(await stopStudio(), true); await until("its end", () => !alive(one.pid)); assert.ok(!existsSync(stateFile));
});
test("a Studio from older code is asked to finish, and its port goes to the new one", async () => {
  let asked: boolean | undefined;
  const token = "t".repeat(64), old = await startStudio({ port: 0, control: { code: "older", token, stop: (finish) => { asked = finish; void old.close(); } } });
  await writeFile(stateFile, JSON.stringify({ pid: process.pid, port: old.port, token, code: "older" }));
  const now = await ensureStudio();
  assert.deepEqual([asked, now.started, now.port], [true, true, old.port]); assert.notEqual((await state()).pid, process.pid);
  await stopStudio();
});
test("a leftover file that now points at other programs does them no harm", async () => {
  const bystander = spawn("sleep", ["60"]), got: string[] = [], stranger = createServer((q, s) => { got.push(`${q.method} ${q.url}`); s.end('{"app":"something"}'); });
  await new Promise<void>((r) => stranger.listen(0, "127.0.0.1", r));
  try {
    const { port } = stranger.address() as { port: number }, leftover = () => writeFile(stateFile, JSON.stringify({ pid: bystander.pid, port, token: "s".repeat(64), code: "x" }));
    await leftover(); assert.equal(await stopStudio(), false);
    await leftover(); const s = await ensureStudio();
    assert.ok(s.started); await stopStudio();
    assert.ok(alive(bystander.pid!)); assert.deepEqual([...new Set(got)], ["GET /api/ping"], "the token is never sent to it");
  } finally { bystander.kill(); stranger.close(); }
});
test("it ends by itself without viewers, not while one watches, and when its folder is gone", async () => {
  process.env.CUTROOM_HOME = join(dir, "idle"); await mkdir(process.env.CUTROOM_HOME);
  try {
    const s = await serveStudio({ port: 0, idleMs: 400, tickMs: 50 }), stop = new AbortController();
    let over = false; void s.ended.then(() => { over = true; });
    await fetch(`${s.url}/api/events`, { signal: stop.signal });
    await sleep(900); assert.equal(over, false); stop.abort();
    assert.equal(await s.ended, "nobody was watching"); await assert.rejects(fetch(s.url));
    const t = await serveStudio({ port: 0, tickMs: 50 });
    await rm(process.env.CUTROOM_HOME, { recursive: true, force: true });
    // The folder may come back empty from a write that was under way.
    assert.match(await Promise.race([t.ended, sleep(4000).then(() => t.stop()).then(() => "it stayed")]), /folder is gone/);
  } finally { process.env.CUTROOM_HOME = HOME; }
});
test("a running Studio follows its folder when another process moves it", async () => {
  await stopStudio(); const settings = join(dir, "settings.json"), to = join(dir, "moved", "Cutroom"), env = { ...process.env };
  process.env.CUTROOM_SETTINGS = settings; delete process.env.CUTROOM_HOME; await writeFile(settings, JSON.stringify({ home: HOME }));
  try {
    const { port } = await ensureStudio(), { pid } = await state();
    await new Promise<void>((ok, bad) => { const p = spawn(process.execPath, ["-e", `import(${JSON.stringify(join(REPO, "src/core/setup-folder.ts"))}).then((m) => m.setupFolder(console.log, { folder: ${JSON.stringify(to)} }))`], { env: process.env, stdio: ["ignore", "pipe", "inherit"] }); let said = ""; p.stdout.on("data", (d) => { said += d; }); p.on("exit", (c) => { try { assert.equal(c, 0); assert.match(said, /now keeps your files in .*moved\/Cutroom/); assert.match(said, /--remove-old-folder/); ok(); } catch (e) { bad(e); } }); });
    assert.ok(existsSync(join(HOME, "projects")), "the old folder stays until asked");
    await until("the new state file", () => existsSync(join(to, ".locks", "studio.json")) && !existsSync(stateFile));
    const again = await ensureStudio(); assert.deepEqual([again.port, again.started], [port, false]); assert.equal(JSON.parse(await readFile(join(to, ".locks", "studio.json"), "utf8")).pid, pid);
    assert.equal(((await (await fetch(`http://127.0.0.1:${port}/api/library`)).json()) as { home: string }).home, to);
    await stopStudio();
  } finally { process.env.CUTROOM_HOME = env.CUTROOM_HOME; delete process.env.CUTROOM_SETTINGS; }
});
