import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { REPO } from "../core/paths.ts";

const dir = await mkdtemp(join(tmpdir(), "cutroom-mcp-"));
process.env.CUTROOM_HOME = join(dir, "home");
const store = await import("../core/store.ts"), { analysisDir } = await import("../core/paths.ts"), { ffmpeg } = await import("../core/ffmpeg.ts");
const { speech, footage } = await import("./fixture.ts"), { serveHttp } = await import("./http.ts"), { getProxy } = await import("../analyze/index.ts"), { stopStudio } = await import("../studio/service.ts");
const CLI = join(REPO, "src/cli.ts"), TOKEN = "test-token-0123456789";

type Http = Awaited<ReturnType<typeof serveHttp>>;
let stdio: Client, web: Client, server: Http, locked: Http, noise = "";
const env = { ...process.env as Record<string, string>, CUTROOM_HOME: process.env.CUTROOM_HOME };
type Reply = { text: string; images: number; bad: boolean };
async function call(c: Client, name: string, args: object = {}): Promise<Reply> {
  const r = await c.callTool({ name, arguments: args as Record<string, unknown> }) as { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
  return { text: r.content.map((x) => x.text ?? "").join("\n"), images: r.content.filter((x) => x.type === "image" && x.data!.length > 1000).length, bad: r.isError ?? false };
}
async function good(c: Client, name: string, args: object = {}) { const r = await call(c, name, args); assert.equal(r.bad, false, `${name}: ${r.text}`); return r; }
/** Follows a job to its end. */
async function finish(c: Client, r: Reply) { for (let id; (id = /job "(\w+)"/.exec(r.text)?.[1]);) r = await good(c, "job_status", { job: id }); return r; }

before(async () => {
  const talk = ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=24", "-f", "lavfi", "-i", "sine=f=220:d=24", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"];
  await ffmpeg([...talk, join(dir, "talk.mp4")]);
  await ffmpeg([...talk.map((x) => x.replace("d=24", "d=30").replace("testsrc2", "testsrc")), join(dir, "game.mp4")]);
  await ffmpeg(["-f", "lavfi", "-i", "color=red:s=400x400", "-frames:v", "1", join(dir, "pic.png")]);
  const p = await store.createProject("Dev log");
  await store.updateProject(p.id, (x) => { x.media = footage(dir); });
  await getProxy(p.id, "m1");
  await store.writeJson(join(analysisDir(p.id, "m1"), "transcript.json"), speech("m1"));
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env, stderr: "pipe" });
  transport.stderr!.on("data", (b: Buffer) => { noise += b; });
  stdio = new Client({ name: "test", version: "1" });
  server = await serveHttp({ port: 0 }); locked = await serveHttp({ port: 0, allowHosts: ["cut.example.com"], token: TOKEN, failDelay: 50 });
  web = new Client({ name: "test", version: "1" });
  await Promise.all([stdio.connect(transport), web.connect(new StreamableHTTPClientTransport(new URL(server.url)))]);
});
after(async () => { await stdio.close(); await web.close(); await server.close(); await locked.close(); await stopStudio(); await rm(dir, { recursive: true, force: true }); });

test("the caller can learn the tools: few, described, small, with short instructions", async () => {
  for (const c of [stdio, web]) {
    const { tools } = await c.listTools(), size = JSON.stringify(tools).length;
    assert.ok(tools.length <= 20); assert.ok(size < 34_500, `tool list is ${size} characters`);
    for (const t of tools) { assert.ok(t.description!.length > 60 && t.description!.length < 4096, t.name); assert.equal(t.inputSchema.type, "object"); assert.doesNotMatch(JSON.stringify(t.inputSchema), /\$ref|\$schema/); }
    const guide = c.getInstructions()!;
    assert.ok(guide.split(/\s+/).length < 400 && guide.length < 4096); assert.match(guide.slice(0, 512), /open_project.*render/s);
    const names = new Set(tools.map((t) => t.name));
    for (const m of (guide + tools.map((t) => t.description).join(" ")).matchAll(/\b(?:open|import|read|compare|look|find|create|revise|check|job|save|search|fetch|review)_[a-z_]+/g)) assert.ok(names.has(m[0]) || /^(open_project|look_at)/.test(m[0]), `${m[0]} is not a tool`);
  }
  const { prompts } = await stdio.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name), ["make_short", "make_long_form", "make_devlog", "make_from_script", "make_ready_to_post", "apply_notes"]);
  assert.match((await stdio.getPrompt({ name: "make_short", arguments: { footage: "~/a.mp4", seconds: "30" } })).messages[0]!.content.type, /text/);
  await assert.rejects(stdio.getPrompt({ name: "make_short" }), /needs: footage/);
});

for (const [name, client] of [["stdio", () => stdio], ["http", () => web]] as const) test(`from footage to an answered note over ${name}`, async () => {
  const c = client(), project = "dev-log", output = name === "stdio" ? "first" : "second";
  assert.match((await good(c, "open_project")).text, /dev-log: "Dev log", 3 media/);
  assert.match((await good(c, "read_transcript", { project })).text, /<material[^>]*>[\s\S]*p3 .* t1 1\/2 It turned out/);
  assert.match((await good(c, "read_transcript", { project, from: "p5", words: true })).text, /w38:Never/);
  assert.match((await good(c, "compare_takes", { project })).text, /p3 .*breaks off[\s\S]*p4 /);
  assert.equal((await good(c, "look_at_footage", { project, media: "m2", count: 4 })).images, 1);
  // Lists and numbers sent as text, and a clip given as a bare id, are what some clients really send.
  const made = await good(c, "create_edit", { project, title: output, format: "short", clips: JSON.stringify([{ from: "p5" }, "p1-p2", { from: "p4", layout: "pip", second: { media: "m2" } }]), overlays: [{ media: "m3", at: "w31", seconds: "1", box: [0.3, 0.3, 0.4, 0.2] }] });
  assert.match(made.text, new RegExp(`Created output ${output} v1`)); assert.match(made.text, /Never trust your camera\./); assert.match(made.text, /under the usual/);
  assert.equal((await good(c, "check_frames", { project, output, times: [0.5, 5] })).images, 1);
  const done = await finish(c, await good(c, "render", { project, output }));
  const file = /: (\/.*v001-draft\.mp4)/.exec(done.text)![1]!;
  assert.ok((await stat(file)).size > 10_000); assert.match(done.text, /Studio: http:\/\/127\.0\.0\.1:\d+\/#\/dev-log\//);
  await store.updateNotes(project, output, 1, () => [
    { id: "n1", start: 0.2, end: 1.2, text: "drop this line", status: "open", createdAt: "2026-01-01" },
    { id: "n2", start: 3, rect: { x: 0.2, y: 0.2, w: 0.3, h: 0.2 }, text: "why is this red?", status: "open", createdAt: "2026-01-02" }]);
  const notes = await good(c, "review_notes", { project, output });
  assert.match(notes.text, /2 open notes[\s\S]*n1 v1 0\.2-1\.2s: drop this line\n {2}said there: "Never trust[\s\S]*region: x 0\.20/); assert.equal(notes.images, 1);
  const bad = await call(c, "revise_edit", { project, output, operations: [{ op: "remove", ids: ["c1"] }, { op: "trim", ids: ["c9"], start: 1 }], answers: [{ note: "n1", reply: "Done" }] });
  assert.ok(bad.bad); assert.match(bad.text, /Nothing was changed\. Operation 2 \(trim\)/);
  assert.match((await call(c, "revise_edit", { project, output, operations: [{ op: "remove", ids: ["c1"] }], answers: [{ note: "n7", reply: "x" }] })).text, /no note "n7"/);
  assert.equal(store.getOutput(await store.getProject(project), output).versions.length, 1);
  const v2 = await good(c, "revise_edit", { project, output, operations: [{ op: "remove", ids: ["c1"] }], answers: [{ note: "n1", reply: "Removed it" }] });
  assert.match(v2.text, /v2 from v1.*1 note answered/);
  assert.match((await good(c, "review_notes", { project, output })).text, /1 open note [\s\S]*n2[\s\S]*in the latest version this is at/);
  assert.match((await good(c, "review_notes", { project, output, answers: [{ note: "n2", reply: "It is a test picture", status: "dismissed" }] })).text, /No open notes/);
  const saved = await store.getNotes(project, output, 1);
  assert.deepEqual(saved.map((n) => [n.status, n.addressedIn]), [["addressed", 2], ["dismissed", undefined]]);
});

test("mistakes come back as advice", async () => {
  for (const [name, args, why] of [
    ["open_project", { project: "nope" }, /not found/], ["read_transcript", { project: "dev-log", media: "m2" }, /no transcript/], ["create_edit", { project: "dev-log", title: "x", clips: [{ from: "p0", spede: 2 }] }, /format: [\s\S]*spede[\s\S]*It takes: project/],
    ["create_edit", { project: "dev-log", title: "x", format: "huge", clips: [{ from: "p0" }] }, /no format "huge". Available: /], ["job_status", { job: "zzz" }, /not found/], ["import_media", { project: "dev-log", paths: ["/no/such.mp4"] }, /File not found/],
    ["fetch_media", { project: "dev-log" }, /refs from search_stock, or a url/], ["fetch_media", { project: "dev-log", url: "http://127.0.0.1:1/x.mp4" }, /Failed/],
  ] as [string, object, RegExp][]) { const r = await call(web, name, args); assert.ok(r.bad, name); assert.match(r.text, why); }
});
test("rules, guides and saved scenes persist and show up", async () => {
  await good(web, "open_project", { project: "dev-log", add_rules: ["Always yellow captions"], everywhere: true });
  await good(web, "save_to_library", { kind: "guide", id: "devlog-pace", text: "# Devlog pacing\nCut fast." });
  const p = await good(web, "open_project", { project: "dev-log", add_rules: ["No memes"] });
  assert.match(p.text, /Always yellow captions\n- No memes[\s\S]*Editing guide "devlog-pace"/);
  assert.doesNotMatch((await good(web, "open_project", { project: "dev-log", remove_rules: ["No memes"] })).text, /No memes/);
  const html = '<h1></h1><script>window.scene = { mount({ props }) { document.querySelector("h1").textContent = props.title; } };</script>', data = { description: "A tag", props: { title: { type: "text", default: "Hello" } } };
  assert.equal((await good(web, "save_to_library", { kind: "scene", id: "my-tag", data, html })).images, 1);
  assert.match((await call(web, "save_to_library", { kind: "scene", id: "my-tag", data, html })).text, /replace: true/);
  assert.match((await call(web, "save_to_library", { kind: "style", id: "bad", data: { colors: {} } })).text, /not saved[\s\S]*colors/);
  assert.match((await call(web, "save_to_library", { kind: "guide", id: "../x", text: "x" })).text, /cannot be used as an id/);
  assert.match((await good(web, "library")).text, /my-tag: A tag 3s\. Props: title/);
});

test("HTTP refuses other hosts, other sites, tunnels without a token, and wrong tokens", async () => {
  const ask = (port: number, headers: Record<string, string>, path = "/mcp") => new Promise<number>((ok, bad) => request({ host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers } }, (r) => { r.resume(); ok(r.statusCode!); }).on("error", bad).end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })));
  const host = `127.0.0.1:${server.port}`, auth = { Authorization: `Bearer ${TOKEN}` };
  assert.equal(await ask(server.port, { Host: host }), 200); assert.equal(await ask(server.port, { Host: host, Origin: `http://${host}` }), 200);
  assert.equal(await ask(server.port, { Host: "evil.example" }), 403); assert.equal(await ask(server.port, { Host: host, Origin: "https://evil.example" }), 403);
  assert.equal(await ask(server.port, { Host: host, "X-Forwarded-For": "1.2.3.4" }), 403);
  for (const h of ["Via", "X-Forwarded-Proto", "X-Forwarded-Anything", "Forwarded", "CF-Ray"]) assert.equal(await ask(server.port, { Host: host, [h]: "x" }), 403, h);
  assert.equal(await ask(server.port, { Host: host }, "/other"), 404);
  assert.equal(await ask(locked.port, { Host: "cut.example.com" }), 401); assert.equal(await ask(locked.port, { Host: "cut.example.com", Authorization: "Bearer wrong" }), 401);
  assert.equal(await ask(locked.port, { Host: "cut.example.com", ...auth, "X-Forwarded-For": "1.2.3.4" }), 200); assert.equal(await ask(locked.port, { Host: `127.0.0.1:${locked.port}` }), 401); assert.equal(await ask(locked.port, { Host: "other.example.com", ...auth }), 403);
  // Guessing is slow and narrow; the holder of the token never waits.
  const from = performance.now(), wrong = Array.from({ length: 30 }, () => ask(locked.port, { Host: "cut.example.com", Authorization: "Bearer guess" }).then((s) => [s, performance.now() - from] as const));
  assert.equal(await ask(locked.port, { Host: "cut.example.com", ...auth }), 200);
  const answers = await Promise.all(wrong); assert.ok(answers.some(([s]) => s === 429)); assert.ok(answers.filter(([s]) => s === 401).every(([, ms]) => ms >= 45));
  await assert.rejects(serveHttp({ port: 0, allowHosts: ["a.example.com"] }), /needs a token/);
});

test("heavy work is exclusive across processes, and a killed process frees its turn", async () => {
  const code = (hold: boolean) => `const { enqueue, waitJob } = await import(${JSON.stringify(join(REPO, "src/core/jobs.ts"))}); const j = enqueue("x", "x", async () => { console.log("in"); ${hold ? "await new Promise((r) => setTimeout(r, 60000));" : ""} }); setTimeout(() => console.log(j.status, j.stage), 700); await waitJob(j.id, 60000);`;
  const run = (hold: boolean) => { const child = spawn(process.execPath, ["--input-type=module", "-e", code(hold)], { env, stdio: ["ignore", "pipe", "ignore"] }), said: string[] = []; child.stdout.setEncoding("utf8").on("data", (s: string) => said.push(...s.trim().split("\n"))); return { child, said }; };
  const until = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { assert.ok(i < 200, "waited 10s"); await new Promise((r) => setTimeout(r, 50)); } };
  const a = run(true); await until(() => a.said.includes("in"));
  const b = run(false); await until(() => b.said.length > 0);
  assert.match(b.said[0]!, /^queued Waiting for heavy work/);
  a.child.kill("SIGKILL"); await until(() => b.said.includes("in"));
});

test("a client that goes away takes its server along, and stdout holds only protocol", async () => {
  const child = spawn(process.execPath, [CLI, "mcp"], { env, stdio: ["pipe", "pipe", "ignore"] }); let out = "";
  child.stdout.setEncoding("utf8").on("data", (s: string) => { out += s; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
  while (!out.includes("\n")) await new Promise((r) => setTimeout(r, 20));
  const gone = new Promise((r) => child.once("exit", r)); child.stdin.end(); assert.equal(await gone, 0);
  for (const line of out.trim().split("\n")) assert.equal(JSON.parse(line).jsonrpc, "2.0");
  assert.doesNotMatch(noise, /Error/);
});
