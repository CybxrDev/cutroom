import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ffmpeg } from "../core/ffmpeg.ts";
import { download, getJson, guardedProxy, hooks, isPublicAddress } from "./net.ts";
import { sniff, verifyMedia } from "./verify.ts";

const dir = mkdtempSync(join(tmpdir(), "cutroom-net-"));
const file = (n: string) => join(dir, n);
let posted = "", port = 0, hits: string[] = [], headers: http.IncomingHttpHeaders = {};
const server = http.createServer((req, res) => {
  hits.push(req.url!); headers = req.headers;
  if (req.url === "/form") { posted = `${req.method} `; req.on("data", (b) => { posted += b; }).on("end", () => res.end("{}")); return; }
  const to = (location: string) => res.writeHead(302, { location }).end();
  switch (req.url!.split("?")[0]) {
    case "/ok": return res.writeHead(200, { "content-type": "image/png" }).end("data");
    case "/metadata": return to("http://169.254.169.254/latest/meta-data/");
    case "/loop": return to("/loop");
    case "/file": return to("file:///etc/passwd");
    case "/rebind": return to(`http://rebind.test:${port}/ok`);
    case "/elsewhere": return to(`http://other.test:${port}/headers`);
    case "/declared": return res.writeHead(200, { "content-length": "999999" }).end();
    case "/endless": { const t = setInterval(() => res.write(Buffer.alloc(20_000)), 1); return res.on("close", () => clearInterval(t)); }
    case "/stall": return res.writeHead(200).write("x");
    case "/secret": return res.writeHead(403).end();
    default: return res.end("{}");
  }
});
before(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as AddressInfo).port; });
after(() => { server.closeAllConnections(); server.close(); });
const defaults = { ...hooks };
beforeEach(() => { hits = []; Object.assign(hooks, defaults, { resolve: async () => ["127.0.0.1"], allow: (a: string, p: number) => a === "127.0.0.1" && p === port }); });

test("private, local and tunnelled addresses are not public", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:1::1", "2001:db8::1", "fe80::1%en0", "nonsense"]) assert.equal(isPublicAddress(a), false, a);
  for (const a of ["1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001::1"]) assert.equal(isPublicAddress(a), true, a);
});
test("every spelling of a local address is refused before connecting", async () => {
  Object.assign(hooks, { allow: () => false });
  for (const h of ["127.0.0.1", "2130706433", "0x7f.1", "017700000001", "127.1", "[::1]", "[::ffff:127.0.0.1]", "localhost", "intranet.test"]) await assert.rejects(download(`http://${h}:${port}/ok`, file("x")), /private or local/, h);
  assert.deepEqual(hits, []);
});
test("one private answer among public ones is refused", async () => {
  Object.assign(hooks, { allow: () => false, resolve: async () => ["93.184.216.34", "10.0.0.5"] });
  await assert.rejects(download("http://mixed.test/ok", file("x")), /private or local/);
});
test("redirects are checked at every step", async () => {
  const base = `http://start.test:${port}`;
  await assert.rejects(download(`${base}/metadata`, file("x")), /169\.254\.169\.254.*private or local/);
  await assert.rejects(download(`${base}/file`, file("x")), /Only http and https/);
  await assert.rejects(download(`${base}/loop`, file("x")), /too many times/);
});
test("a form is sent as a POST, and never passed on to another address", async () => {
  const form = { client_secret: "S3CRET&x" };
  await getJson(`http://start.test:${port}/form`, { form });
  assert.deepEqual([posted, headers["content-type"]], ["POST client_secret=S3CRET%26x", "application/x-www-form-urlencoded"]);
  hits = []; await assert.rejects(getJson(`http://start.test:${port}/elsewhere`, { form }), (e: Error) => /another address/.test(e.message) && !/S3CRET/.test(e.message));
  assert.deepEqual(hits, ["/elsewhere"]);
});
test("DNS rebinding cannot change the address: the checked answer is the one connected to", async () => {
  let asked = 0;
  // Second question onwards answers with a private address that nothing allows.
  hooks.resolve = async (h) => (h === "rebind.test" && ++asked > 1 ? ["10.0.0.1"] : ["127.0.0.1"]);
  await download(`http://rebind.test:${port}/ok`, file("pinned"));
  assert.equal(asked, 1); // not asked again between the check and the connection
  await assert.rejects(download(`http://start.test:${port}/rebind`, file("x")), /rebind\.test.*private or local/);
  assert.deepEqual(hits, ["/ok", "/rebind"]);
});
test("credentials are dropped on another site, and errors never show the query", async () => {
  await getJson(`http://api.test:${port}/elsewhere`, { headers: { authorization: "KEY" } });
  assert.equal(headers.authorization, undefined);
  assert.equal(headers["user-agent"], "Cutroom/0.1 (local video editor)");
  await assert.rejects(getJson(`http://api.test:${port}/secret?key=KEY`), (e: Error) => !e.message.includes("KEY"));
  await assert.rejects(download("http://user:pw@example.com/", file("x")), /user name or password/);
});
test("size and time are capped and nothing is left behind", async () => {
  for (const path of ["declared", "endless"]) await assert.rejects(download(`http://a.test:${port}/${path}`, file(path), { maxBytes: 100_000 }), /larger than/);
  await assert.rejects(download(`http://a.test:${port}/stall`, file("stall"), { timeoutMs: 200 }), /longer than/);
  assert.ok(!["declared", "endless", "stall"].some((n) => existsSync(file(n))));
});
test("the proxy for yt-dlp reaches allowed hosts and refuses private ones", async () => {
  const proxy = await guardedProxy(), at = new URL(proxy.url);
  const connect = (target: string) => new Promise<string>((resolve) => {
    const s = net.connect(Number(at.port), at.hostname, () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.once("data", (b) => { resolve(b.toString().split("\r\n")[0]!); s.destroy(); });
  });
  const plain = (url: string) => new Promise<number>((resolve) => { http.get({ host: at.hostname, port: at.port, path: url, agent: false }, (r) => { r.resume(); resolve(r.statusCode!); }); });
  try {
    assert.match(await connect(`good.test:${port}`), /200/);
    assert.equal(await plain(`http://good.test:${port}/ok`), 200);
    hits = [];
    hooks.resolve = async () => ["192.168.1.1"];
    for (const t of ["router.test:443", "169.254.169.254:80", "[::1]:443", `127.0.0.1:${port + 1}`]) assert.match(await connect(t), /403/, t);
    assert.equal(await plain("http://router.test/admin"), 403);
    assert.deepEqual(hits, []);
    assert.equal(proxy.refused.length, 5);
  } finally { proxy.close(); }
});
test("files are judged by content, not by name", async () => {
  const cases: [string, string, RegExp][] = [
    ["playlist.mp4", `#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:${port}/stolen\n#EXT-X-ENDLIST\n`, /did not give a picture/], ["concat.mp4", "ffconcat version 1.0\nfile /etc/passwd\n", /did not give a picture/],
    ["pic.png", '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>', /SVG/], ["page.jpg", "<!doctype html><p>hi", /web page/], ["run.jpg", "MZ\x90\0binary", /did not give a picture/],
    ["cut.png", "\x89PNG\r\n\x1a\nnot really", /damaged|no picture/], ["sound.mp3", "ID3#EXTM3U\nhttp://127.0.0.1/x", /damaged|no picture/],
  ];
  for (const [name, body, why] of cases) { writeFileSync(file(name), body, "latin1"); await assert.rejects(verifyMedia(file(name)), why, name); }
  assert.deepEqual(hits, []);
});
test("real files of every accepted kind pass, whatever they are called", async () => {
  const pic = ["-f", "lavfi", "-i", "testsrc=s=64x64:d=0.5:r=10"], tone = ["-f", "lavfi", "-i", "sine=d=0.5"];
  const kinds: [string, string[]][] = [["jpg", [...pic, "-frames:v", "1"]], ["png", [...pic, "-frames:v", "1"]], ["webp", [...pic, "-frames:v", "1"]], ["gif", pic], ["mp4", pic], ["mkv", pic], ["mp3", tone], ["wav", tone], ["flac", tone]];
  for (const [ext, args] of kinds) {
    await ffmpeg([...args, file(`real.${ext}`)]);
    writeFileSync(file("anything.exe"), readFileSync(file(`real.${ext}`)));
    assert.equal(await verifyMedia(file("anything.exe")), ext);
  }
  assert.equal(sniff(Buffer.from("PK\x03\x04")), undefined);
});
