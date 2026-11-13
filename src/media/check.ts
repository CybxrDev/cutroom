/** Live check against the real services. Run by hand: node src/media/check.ts [folder]. Uses about two of the ten Openverse searches allowed per day. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
const dir = resolve(process.argv[2] ?? "media-check");
process.env.CUTROOM_HOME = dir;
const store = await import("../core/store.ts");
const { credits, fetchStock, fetchUrl, previewSheet, searchStock } = await import("./index.ts");
const { Timeline } = await import("../core/schema.ts");
type Search = Parameters<typeof searchStock>[0];
let failed = 0;
const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
  const t = Date.now();
  try { const r = await fn(); console.log(`ok   ${name} ${((Date.now() - t) / 1000).toFixed(1)}s`); return r; } catch (e) { failed++; console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`); return undefined; }
};
const find = (o: Search) => step(`search ${JSON.stringify(o)}`, async () => {
  const r = await searchStock(o);
  r.results.forEach((x, i) => console.log(`     ${i + 1} ${x.ref} | ${x.title} | ${x.width}x${x.height}${x.duration ? ` ${Math.round(x.duration)}s` : ""} | ${x.license}${x.fits ? "" : " | crop"}`));
  r.warnings.forEach((w) => console.log(`     ! ${w}`));
  if (!r.results.length) throw new Error("no results");
  const sheet = await previewSheet(r.results);
  console.log(`     sheet ${sheet.file}${sheet.missing.length ? ` missing ${sheet.missing.join()}` : ""}`);
  return r.results;
});
const p = (await store.listProjects())[0] ?? await store.createProject("Media check");
const images = await find({ query: "city at night", kinds: ["image"], orientation: "portrait", limit: 12 });
const videos = await find({ query: "typing on keyboard", kinds: ["video"], limit: 8 });
const memes = await find({ query: "confused reaction meme", kinds: ["meme"], limit: 8 });
const got = [
  images && await step("fetch image", () => fetchStock(p.id, images[0]!, { target: { width: 1080, height: 1920 } })),
  videos && await step("fetch video", () => fetchStock(p.id, videos[0]!)),
  memes && await step("fetch meme", () => fetchStock(p.id, memes[0]!)),
  await step("fetch page", () => fetchUrl(p.id, "https://www.nasa.gov/image-article/earthrise-3/")),
  await step("fetch 4s of a video site", () => fetchUrl(p.id, "https://www.youtube.com/watch?v=aqz-KE-bpKQ", { start: 60, end: 64 })),
].filter((x) => !!x);
for (const g of got) {
  console.log(`     ${g.media.id} ${g.media.kind} ${g.media.width}x${g.media.height} ${g.media.duration.toFixed(1)}s | ${g.license.source} | ${g.license.license} | ${g.media.name}${g.warnings.length ? ` | ! ${g.warnings.join(" ")}` : ""}`);
  if (!existsSync(`${g.media.path}.json`)) { failed++; console.log("FAIL no licence file"); }
}
await step("private address refused", async () => { await fetchUrl(p.id, "http://localtest.me/x.png").then(() => { throw new Error("it was fetched"); }, (e: Error) => { if (!/private or local/.test(e.message)) throw e; }); });
const c = await credits(p.id, Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main: got.map((g, i) => ({ id: `c${i}`, mediaId: g.media.id, in: 0, out: 1 })) }));
console.log(`credits required:\n${c.text}\nunlicensed: ${c.unlicensed.map((x) => x.text).join("\n            ")}\n${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exitCode = failed ? 1 : 0;
