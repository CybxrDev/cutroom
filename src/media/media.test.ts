import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-media-"));
const KEYS = { PEXELS_API_KEY: "pex-SECRET", PIXABAY_API_KEY: "pix-SECRET", GIPHY_API_KEY: "gip-SECRET" };
const { ffmpeg } = await import("../core/ffmpeg.ts");
const { assetsDir } = await import("../core/paths.ts");
const { Timeline } = await import("../core/schema.ts");
const store = await import("../core/store.ts");
const { HttpError, hooks } = await import("./net.ts");
const { credits, fetchStock, fetchUrl, previewSheet, searchStock } = await import("./index.ts");
const { chooseVariants, declaredMedia, siteArgs } = await import("./fetch.ts");
const { forgetLimits } = await import("./search.ts");
const { clean, coverage, terms } = await import("./text.ts");

for (const k of Object.keys(KEYS)) delete process.env[k];
const dir = mkdtempSync(join(tmpdir(), "cutroom-files-"));
/** What the catalogues of music and sounds hold in a test. */
let tracks: unknown[] = [], recordings: ReturnType<typeof recording>[] = [];
let base = "", port = 0, busy = 0, calls: { url: URL; headers: Record<string, string> }[] = [], served: string[] = [];
const server = http.createServer((req, res) => {
  const path = new URL(req.url!, "http://x").pathname; served.push(path);
  const pages: Record<string, string> = {
    "/video-page": `<html><head><title>x</title><meta property="og:title" content="A &amp; B &lt;clip&gt;"><meta property="og:video" content="/player"><meta property="og:video:url" content="${base}/clip.mp4?a=1&amp;b=2"><meta property="og:image" content="/wide.jpg"></head>`,
    "/image-page": `<meta content='/tall.jpg' property='og:image'><title>Only a picture</title>`, "/player": "<html>player</html>", "/nothing": "<html></html>", "/evil-page": `<meta property="og:image" content="http://169.254.169.254/x.png"><meta property="og:video" content="file:///etc/passwd">`,
  };
  if (pages[path] !== undefined) return res.writeHead(200, { "content-type": "text/html" }).end(pages[path]);
  if (path === "/full.jpg") return res.writeHead(429, { "retry-after": "0" }).end();
  if (path === "/tall.jpg" && busy-- > 0) return res.writeHead(429, { "retry-after": "0" }).end();
  const f = join(dir, basename(path));
  if (existsSync(f)) return res.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(f));
  return res.writeHead(404).end();
});
before(async () => {
  await ffmpeg(["-f", "lavfi", "-i", "testsrc=s=640x360:d=3:r=10", "-f", "lavfi", "-i", "sine=d=3", "-shortest", "-pix_fmt", "yuv420p", join(dir, "clip.mp4")]);
  await ffmpeg(["-f", "lavfi", "-i", "testsrc=s=1920x1080", "-frames:v", "1", join(dir, "wide.jpg")]);
  await ffmpeg(["-f", "lavfi", "-i", "testsrc=s=1080x1920", "-frames:v", "1", join(dir, "tall.jpg")]);
  copyFileSync(join(dir, "wide.jpg"), join(dir, "1280px-wide.jpg"));
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=4", join(dir, "song.mp3")]);
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=1", "-c:a", "libvorbis", "-ac", "2", join(dir, "slam.oga")]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port; base = `http://127.0.0.1:${port}`;
});
after(() => server.close());

const commons = (title: string, w: number, h: number, more: Record<string, unknown> = {}, meta: Record<string, string> = {}) => ({
  title: `File:${title}`, imageinfo: [{ url: `${base}/wide.jpg`, descriptionurl: `https://commons.wikimedia.org/wiki/File:${title}`, width: w, height: h, size: 1000, mime: "image/jpeg", thumburl: `${base}/thumb/500px-wide.jpg`,
    extmetadata: Object.fromEntries(Object.entries({ LicenseShortName: "CC BY-SA 4.0", LicenseUrl: "https://creativecommons.org/licenses/by-sa/4.0", Artist: "<a href='x'>Ann &amp; Co</a>", AttributionRequired: "true", ...meta }).map(([k, value]) => [k, { value }])), ...more }],
});
const recording = (name: string, categories: string, duration: number, more: Record<string, string> = {}) => ({ title: `File:${name}`, videoinfo: [{ url: `${base}/song.mp3`, descriptionurl: `https://commons.wikimedia.org/wiki/File:${name}`, width: 0, height: 0, size: 1000, duration, mime: "audio/mpeg", derivatives: [],
  extmetadata: Object.fromEntries(Object.entries({ LicenseShortName: "CC BY 4.0", Artist: "<dl><dd>Ann</dd><dd>1 Some Street</dd></dl>", Categories: categories, ImageDescription: "", ...more }).map(([k, value]) => [k, { value }])) }] });
const piece = (title: string, feel: string, o: object = {}) => ({ title, filename: `${title}.mp3`, length: "00:03:10", instruments: "Piano, Strings", genre: "22", bpm: "72", description: "", feel, isrc: `US${title.replace(/\W/g, "")}`, url: `https://incompetech.com/music/royalty-free/mp3-royaltyfree/${encodeURIComponent(title)}.mp3`,
  license: "https://creativecommons.org/licenses/by/4.0/", credit: `"${title}" Kevin MacLeod (incompetech.com)\nLicensed under Creative Commons: By Attribution 4.0 License\nhttp://creativecommons.org/licenses/by/4.0/`, ...o });
const openverse = (id: string, title: string, w: number, h: number, license = "by") => ({ id, title, foreign_landing_url: `https://flickr.test/${id}`, url: `${base}/tall.jpg`, thumbnail: `${base}/tall.jpg`, creator: `maker ${id}`, license, license_version: "2.0", license_url: "https://creativecommons.org/licenses/by/2.0/", width: w, height: h, tags: [{ name: "city" }], mature: false });
/** Shapes follow each service's official documentation; the three that need a key have not been tried live. */
const api = (url: URL): unknown => {
  if (/filetype:audio/.test(url.searchParams.get("q") ?? "")) return { pages: recordings.map((r) => ({ title: r.title })) };
  if (url.searchParams.get("prop") === "videoinfo") return { query: { pages: recordings } };
  switch (url.hostname + url.pathname) {
    case "api.openverse.org/v1/images/": return { results: [openverse("o1", "City at night", 1080, 1920), openverse("o2", "Sleeping cat", 1080, 1920), openverse("o3", "City night small", 300, 500), { broken: true }] };
    case "api.openverse.org/v1/audio/": {
      const sound = (id: string, title: string, license: string, file: string, ms: number, more = {}) => ({ id, title, foreign_landing_url: `https://sound.test/${id}`, url: `${base}/${file}`, thumbnail: null, creator: `maker ${id}`, license, license_version: "4.0", license_url: `https://creativecommons.org/licenses/${license}/4.0/`, duration: ms, genres: ["ambient"], tags: [{ name: "calm" }, { name: "piano" }], category: url.searchParams.get("category"), mature: false, ...more });
      return { results: url.searchParams.get("category") === "music" ? [sound("s0", "Calm piano nights", "by-nc", "song.mp3", 90_000), sound("s1", "Calm piano nights", "by", "song.mp3", 90_000), sound("s2", "Quiet keys", "cc0", "song.mp3", 20_000), sound("s3", "Calm", "by-nd", "song.mp3", 90_000), { broken: true }] : [sound("d1", "Door slam", "cc0", "slam.oga", 1000)] };
    }
    case "commons.wikimedia.org/w/rest.php/v1/search/page": return { pages: [{ title: "File:City night wide.jpg" }, { title: "File:Cell biology.jpg" }, { title: "File:City night tall.jpg" }] };
    case "commons.wikimedia.org/w/api.php": return { query: { pages: [commons("City night tall.jpg", 2000, 3000, {}, { Assessments: "featured" }), commons("Cell biology.jpg", 2000, 3000), commons("City night wide.jpg", 4000, 2500, {}, { LicenseShortName: "CC0", AttributionRequired: "false" })] } };
    case "incompetech.com/music/royalty-free/pieces.json": return tracks;
    case "incompetech.com/music/royalty-free/genre.json": return [{ id: 22, genre: "Soundtrack" }, { id: 19, genre: "Rock" }];
    case "api.imgflip.com/get_memes": return { success: true, data: { memes: [{ id: "1", name: "Is This A Pigeon", url: `${base}/wide.jpg`, width: 1920, height: 1080, box_count: 3 }, { id: "2", name: "Epic Handshake", url: `${base}/wide.jpg`, width: 900, height: 645, box_count: 3 }] } };
    case "api.pexels.com/v1/search": return { page: 1, per_page: 40, total_results: 1, photos: [{ id: 2014422, width: 3024, height: 4032, url: "https://www.pexels.com/photo/city-at-night-2014422/", photographer: "Joey Farina", photographer_url: "https://www.pexels.com/@joey", photographer_id: 680589, avg_color: "#978E82", liked: false, alt: "City at night", src: { original: `${base}/tall.jpg`, large2x: "", large: "", medium: `${base}/tall.jpg`, small: "", portrait: "", landscape: "", tiny: "" } }] };
    case "api.pexels.com/v1/videos/search": return { page: 1, per_page: 40, total_results: 1, videos: [{ id: 2499611, width: 1080, height: 1920, url: "https://www.pexels.com/video/city-traffic-at-night-2499611/", image: `${base}/tall.jpg`, duration: 22, user: { id: 1, name: "Joey Farina", url: "https://www.pexels.com/@joey" }, video_files: [{ id: 1, quality: "hd", file_type: "video/mp4", width: 1080, height: 1920, fps: 23.9, link: `${base}/clip.mp4` }, { id: 2, quality: "hls", file_type: "video/mp4", width: null, height: null, link: "https://x/y.m3u8" }], video_pictures: [] }] };
    case "pixabay.com/api/": return { total: 1, totalHits: 1, hits: [{ id: 195893, pageURL: "https://pixabay.com/en/city-195893/", type: "photo", tags: "city, night, lights", previewURL: "", webformatURL: `${base}/tall.jpg`, largeImageURL: `${base}/tall.jpg`, imageWidth: 3000, imageHeight: 4000, user_id: 1, user: "Josch13", userImageURL: "" }] };
    case "pixabay.com/api/videos/": return { total: 1, totalHits: 1, hits: [{ id: 125, pageURL: "https://pixabay.com/videos/id-125/", type: "film", tags: "city, night", duration: 12, user: "Coverr", videos: { large: { url: "", width: 0, height: 0, size: 0, thumbnail: "" }, medium: { url: `${base}/clip.mp4`, width: 1920, height: 1080, size: 3562083, thumbnail: `${base}/wide.jpg` } } }] };
    case "api.giphy.com/v1/gifs/search": return { data: [{ type: "gif", id: "YsTs5", url: "https://giphy.com/gifs/confused-YsTs5", username: "someone", title: "Confused Cat GIF", alt_text: "a cat", rating: "g", images: { original: { width: "480", height: "270", url: `${base}/x.gif`, mp4: `${base}/clip.mp4`, size: "1" }, fixed_width_still: { url: `${base}/wide.jpg` } } }], pagination: {}, meta: { status: 200 } };
    default: throw new Error(`unexpected request ${url}`);
  }
};
const { resolve } = hooks;
const reset = () => { calls = []; served = []; Object.assign(hooks, { resolve, allow: (a: string, p: number) => a === "127.0.0.1" && p === port, json: (url: URL, headers: Record<string, string>) => { calls.push({ url, headers }); return api(url); } }); };
const forget = () => rmSync(join(process.env.CUTROOM_HOME!, "cache", "stock"), { recursive: true, force: true });
beforeEach(() => { reset(); forgetLimits(); tracks = []; recordings = []; for (const k of [...Object.keys(KEYS), "OPENVERSE_CLIENT_ID", "OPENVERSE_CLIENT_SECRET"]) delete process.env[k]; });

test("text from strangers is made plain and bounded", () => {
  assert.equal(clean("<b>Hi</b>&amp;\u202e\n\u0007there &#x3C;x&#62;"), "Hi & there <x>");
  assert.equal(clean("a".repeat(500), 50).length, 50);
  assert.deepEqual(terms("confused reaction meme"), ["confused"]);
  assert.equal(coverage(terms("typing on keyboard"), "Hands type on keyboards"), 1);
  assert.equal(coverage(["night"], "Nighttime"), 1);
});
test("results are relevant, fit the frame and carry their licence", async () => {
  const r = await searchStock({ query: "city at night", kinds: ["image"], orientation: "portrait" });
  assert.deepEqual(r.results.map((x) => x.id).sort(), ["City night tall.jpg", "City night wide.jpg", "o1", "o3"]);
  assert.equal(r.results.at(-1)!.fits && r.results.at(-1)!.id !== "o3", false); // cropped or tiny ones come last
  const tall = r.results.find((x) => x.id === "City night tall.jpg")!;
  assert.deepEqual([tall.author, tall.license, tall.creditRequired, tall.fits], ["Ann & Co", "CC BY-SA 4.0", true, true]);
  assert.match(tall.notes![0]!, /Share-alike/);
  assert.equal(r.results.find((x) => x.id === "City night wide.jpg")!.creditRequired, false);
  assert.deepEqual(r.off.map((x) => x.source), ["pexels", "pixabay"]);
  assert.ok(!("variants" in r.results[0]!));
});
test("a repeated search is answered from the cache", async () => {
  await searchStock({ query: "City  at night!", kinds: ["image"], orientation: "portrait" });
  assert.equal(calls.length, 0);
});
test("a dead preview falls back to the source picture; with neither, the result goes last and is reported", async () => {
  const thumbnail = `${base}/dead.jpg`, wiki = "https://upload.wikimedia.org/wikipedia/commons/a/ab/Barn.jpg";
  hooks.json = () => ({ results: [
    { ...openverse("p1", "Red barn", 1080, 1920), thumbnail, url: `${base}/dead.jpg` }, { ...openverse("p2", "Red barn door", 1080, 1920), thumbnail }, { ...openverse("p3", "Red barn roof", 1080, 1920), thumbnail, url: wiki }] });
  hooks.resolve = async () => ["10.0.0.1"]; // Wikimedia cannot be reached here
  const r = await searchStock({ query: "red barn", kinds: ["image"], sources: ["openverse"] });
  assert.equal(r.results[0]!.id, "p2");
  assert.equal(r.results.find((x) => x.id === "p3")!.previewUrl, "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Barn.jpg/500px-Barn.jpg");
  assert.match(r.warnings.join(), /2 of 3 results have no preview/);
  served = [];
  assert.deepEqual([(await previewSheet(r.results)).missing, served], [[2, 3], []]); // nothing is tried twice
});
test("music and sounds: only licences for videos that earn money, heard not seen, credited in the edit", async () => {
  const r = await searchStock({ query: "calm piano background music", kinds: ["music", "sound"], orientation: "portrait" });
  assert.deepEqual(r.results.map((x) => [x.ref, x.kind, x.duration, x.license, x.creditRequired]), [["openverse:s1", "music", 90, "CC BY 4.0", true], ["openverse:d1", "sound", 1, "CC0 1.0", false], ["openverse:s2", "music", 20, "CC0 1.0", false]]);
  assert.deepEqual(calls.filter((c) => c.url.hostname === "api.openverse.org").map((c) => [c.url.searchParams.get("category"), c.url.searchParams.get("q"), c.url.searchParams.get("license_type")]), [["music", "calm piano", "commercial,modification"], ["sound_effect", "calm piano", "commercial,modification"]]);
  assert.deepEqual([served, r.off, r.results[0]!.fits, r.results[0]!.notes], [[], [], true, ["ambient, calm, piano"]]);
  assert.deepEqual((await searchStock({ query: "calm piano", kinds: ["music"], minDuration: 30 })).results.map((x) => x.id), ["s1"]);
  const p = await store.createProject("songs"), song = await fetchStock(p.id, "openverse:s1", { target: { width: 1080, height: 1920 } }), slam = await fetchStock(p.id, "openverse:d1");
  assert.deepEqual([song.media.role, song.media.kind, song.media.hasAudio, song.warnings, slam.media.role, slam.media.path.slice(-4)], ["music", "audio", true, [], "sfx", ".ogg"]);
  const c = await credits(p.id, Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "a", mediaId: "x", in: 0, out: 2 }], audio: { music: [{ id: "a1", mediaId: song.media.id, at: { t: 0 } }], sfx: [{ id: "s1", sound: slam.media.id, at: { t: 0 } }] } }));
  assert.match(c.text, /^"Calm piano nights" by maker s1, openverse \(https:\/\/sound.test\/s1\), CC BY 4\.0/); assert.equal(c.optional.length, 1);
});
test("music without a key: by mood and tempo, with licence, length and the maker's own credit", async () => {
  forget();
  tracks = [piece("Quiet Rain", "Calming, Relaxed", { instruments: "Piano" }), piece("Night Drive", "Driving, Action, Calming", { bpm: "160", genre: "19", instruments: "Guitar" }), piece("Slow Tears", "Somber", { bpm: "60" }), piece("Fast Tears", "Somber", { bpm: "150" }), piece("Paid", "Calming", { license: "https://example.com/paid" }), piece("Elsewhere", "Calming", { url: "https://evil.test/x.mp3" }), ...[1, 2, 3, 4, 5, 6].map((i) => piece(`Calm ${i}`, "Relaxed, Calming, Bright"))];
  const calm = await searchStock({ query: "calm piano background music", kinds: ["music"], limit: 6 }), first = calm.results[0]!;
  assert.equal(calls.filter((c) => c.url.hostname.includes("openverse")).length, 0, "the small daily allowance was used although there was enough");
  assert.deepEqual([first.title, first.license, first.duration, first.author, first.notes], ["Quiet Rain", "CC BY 4.0", 190, "Kevin MacLeod", ["Calming, Relaxed; 72 bpm; Soundtrack; Piano"]]);
  assert.equal(calm.results.length, 6); assert.ok(!calm.results.some((r) => /Paid|Elsewhere|Tears/.test(r.title)));
  // Moods in the caller's words, and tempo. The list of all tracks is loaded once.
  const before = calls.length, sad = await searchStock({ query: "slow sad music", kinds: ["music"], sources: ["incompetech"] });
  assert.deepEqual([sad.results.map((r) => r.title), calls.length], [["Slow Tears", "Fast Tears"], before]);
  // The exact credit reaches the edit, also when somebody gives the address itself.
  const p = await store.createProject("credit"), save = hooks.resolve; hooks.resolve = async () => ["127.0.0.1"];
  const cut = (mediaId: string) => Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "a", mediaId: "x", in: 0, out: 2 }], audio: { music: [{ id: "a1", mediaId, at: { t: 0 } }] } });
  const { incompetechTrack } = await import("./incompetech.ts"), track = await incompetechTrack(new URL("https://incompetech.com/anything/slow%20tears.mp3"));
  assert.equal(track!.credit, piece("Slow Tears", "").credit); assert.equal(await incompetechTrack(new URL("https://other.test/Slow%20Tears.mp3")), undefined);
  hooks.resolve = save; forget(); tracks = [piece("Local", "Calming")];
  const item = (await searchStock({ query: "calm", kinds: ["music"], sources: ["incompetech"] })).results[0]!, cache = join(process.env.CUTROOM_HOME!, "cache", "stock");
  // The file itself comes from this test's own server.
  for (const f of readdirSync(cache).filter((f) => f.startsWith("item-"))) writeFileSync(join(cache, f), readFileSync(join(cache, f), "utf8").replace(/https:\/\/incompetech\.com[^"]*Local\.mp3/g, `${base}/song.mp3`));
  const got = await fetchStock(p.id, item.ref);
  assert.deepEqual([got.media.role, got.license.license, (await credits(p.id, cut(got.media.id))).text], ["music", "CC BY 4.0", piece("Local", "").credit]);
});
test("Commons: speech, anthems and recordings of places are not offered as music", async () => {
  forget();
  recordings = [recording("Calm evening.ogg", "Audio files of piano music|Uploaded by X", 120), recording("Calm speech.ogg", "Spoken English Wikipedia|Audio files of music", 60), recording("Calm anthem.ogg", "National anthems|Audio files of music", 60), recording("Calm rain.ogg", "Audio files of rain|Sounds of water", 20),
    recording("Calm singers.ogg", "Folk music of Bihar", 45, { ImageDescription: "This clip captures women singing" }), recording("Calm sonata, student.ogg", "Piano music|Music education", 90), recording("LL-Q1860 (eng)-calm.wav", "Lingua Libre pronunciation-eng", 1), recording("Calm thing.ogg", "Sound files uploaded by Y", 30), recording("Unrelated.ogg", "Audio files of music", 100), recording("Calm free art.ogg", "Audio files of music", 100, { LicenseShortName: "GFDL" })];
  const music = await searchStock({ query: "calm", kinds: ["music"], sources: ["wikimedia"] }), sound = await searchStock({ query: "calm", kinds: ["sound"], sources: ["wikimedia"] });
  assert.deepEqual([music.results.map((r) => r.title), sound.results.map((r) => r.title), music.results[0]!.author], [["Calm evening"], ["Calm rain"], "Ann"]);
});
test("Openverse is asked last, and free keys are sent only to it", async () => {
  forget(); Object.assign(process.env, { OPENVERSE_CLIENT_ID: "ov-id", OPENVERSE_CLIENT_SECRET: "ov-SECRET" });
  const seen: string[] = [];
  hooks.json = (url, headers, form) => { seen.push(url.pathname); calls.push({ url, headers }); if (url.pathname.includes("token")) { assert.deepEqual(form, { grant_type: "client_credentials", client_id: "ov-id", client_secret: "ov-SECRET" }); return { access_token: "tok", expires_in: 36000, token_type: "Bearer" }; } assert.equal(form, undefined); return api(url); };
  const r = await searchStock({ query: "door slam", kinds: ["sound"] });
  await searchStock({ query: "door bang", kinds: ["sound"], sources: ["openverse"] });
  assert.deepEqual(seen, ["/w/rest.php/v1/search/page", "/v1/auth_tokens/token/", "/v1/audio/", "/v1/audio/"]); // one pass for both
  assert.deepEqual(calls.filter((c) => c.headers.authorization).map((c) => [c.url.hostname, c.headers.authorization]), [["api.openverse.org", "Bearer tok"], ["api.openverse.org", "Bearer tok"]]);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
  process.env.OPENVERSE_CLIENT_ID = "wrong"; hooks.json = (url) => { throw new HttpError(url.hostname, 401, undefined); };
  assert.match((await searchStock({ query: "gate", kinds: ["sound"], sources: ["openverse"] })).warnings.join(), /refused OPENVERSE_CLIENT_ID.*\.env/);
});
test("one failing source is a warning, and its pause is respected", async () => {
  hooks.json = (url) => { calls.push({ url, headers: {} }); if (url.hostname.includes("openverse")) throw new HttpError("api.openverse.org", 429, 600); return api(url); };
  const r = await searchStock({ query: "city night lights", kinds: ["image"] });
  assert.ok(r.results.length > 0);
  assert.match(r.warnings.join(), /openverse gave no image results.*too many requests/);
  calls = [];
  const again = await searchStock({ query: "other city night", kinds: ["image"], sources: ["openverse"] });
  assert.match(again.warnings.join(), /asked for a pause/);
  assert.equal(calls.length, 0);
});
test("sources with keys: request form, results, and keys never leak", async () => {
  Object.assign(process.env, KEYS);
  const r = await searchStock({ query: "city at night", kinds: ["image", "video", "gif"], sources: ["pexels", "pixabay", "giphy"], orientation: "portrait" });
  assert.deepEqual(r.results.map((x) => x.ref).sort(), ["giphy:YsTs5", "pexels:2014422", "pexels:v2499611", "pixabay:195893", "pixabay:v125"]);
  assert.equal(r.results.find((x) => x.ref === "pexels:v2499611")!.title, "city traffic at night");
  assert.equal(r.results.find((x) => x.ref === "pixabay:v125")!.fits, false);
  assert.equal(calls.find((c) => c.url.hostname === "api.pexels.com")!.headers.authorization, KEYS.PEXELS_API_KEY);
  assert.equal(calls.find((c) => c.url.pathname === "/api/")!.url.searchParams.get("orientation"), "vertical");
  hooks.json = (url) => { throw new Error(`failed ${url}`); };
  const bad = await searchStock({ query: "harbour", kinds: ["image", "gif"], sources: ["pixabay", "giphy"] });
  const cache = join(process.env.CUTROOM_HOME!, "cache", "stock");
  assert.ok(!JSON.stringify([r, bad]).includes("SECRET"));
  assert.ok(!readdirSync(cache).some((f) => /SECRET|giphy/i.test(readFileSync(join(cache, f), "utf8")))); // GIPHY forbids storing answers
});
test("GIPHY copies are refused unless the user has opted in", async () => {
  const p = await store.createProject("giphy");
  await assert.rejects(fetchStock(p.id, "giphy:YsTs5"), /do not allow keeping copies/);
  assert.deepEqual(served, []);
});
test("memes are found by feeling, and short clips are left out", async () => {
  const r = await searchStock({ query: "confused reaction meme", kinds: ["meme"] });
  assert.deepEqual(r.results.map((x) => x.title), ["Is This A Pigeon"]);
  assert.match(r.results[0]!.license, /Not licensed/);
  process.env.PEXELS_API_KEY = "k";
  assert.equal((await searchStock({ query: "city night", kinds: ["video"], sources: ["pexels"], minDuration: 30 })).results.length, 0);
  await assert.rejects(searchStock({ query: " ! " }), /search is empty/);
});
test("the preview sheet keeps every number, even without a picture", async () => {
  const { results } = await searchStock({ query: "city at night", kinds: ["image"], orientation: "portrait" });
  const s = await previewSheet([...results, { ...results[0]!, ref: "openverse:gone", previewUrl: "http://10.0.0.1/x.png" }]);
  assert.deepEqual([s.tiles.length, readFileSync(s.file).subarray(0, 2).toString("hex")], [results.length + 1, "ffd8"]);
  assert.ok(s.missing.includes(results.length + 1));
});
test("fetchStock imports the file with its licence, once, and trusts only the ref", async () => {
  const p = await store.createProject("stock");
  const { results } = await searchStock({ query: "city at night", kinds: ["image"], orientation: "portrait" });
  const pick = results.find((r) => r.id === "o1")!;
  const forged = { ...pick, license: "CC0", previewUrl: "http://10.0.0.1/", variants: [{ url: "http://10.0.0.1/" }] };
  busy = 1; // a short refusal is waited out
  const a = await fetchStock(p.id, forged), b = await fetchStock(p.id, pick.ref);
  assert.equal(a.media.id, b.media.id);
  assert.deepEqual([a.media.role, a.media.width, a.media.attribution?.license, a.media.attribution?.creditRequired], ["broll", 1080, "CC BY 2.0", true]);
  assert.match(basename(a.media.path), /^city-at-night-[0-9a-f]{10}\.jpg$/);
  assert.equal(JSON.parse(readFileSync(`${a.media.path}.json`, "utf8")).license, "CC BY 2.0");
  assert.deepEqual(readdirSync(assetsDir(p.id)).length, 2); // no temporary files remain
  await assert.rejects(fetchStock(p.id, "openverse:made-up"), /Search again/);
});
test("the smallest version that fills the frame is downloaded", () => {
  const v = (width: number, height: number, bytes?: number) => ({ url: `${width}`, width, height, ...(bytes && { bytes }) });
  const all = [v(640, 360), v(1920, 1080), v(3840, 2160), v(7680, 4320, 9e9)];
  assert.deepEqual(chooseVariants(all, { width: 1920, height: 1080 }).map((x) => x.width), [1920, 3840, 640]);
  assert.equal(chooseVariants(all, { width: 1080, height: 1920 })[0]!.width, 3840);
});
test("fetchUrl: direct link, range, page video, page picture", async () => {
  const p = await store.createProject("links");
  const whole = await fetchUrl(p.id, `${base}/clip.mp4`), part = await fetchUrl(p.id, `${base}/clip.mp4`, { start: 1, end: 2 });
  assert.deepEqual([whole.media.duration, whole.license.license, whole.media.attribution?.license], [3, "unknown", "unknown"]);
  assert.ok(Math.abs(part.media.duration - 1) < 0.15 && part.media.id !== whole.media.id);
  const video = await fetchUrl(p.id, `${base}/video-page`), picture = await fetchUrl(p.id, `${base}/image-page`);
  assert.deepEqual([video.media.kind, video.license.title, picture.media.kind, picture.media.height], ["video", "A & B", "image", 1920]);
  assert.match(picture.warnings[0]!, /main picture/);
  await assert.rejects(fetchUrl(p.id, `${base}/nothing`), /does not offer/);
  await assert.rejects(fetchUrl(p.id, `${base}/evil-page`), /does not offer/);
  await assert.rejects(fetchUrl(p.id, `${base}/clip.mp4`, { start: 5, end: 2 }), /end must be after/);
  for (const u of ["file:///etc/passwd", "ftp://x.test/a.mp4", "http://localhost/a.mp4", "http://[::1]/a.mp4", "--exec=x"]) await assert.rejects(fetchUrl(p.id, u), /Only http|private or local|not a web address/, u);
  assert.ok(!readdirSync(assetsDir(p.id)).some((f) => f.startsWith(".")));
});
test("yt-dlp gets a locked-down command", () => {
  const a = siteArgs("https://youtu.be/x", "/tmp/d", "http://127.0.0.1:1", { start: 5, end: 9 });
  assert.deepEqual(a.slice(-2), ["--", "https://youtu.be/x"]);
  for (const f of ["--ignore-config", "--no-cookies", "--no-cookies-from-browser", "--no-plugin-dirs"]) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf("--use-extractors") + 1], "default,-generic");
  assert.equal(a[a.indexOf("--proxy") + 1], "http://127.0.0.1:1");
});
const ytdlp = spawnSync("yt-dlp", ["--version"]).status === 0;
test("yt-dlp cannot get round the address check", { skip: !ytdlp && "yt-dlp is not installed" }, async () => {
  const p = await store.createProject("site");
  let asked = 0;
  hooks.resolve = async () => (++asked === 1 ? ["93.184.216.34"] : ["10.0.0.1"]); // public when first checked, private when yt-dlp connects
  await assert.rejects(fetchUrl(p.id, "https://www.youtube.com/watch?v=aqz-KE-bpKQ"), /Refused: the site led to "[\w.]*youtube/);
  assert.ok(asked > 1);
});
test("page media is read from the page's own tags", () => {
  assert.deepEqual(declaredMedia(`<META NAME=twitter:image CONTENT=/a.png><meta property="og:image" content="javascript:alert(1)">`, "https://a.test/b/").images, ["https://a.test/a.png"]);
});
test("credits cover only media in the edit, split by what each needs", async () => {
  const p = await store.createProject("credits");
  const { results } = await searchStock({ query: "city at night", kinds: ["image"], orientation: "portrait" });
  const by = await fetchStock(p.id, results.find((r) => r.id === "o1")!), unused = await fetchStock(p.id, results.find((r) => r.id === "o3")!), link = await fetchUrl(p.id, `${base}/clip.mp4`);
  const t = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: [{ id: "a", mediaId: link.media.id, in: 0, out: 2 }], overlays: [{ id: "b", type: "media", mediaId: by.media.id, at: { t: 0 }, duration: 1 }] });
  const c = await credits(p.id, t);
  assert.equal(c.text, `"City at night" by maker o1, openverse (https://flickr.test/o1), CC BY 2.0 (https://creativecommons.org/licenses/by/2.0/), edited`);
  assert.deepEqual([c.unlicensed.map((x) => x.mediaId), c.required.length, c.text.includes(unused.media.id)], [[link.media.id], 1, false]);
});
test("a full-size file that Wikimedia refuses is tried twice, then its ready-made size is used", async () => {
  hooks.json = (url) => url.pathname.endsWith("page") ? { pages: [{ title: "File:Old barn.jpg" }] } : { query: { pages: [commons("Old barn.jpg", 1800, 1012, { url: `${base}/full.jpg` })] } };
  const p = await store.createProject("barn"), { results } = await searchStock({ query: "old barn", kinds: ["image"], sources: ["wikimedia"] });
  served = [];
  const got = await fetchStock(p.id, results[0]!.ref, { target: { width: 1920, height: 1080 } });
  assert.deepEqual(served, ["/full.jpg", "/full.jpg", "/thumb/1280px-wide.jpg"]); assert.match(got.warnings.join(), /^$|Only 1280/);
  // A ready-made size that nearly fills the frame is preferred to the full file.
  const v = (width: number, url: string) => ({ url, width, height: Math.round(width * 0.55) });
  assert.deepEqual(chooseVariants([v(2000, "https://u.test/a.jpg"), v(1920, "https://u.test/thumb/1920px-a.jpg")], { width: 1920, height: 1080 }).map((x) => x.width), [1920, 2000]);
});
