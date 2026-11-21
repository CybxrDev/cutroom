/**
 * Drives the real app in Chromium and prints one line per check.
 *   node src/studio/walkthrough.ts [--out <folder for screenshots>] [--footage <folder with talking-raw.mp4, devlog.mp4, talking-retakes.mp4>]
 * With --footage it also checks a 12 minute edit. With --app <folder> it uses an app built there and leaves the served one alone.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";

const { values: args } = parseArgs({ options: { out: { type: "string" }, app: { type: "string" }, footage: { type: "string" } } });
const temp = await mkdtemp(join(tmpdir(), "cutroom-walk-"));
process.env.CUTROOM_HOME = join(temp, "home");
const { makeFixture, addLongEdit } = await import("./fixture.ts");
const { startStudio } = await import("./server.ts");
const { getNotes } = await import("../core/store.ts");
const { enqueue } = await import("../core/jobs.ts");

let failed = 0;
const began = Date.now();
const check = async (name: string, f: () => Promise<unknown>) => {
  const t = Date.now();
  try { const said = await f(); console.log(`PASS ${name}${typeof said === "string" ? ` (${said})` : ""} ${Date.now() - t}ms`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${(e instanceof Error ? e.message : String(e)).split("\n").slice(0, 4).join(" | ")}`); }
};
const want = (ok: unknown, what: string) => { if (!ok) throw new Error(what); };
const near = (a: number, b: number, by: number, what: string) => want(Math.abs(a - b) <= by, `${what}: ${a} is not within ${by} of ${b}`);

const file = (name: string) => { const f = args.footage && join(args.footage, name); return f && existsSync(f) ? f : undefined; };
const fx = await makeFixture({ talk: file("talking-raw.mp4"), wide: file("devlog.mp4") });
const { projectId, outputId } = fx.short;
let studio = await startStudio({ appDir: args.app, port: 0 });
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: studio.url });
const page: Page = await context.newPage();
page.setDefaultTimeout(8000);
const complaints: string[] = [];
page.on("console", (m) => { if (m.type() === "error") complaints.push(m.text()); });
page.on("pageerror", (e) => complaints.push(e.message));
if (args.out) await mkdir(args.out, { recursive: true });
const shot = async (name: string) => { if (args.out) await page.screenshot({ path: join(args.out, `${name}.png`) }); };

const input = page.getByRole("textbox", { name: "What should change?" });
const lead = page.locator(".region-layer").locator("xpath=preceding-sibling::video");
const notes = (n = 2) => getNotes(projectId, outputId, n);
const note = async (text: string, n = 2) => { for (let i = 0; i < 40; i++) { const x = (await notes(n)).find((y) => y.text === text); if (x) return x; await page.waitForTimeout(50); } throw new Error(`"${text}" was not saved`); };
const settled = () => page.waitForFunction(() => [...document.querySelectorAll("video")].every((v) => !v.seeking && v.readyState >= 2));
const clockText = async () => { const [m, s] = (await page.locator(".clock b").innerText()).split(":"); return Number(m) * 60 + Number(s); };
const lane = async (t: number) => { const b = (await page.locator(".lane-words").boundingBox())!; return { x: b.x + 12 + t * (b.width - 24) / 20, y: b.y + 9 }; };
const dragTo = async (a: { x: number; y: number }, b: { x: number; y: number }) => { await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2); await page.mouse.move(b.x, b.y, { steps: 3 }); await page.mouse.up(); };
const press = async (...keys: string[]) => { for (const k of keys) await page.keyboard.press(k); };

await check("opens the newest version with its first frame ready", async () => {
  await page.goto(studio.link({ projectId, outputId }));
  await page.getByRole("heading", { name: "v2", level: 1 }).waitFor(); await settled();
  await page.waitForFunction(() => document.querySelectorAll(".film").length > 5);
  await shot("1440-start");
});
await check("arrow keys move exactly one frame", async () => {
  await press("Home", "ArrowRight", "ArrowRight", "ArrowRight"); await settled();
  const t = await lead.evaluate((v: HTMLVideoElement) => v.currentTime);
  near(t * 30, 3.5, 0.2, "frame"); await press("Shift+ArrowRight"); near(await clockText(), 1.1, 0.02, "clock");
});
await check("keyboard: point note while playing, then playback resumes", async () => {
  await press("Space"); await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => v.currentTime > 2));
  const t0 = Date.now(); await press("n"); await page.keyboard.type("Punch in here"); await press("Enter");
  const saved = await note("Punch in here"), took = Date.now() - t0;
  want(saved.start > 1.9 && saved.start < 4 && saved.end === undefined, `odd time ${JSON.stringify(saved)}`);
  await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => !v.paused));
  await press("k"); await page.locator(".pin", { hasText: "1" }).waitFor();
  return `key to file ${took}ms`;
});
await check("mouse: point note", async () => {
  const p = await lane(6); await page.mouse.click(p.x, p.y); near(await clockText(), 6, 0.06, "seek");
  await input.click(); await page.keyboard.type("Logo looks blurry"); await page.getByRole("button", { name: "Add note" }).click();
  near((await note("Logo looks blurry")).start, 6, 0.06, "start");
});
await check("mouse: range note by dragging the timeline", async () => {
  await dragTo(await lane(10), await lane(13)); await page.keyboard.type("Too slow, tighten this");
  await shot("1440-range"); await press("Enter");
  const n = await note("Too slow, tighten this"); near(n.start, 10, 0.08, "start"); near(n.end!, 13, 0.08, "end");
});
await check("keyboard: range note with brackets", async () => {
  await press("Home", "Shift+ArrowRight", "[", "Shift+ArrowRight", "Shift+ArrowRight", "]"); await page.keyboard.type("Lower the music"); await press("Enter");
  const n = await note("Lower the music"); near(n.start, 1, 0.001, "start"); near(n.end!, 3, 0.001, "end");
});
await check("mouse: region note by dragging on the video", async () => {
  const p = await lane(15); await page.mouse.click(p.x, p.y);
  const b = (await page.locator(".region-layer").boundingBox())!, at = (x: number, y: number) => ({ x: b.x + b.width * x, y: b.y + b.height * y });
  await dragTo(at(0.2, 0.1), at(0.8, 0.3)); await page.keyboard.type("Caption covers the title"); await shot("1440-region"); await press("Enter");
  const n = await note("Caption covers the title"); near(n.start, 15, 0.06, "start"); near(n.rect!.x, 0.2, 0.02, "x"); near(n.rect!.w, 0.6, 0.02, "w"); near(n.rect!.h, 0.2, 0.02, "h");
  await page.locator(".region-note").waitFor();
});
await check("keyboard: region note", async () => {
  await press("End", "r"); await page.locator(".region.draft:focus").waitFor();
  await press("ArrowLeft", "ArrowLeft", "Shift+ArrowDown", "Enter"); await page.keyboard.type("Remove this sticker"); await press("Enter");
  const n = await note("Remove this sticker"); near(n.rect!.x, 0.26, 0.001, "x"); near(n.rect!.h, 0.22, 0.001, "h");
});
await check("transcript: click seeks, drag and keys note words", async () => {
  await press("t"); const word = (i: number) => page.locator(`.transcript [data-i="${i}"]`);
  await word(10).click(); const t = await clockText(); want(t > 2, "click did not seek");
  const [a, b] = [(await word(14).boundingBox())!, (await word(17).boundingBox())!];
  await dragTo({ x: a.x + 4, y: a.y + 8 }, { x: b.x + 4, y: b.y + 8 }); await shot("1440-transcript"); await page.keyboard.type("Say this louder"); await press("Enter");
  want((await note("Say this louder")).end! > (await note("Say this louder")).start + 0.5, "no range");
  await press("t"); await page.locator(".transcript").focus(); await press("ArrowRight", "Shift+ArrowRight", "Enter"); await page.keyboard.type("Swap this take"); await press("Enter");
  want((await note("Swap this take")).end, "keyboard selection gave no range");
});
await check("edits by mouse and by keyboard, and the change survives a reload", async () => {
  const card = page.locator(".note", { hasText: "Logo looks blurry" });
  await card.getByRole("button", { name: "Edit" }).click(); await input.fill("Logo is blurry, use the PNG"); await page.getByRole("button", { name: "Save" }).click(); await note("Logo is blurry, use the PNG");
  await press("e"); await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA"); await press("End"); await page.keyboard.type(" file"); await press("Enter"); await note("Logo is blurry, use the PNG file");
  await page.reload(); await page.locator(".note", { hasText: "use the PNG file" }).waitFor();
  want((await notes()).filter((n) => n.text.startsWith("Logo")).length === 1, "editing made a copy");
});
await check("delete and undo", async () => {
  await page.locator(".note", { hasText: "Lower the music" }).locator(".note-main").click(); await press("Delete");
  await page.getByText("Note deleted").waitFor(); want(!(await notes()).some((n) => n.text === "Lower the music"), "still on disk");
  await press("Meta+z"); await note("Lower the music");
});
await check("a failed save keeps the words, and typing on at once loses nothing", async () => {
  await page.route("**/notes", (r) => r.request().method() === "POST" ? r.abort() : r.continue());
  await press("n"); await page.keyboard.type("Do not lose me"); await press("Enter"); await page.getByText("Not saved.").waitFor(); want(await input.inputValue() === "Do not lose me", "text lost");
  await page.unroute("**/notes"); complaints.length = 0;
  await input.focus(); await press("Enter", "ArrowRight", "n"); await page.keyboard.type("Right after"); await press("Enter"); await note("Do not lose me"); await note("Right after");
});
await check("an unfinished note survives a reload and a version switch", async () => {
  await press("n"); await page.keyboard.type("Half a thou"); await page.reload(); await input.waitFor(); want(await input.inputValue() === "Half a thou", "lost on reload");
  await page.locator(".versions button", { hasText: "v1" }).click(); await page.getByRole("heading", { name: "v1", level: 1 }).waitFor(); want(await input.inputValue() === "", "draft leaked to v1");
  await page.locator(".versions button", { hasText: "v2" }).click(); await page.getByRole("heading", { name: "v2", level: 1 }).waitFor(); want(await input.inputValue() === "Half a thou", "lost on switch");
  await input.focus(); await press("Escape");
});
await check("shows the reply and what each note became, and reopens one", async () => {
  await page.getByRole("heading", { name: "Changed in v2" }).waitFor(); await page.getByText("Removed the two seconds before").waitFor();
  await page.locator(".note", { hasText: "This pause drags" }).getByRole("button", { name: "Reopen" }).click();
  await page.locator(".note-group", { hasText: "Still open from earlier versions" }).getByText("This pause drags").waitFor();
  const n = (await notes(1)).find((x) => x.id === "n2")!; want(n.status === "open" && n.addressedIn === undefined && n.reply, JSON.stringify(n));
});
await check("compares versions on the same moment while playing", async () => {
  await page.locator(".note", { hasText: "Cut the um" }).getByRole("button", { name: "Before and after" }).click();
  await page.locator(".frame.second video").waitFor(); await press("Home"); await settled();
  const both = () => page.evaluate(() => { const [b, a] = document.querySelectorAll("video"); return [b!.currentTime, a!.currentTime, Number(b!.muted), Number(a!.muted)] as number[]; });
  const [old, now, oldMuted, nowMuted] = await both(); near(old! - now!, 1, 0.04, "start offset"); want(oldMuted === 1 && nowMuted === 0, "both audible");
  await press("Space"); await page.waitForTimeout(1500);
  const drift = []; for (let i = 0; i < 6; i++) { const [x, y] = await both(); drift.push(Math.abs(x! - y! - 1)); await page.waitForTimeout(120); }
  await shot("1440-compare");
  // Past the cut that v2 shortened by two more seconds.
  await press("k"); const p = await lane(12); await page.mouse.click(p.x, p.y); await settled(); const [x, y] = await both(); near(x! - y!, 3, 0.04, "offset after the cut");
  await page.getByLabel("Match").selectOption("time"); await settled(); const [c, d] = await both(); near(c!, d!, 0.04, "same time");
  await page.getByLabel("Match").selectOption("moment"); await press("Escape"); want(await page.locator("video").count() === 1, "compare did not close");
  want(Math.max(...drift) < 0.15, `drift ${drift.map((q) => q.toFixed(3))}`); return `worst drift ${(Math.max(...drift) * 1000).toFixed(0)}ms`;
});
await check("copies a prompt with every open note", async () => {
  await page.getByRole("button", { name: "Copy prompt for my agent" }).click(); await page.getByText("Copied.").waitFor();
  const text = await page.evaluate(() => navigator.clipboard.readText()), open = (await notes(1)).concat(await notes(2)).filter((n) => n.status === "open");
  want(open.length > 5 && open.every((n) => text.includes(n.text) && text.includes(n.id)), "a note is missing");
});
await check("J, K and L", async () => {
  await press("Home", "l"); await page.waitForTimeout(500); await press("l"); await page.locator(".rate", { hasText: /^2×$/ }).waitFor(); await page.waitForTimeout(600); await press("j");
  await page.locator(".rate", { hasText: /^-1×$/ }).waitFor(); const a = await clockText(); await page.waitForTimeout(700); const b = await clockText(); await press("k"); want(b < a - 0.3, `did not go back: ${a} to ${b}`);
  const c = await clockText(); await page.waitForTimeout(200); want(await clockText() === c, "K did not stop");
});
await check("a new version appears live without taking over", async () => {
  await input.click(); await page.keyboard.type("Still typing");
  await fx.addVersion(true); await page.getByText("v3 is ready").waitFor();
  want(await input.inputValue() === "Still typing" && await input.evaluate((e) => e === document.activeElement), "typing was interrupted");
  await shot("1440-arrival"); await input.fill(""); await press("Escape");
  await page.getByRole("button", { name: "Watch it" }).click(); await page.getByRole("heading", { name: "v3", level: 1 }).waitFor(); await settled();
  want((await page.locator(".clip").first().getAttribute("title"))!.includes("0:05.50"), "old timeline shown");
});
await check("a version without a render explains itself and hides the render action", async () => {
  await page.locator(".output-head", { hasText: "Square teaser" }).click(); await page.getByText("v1 is not rendered yet").waitFor();
  want(await page.getByRole("button", { name: /Render/ }).count() === 0, "render offered without a callback"); await shot("1440-unrendered");
  await dragTo(await lane(5), await lane(9)); await page.keyboard.type("x"); await input.fill(""); await press("Escape");
});

// Layout. Everything below leaves the layout and speed as it found them.
const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
const open = async (at: Parameters<typeof studio.link>[0]) => { await page.goto("about:blank"); await page.goto(studio.link(at)); await page.locator(".region-layer").waitFor(); await settled(); };
const drag = async (part: string, dx: number, dy: number) => { const b = await box(`.split-${part}`), at = { x: b.x + b.width / 2, y: b.y + b.height / 2 }; await dragTo(at, { x: at.x + dx, y: at.y + dy }); };
const speedOver = async (ms: number) => { const read = () => page.evaluate(() => { const v = [...document.querySelectorAll("video")].at(-1)!; return [v.currentTime, performance.now() / 1000] as const; }); const [a, s] = await read(); await page.waitForTimeout(ms); const [b, e] = await read(); return (b - a) / (e - s); };
await check("plays at half and double speed, by menu and keys, and remembers it", async () => {
  await open({ projectId, outputId, version: 2, t: 0 });
  await page.getByLabel("Playback speed").selectOption("2"); await press("Space"); await page.waitForTimeout(600); const fast = await speedOver(2000); await press("k");
  await press("Home"); for (let i = 0; i < 5; i++) await press("Shift+<"); await press("Space"); await page.waitForTimeout(400); const slow = await speedOver(1500);
  await press("Shift+>"); near(await lead.evaluate((v: HTMLVideoElement) => v.playbackRate), 0.75, 0.001, "changed while playing"); await press("k");
  want(await lead.evaluate((v: HTMLVideoElement) => v.preservesPitch), "pitch is not kept");
  near(fast, 2, 0.12, "double"); near(slow, 0.5, 0.05, "half");
  await page.reload(); await settled(); want(await page.getByLabel("Playback speed").inputValue() === "0.75", "forgotten on reload"); return `measured ${fast.toFixed(2)}x and ${slow.toFixed(2)}x`;
});
await check("double speed stays together when comparing", async () => {
  await page.getByLabel("Playback speed").selectOption("2"); await page.getByLabel("Compare with").selectOption("1"); await page.locator(".frame.second video").waitFor(); await press("Home"); await settled(); await press("Space"); await page.waitForTimeout(1000);
  const drift: number[] = []; for (let i = 0; i < 20; i++) { drift.push(await page.evaluate(() => { const [b, a] = document.querySelectorAll("video"); return Math.abs(b!.currentTime - a!.currentTime - 1); })); await page.waitForTimeout(60); }
  const speed = await speedOver(1000); await press("k", "Escape"); await page.getByLabel("Playback speed").selectOption("1");
  want(Math.max(...drift) < 0.2, `drift ${drift.map((q) => q.toFixed(2))}`); near(speed, 2, 0.15, "speed"); return `worst drift ${(Math.max(...drift) * 1000).toFixed(0)}ms`;
});
await check("edges drag, stop at their limits, remember, and reset on double-click", async () => {
  await page.setViewportSize({ width: 1440, height: 900 }); await open({ projectId, outputId, version: 2, t: 7 });
  const was = { rail: await box(".rail"), panel: await box(".panel"), timeline: await box(".timeline") }, clip = (await box(".lane-clips")).height;
  await shot("layout-default");
  await drag("rail", 60, 0); near((await box(".rail")).width, was.rail.width + 60, 2, "rail"); await drag("panel", -120, 0); near((await box(".panel")).width, was.panel.width + 120, 2, "panel");
  await drag("timeline", 0, -200); near((await box(".timeline")).height, was.timeline.height + 200, 2, "timeline");
  want((await box(".lane-clips")).height > clip * 1.8, "pictures did not grow"); await page.locator(".lane-wave img").waitFor(); await page.waitForFunction(() => document.querySelector<HTMLImageElement>(".lane-wave img")!.naturalWidth > 0);
  want(await page.locator(".pin span").count() > 3, "notes do not show their words"); await shot("layout-large-timeline");
  await page.reload(); await settled(); near((await box(".timeline")).height, was.timeline.height + 200, 2, "remembered");
  await drag("timeline", 0, -900); want((await box(".stage")).height >= 119, "video squeezed away"); await shot("layout-largest-timeline");
  await drag("rail", 900, 0); await drag("panel", -900, 0); want((await box(".centre")).width > 400, "centre squeezed away");
  for (const p of ["rail", "panel", "timeline"] as const) { const b = await box(`.split-${p}`); await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2); }
  near((await box(".rail")).width, was.rail.width, 1, "rail reset"); near((await box(".panel")).width, was.panel.width, 1, "panel reset"); near((await box(".timeline")).height, was.timeline.height, 1, "timeline reset");
});
await check("edges and areas by keyboard, and by dragging shut", async () => {
  const was = (await box(".timeline")).height; await page.locator(".split-timeline").focus(); await press("ArrowUp", "ArrowUp", "Shift+ArrowUp"); near((await box(".timeline")).height, was + 96, 2, "arrows");
  want(Number(await page.locator(".split-timeline").getAttribute("aria-valuenow")) > was, "value not told"); await press("Enter"); await page.locator(".timeline").waitFor({ state: "detached" }); await press("Enter"); near((await box(".timeline")).height, was + 96, 2, "came back smaller");
  await drag("timeline", 0, 500); await page.locator(".timeline").waitFor({ state: "detached" }); await drag("timeline", 0, -180); near((await box(".timeline")).height, 180, 8, "pulled open");
  await page.locator(".split-timeline").dblclick(); await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  const wide = (await box(".centre")).width; await press("1", "3"); near((await box(".centre")).width, 1440, 1, "both sides hidden"); want(wide < 1000, "odd start"); await shot("layout-no-sides"); await press("1", "3"); near((await box(".centre")).width, wide, 1, "both back");
});
const barHidden = () => page.waitForFunction(() => getComputedStyle(document.querySelector(".video-bar")!).opacity === "0");
const barShown = () => page.waitForFunction(() => getComputedStyle(document.querySelector(".video-bar")!).opacity === "1");
await check("without the timeline, controls lie on the video", async () => {
  await page.getByRole("button", { name: "Hide the timeline" }).click(); await page.locator(".video-bar").waitFor(); want(await page.locator(".transport").count() === 0, "two sets of controls");
  await page.getByRole("button", { name: "Hide the notes" }).click();
  const p = await box(".progress"); await page.mouse.move(p.x + p.width * 0.51, p.y + 9); await page.locator(".bubble").getByText("0:10.").waitFor(); await page.waitForTimeout(200); await shot("bar-bubble");
  await page.mouse.click(p.x + p.width * 0.25, p.y + 9); near(await clockText(), 5, 0.1, "seek"); await dragTo({ x: p.x + p.width * 0.25, y: p.y + 9 }, { x: p.x + p.width * 0.4, y: p.y + 9 }); near(await clockText(), 8, 0.1, "drag");
  await page.locator(".progress-mark[aria-label*='Too slow']").click(); await page.locator(".bar-note").waitFor();
  await press("Space"); await page.mouse.move(700, 300); await barHidden(); await shot("bar-asleep"); await page.mouse.move(705, 310); await barShown(); await barHidden();
  await page.getByRole("button", { name: "Pause", exact: true }).focus(); await barShown(); await page.waitForTimeout(3000); await barShown(); await press("Enter"); want(await page.evaluate(() => [...document.querySelectorAll("video")].every((v) => v.paused)), "button did not pause");
  await page.reload(); await page.locator(".video-bar").waitFor(); want(await page.locator(".timeline").count() === 0 && !await page.locator(".panel").isVisible(), "not remembered");
  await settled(); await shot("bar-1440-tall"); await open({ ...fx.wide, version: 1, t: 10 }); await page.waitForTimeout(200); await shot("bar-1440-wide");
});
await check("fullscreen: keys, controls and a note", async () => {
  for (const [name, at] of [["wide", { ...fx.wide, version: 1, t: 10 }], ["tall", { projectId, outputId, version: 2, t: 9 }]] as const) {
    await open(at); await page.evaluate(() => (document.activeElement as HTMLElement).blur()); await press("f"); await page.waitForFunction(() => !!document.fullscreenElement);
    await page.waitForFunction(() => Math.abs(document.querySelector(".stage")!.clientHeight - innerHeight) < 2); await page.waitForTimeout(200); await shot(`full-${name}`);
    const v = await box(".region-layer"), size = page.viewportSize()!; want(v.height > size.height - 3 || v.width > size.width - 3, `video does not fill: ${JSON.stringify(v)}`);
    await press("ArrowRight"); await press("Space"); await page.waitForTimeout(500); await press("n"); await page.keyboard.type(`From fullscreen, ${name}`); await page.waitForTimeout(100); await shot(`full-${name}-note`);
    const c = await box(".composer"); want(c.y + c.height < size.height && c.x >= 0 && c.x + c.width <= size.width && await input.evaluate((e) => e === document.activeElement), "note field is not there"); if (name === "tall") want(c.x > v.x + v.width, "note covers an upright video");
    await press("Enter"); await page.waitForFunction(() => [...document.querySelectorAll("video")].some((x) => !x.paused)); await press("k");
    let saved = false; for (let i = 0; i < 40 && !saved; i++) { saved = (await getNotes(at.projectId, at.outputId, at.version)).some((n) => n.text === `From fullscreen, ${name}`); if (!saved) await page.waitForTimeout(50); } want(saved, "not saved");
    await press("n"); await page.keyboard.type("no"); await press("Escape"); want(await page.evaluate(() => !!document.querySelector(".is-full")), "Escape left fullscreen instead of the note");
    await press("Escape"); await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector(".is-full"));
  }
  await page.locator(".region-layer").dblclick({ position: { x: 60, y: 60 } }); await page.waitForFunction(() => !!document.fullscreenElement); await page.mouse.move(400, 400); await page.getByRole("button", { name: "Leave fullscreen" }).click(); await page.waitForFunction(() => !document.querySelector(".is-full"));
});
await check("small windows with every combination of areas", async () => {
  const bad: string[] = [];
  for (const [w, h] of [[1280, 720], [900, 700], [700, 800], [420, 860]] as const) {
    await page.setViewportSize({ width: w, height: h });
    for (const hidden of [[], ["timeline"], ["panel"], ["rail", "timeline", "panel"]]) for (const sizes of [{}, { rail: 400, panel: 560, timeline: 600 }]) {
      await page.evaluate((s) => localStorage.setItem("cutroom-layout", s), JSON.stringify({ sizes, hidden }));
      const wide = w === 1280 || w === 700, name = `fit-${w}-${hidden.length === 3 ? "none" : hidden[0] ?? "all"}${"rail" in sizes ? "-large" : ""}`;
      await open(wide ? { ...fx.wide, version: 1, t: 10 } : { projectId, outputId, version: 2, t: 9 }); await page.waitForTimeout(150); await shot(name);
      const o = await page.evaluate(() => ({ over: document.documentElement.scrollWidth - innerWidth, video: document.querySelector("video")!.getBoundingClientRect().height,
        cut: [...document.querySelectorAll<HTMLElement>(".centre button:not(.pin):not(.region):not(.progress-mark), .centre select, .topbar button, .topbar select")].filter((e) => e.offsetParent && (() => { const b = e.getBoundingClientRect(), c = (e.closest(".centre") ?? document.documentElement).getBoundingClientRect(); return b.right > c.right + 1 || b.left < c.left - 1; })()).map((e) => e.ariaLabel || e.innerText) }));
      if (o.over > 0 || o.cut.length || o.video < 100) bad.push(`${name} ${JSON.stringify(o)}`);
    }
  }
  await page.evaluate(() => localStorage.removeItem("cutroom-layout")); want(!bad.length, bad.join("; "));
});
for (const [w, h] of [[1440, 900], [1024, 768], [420, 860]] as const) await check(`fits ${w}px, vertical and wide`, async () => {
  await page.setViewportSize({ width: w, height: h });
  for (const [name, at] of [["tall", { projectId, outputId, version: 2, t: 15 }], ["wide", { ...fx.wide, version: 1, t: 10 }]] as const) {
    await page.goto("about:blank"); await page.goto(studio.link(at)); await page.locator(".region-layer").waitFor(); await settled(); await page.waitForFunction(() => document.querySelector(".film")); await page.waitForTimeout(250);
    await shot(`${w}-${name}`);
    const o = await page.evaluate(() => {
      const wide = document.documentElement.scrollWidth - innerWidth, v = document.querySelector("video")!.getBoundingClientRect(), s = document.querySelector(".stage")!.getBoundingClientRect();
      const cut = [...document.querySelectorAll<HTMLElement>("button:not(.pin):not(.region), select")].filter((e) => e.offsetParent && !e.closest(".rail") && (e.getBoundingClientRect().right > innerWidth + 1 || e.scrollWidth > e.clientWidth + 2)).map((e) => e.innerText);
      return { wide, out: v.width > s.width + 1 || v.height > s.height + 1, cut, h: v.height };
    });
    want(o.wide <= 0 && !o.out && !o.cut.length && o.h > 120, JSON.stringify(o));
  }
  if (w === 420) {
    await page.getByRole("button", { name: "Versions" }).click(); await page.waitForTimeout(100); await shot("420-versions"); await page.locator(".output-head", { hasText: "Tutorial trap" }).click(); await page.getByRole("heading", { name: "v3", level: 1 }).waitFor();
    await page.getByLabel("Compare with").selectOption("2"); await page.locator(".frame.second video").waitFor(); await settled(); await shot("420-compare");
    await page.evaluate(() => scrollTo(0, 9999)); await page.waitForTimeout(100); await shot("420-bottom");
  }
});
const long = file("talking-retakes.mp4");
if (long) await check("a 12 minute edit stays smooth", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const at = await addLongEdit(long, 720); await page.goto("about:blank"); await page.goto(studio.link(at)); await page.locator(".region-layer").waitFor(); await settled();
  await press("t");
  const s0 = Date.now(), pictures = await page.evaluate(async () => { const url = getComputedStyle(document.querySelector(".film")!).backgroundImage.slice(5, -2), i = new Image(); i.src = url; await i.decode(); return `${i.width}x${i.height}`; }), strip = Date.now() - s0;
  await page.waitForTimeout(200); await shot("1440-long");
  const scrub = async () => { const b = (await page.locator(".ruler").boundingBox())!; await page.mouse.move(b.x + 20, b.y + 10); await page.mouse.down(); for (let i = 0; i < 40; i++) await page.mouse.move(b.x + 20 + i * 18, b.y + 10); await page.mouse.up(); };
  const worst = async (f: () => Promise<unknown>) => {
    await page.evaluate(() => { const w = window as unknown as { gaps: number[]; go: boolean }; w.gaps = []; w.go = true; let last = performance.now(); const tick = (n: number) => { w.gaps.push(n - last); last = n; if (w.go) requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
    await f(); return page.evaluate(() => { const w = window as unknown as { gaps: number[]; go: boolean }; w.go = false; const g = w.gaps.slice(1).sort((a, b) => a - b); return Math.round(g[Math.floor(g.length * 0.95)]!); });
  };
  const s = await worst(scrub), z = await worst(async () => { await press("+", "+", "+", "+", "+", "+"); await scrub(); }), p = await worst(async () => { await press("Space"); await page.waitForTimeout(1500); await press("k"); });
  await shot("1440-long-zoomed");
  const t0 = Date.now(); await press("Home"); await page.waitForTimeout(20); await settled(); const seek = Date.now() - t0;
  const nodes = await page.locator(".timeline *").count();
  want(Math.max(s, z, p) < 60, `slow frames: scrub ${s}ms, zoomed ${z}ms, play ${p}ms`); return `95th percentile frame: scrub ${s}ms, zoomed ${z}ms, play ${p}ms; seek ${seek}ms; filmstrip ${pictures} after ${strip}ms; ${nodes} timeline nodes`;
});
await check("hits: H while playing, by button, moved by a frame, deleted", async () => {
  await page.setViewportSize({ width: 1440, height: 900 }); await open({ projectId, outputId, version: 2, t: 4 }); const mark = page.locator(".lane-hits .hit"), at = async (i = 0) => { const [, m, s] = /(\d+):([\d.]+)/.exec((await mark.nth(i).getAttribute("title"))!)!; return Number(m) * 60 + Number(s); };
  await press("Space"); await page.waitForTimeout(700); await press("h"); await mark.first().waitFor(); await page.waitForTimeout(600); await press("h"); await page.waitForFunction(() => document.querySelectorAll(".lane-hits .hit").length === 2);
  want(await page.evaluate(() => [...document.querySelectorAll("video")].some((v) => !v.paused)), "marking stopped the video"); await press("k"); await press("End", "Shift+ArrowLeft"); await page.getByRole("button", { name: "Hit", exact: true }).click(); await page.waitForFunction(() => document.querySelectorAll(".lane-hits .hit").length === 3);
  await mark.first().click(); const t = await at(); near(await clockText(), t, 0.04, "seek"); await press(".", ".", "."); await page.waitForFunction((x) => document.querySelector(".hit")!.getAttribute("title")!.indexOf(x) < 0, (await mark.first().getAttribute("title"))!.split(" at ")[1]!);
  for (let i = 0; i < 40 && Math.abs(await at() - t - 0.1) > 0.02; i++) await page.waitForTimeout(50); near(await at(), t + 0.1, 0.02, "three frames"); near(await clockText(), await at(), 0.04, "the picture follows");
  await mark.first().focus(); await press("ArrowLeft"); for (let i = 0; i < 40 && Math.abs(await at() - t - 0.067) > 0.02; i++) await page.waitForTimeout(50); near(await at(), t + 0.067, 0.02, "arrow key"); want(await mark.count() === 3, "moving made another mark");
  await page.getByRole("button", { name: "Strong" }).click(); await page.locator(".hit.is-strong").waitFor(); await settled(); await shot("1440-hits");
  await page.getByRole("button", { name: "Copy prompt for my agent" }).click(); await page.waitForTimeout(300); want(/I marked 3 hits/.test(await page.evaluate(() => navigator.clipboard.readText())), "not in the prompt");
  await press("Delete"); await page.waitForFunction(() => document.querySelectorAll(".lane-hits .hit").length === 2);
  await page.getByRole("button", { name: "Hide the timeline" }).click(); await page.locator(".progress-hit").first().click(); await page.locator(".hit-tools").waitFor(); await shot("bar-hits"); await page.reload(); await page.locator(".progress-hit").nth(1).waitFor();
  for (const w of [900, 420]) { await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(200); await shot(`${w}-hits`); await page.locator(".progress-hit").first().click(); const cut = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".centre button:not(.progress-mark):not(.progress-hit)")].filter((e) => e.offsetParent && e.getBoundingClientRect().right > innerWidth + 1).map((e) => e.ariaLabel || e.innerText)); want(!cut.length, `cut off at ${w}: ${cut}`); await shot(`${w}-hits`); }
  await page.evaluate(() => localStorage.removeItem("cutroom-layout")); await page.setViewportSize({ width: 1440, height: 900 }); await page.reload(); await page.locator(".region-layer").waitFor(); await settled();
});
await check("no errors in the browser console", async () => want(!complaints.length, complaints.slice(0, 3).join(" | ")));
await check("says when Studio stops, and reconnects", async () => {
  const { port } = studio; await studio.close(); await page.getByText("Studio has stopped").waitFor(); studio = await startStudio({ appDir: args.app, port });
  await page.getByText("Studio has stopped").waitFor({ state: "detached" });
});
await check("renders from the app when it can, showing progress and failure", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { port } = studio; await studio.close();
  let finish = () => {}, tries = 0;
  studio = await startStudio({ appDir: args.app, port, onRender: ({ version }) => enqueue("render", `v${version}`, async ({ report }) => {
    if (++tries === 1) throw new Error("No space left on disk");
    report(0.42, "Encoding"); await new Promise<void>((r) => { finish = r; }); await fx.renderTeaser();
  }) });
  await page.goto("about:blank"); await page.goto(studio.link({ projectId, outputId: "square-teaser" }));
  await page.getByRole("button", { name: "Render draft" }).click(); await page.getByText("No space left on disk").waitFor(); await shot("1440-render-failed");
  await page.getByRole("button", { name: "Render draft" }).click(); await page.locator("progress").waitFor(); await page.locator(".versions").getByText("Rendering 42%").waitFor(); await shot("1440-rendering");
  finish(); await page.locator(".region-layer").waitFor(); await settled();
});
await check("an empty folder explains the first step, and the first edit opens by itself", async () => {
  const { port } = studio; await studio.close(); const full = process.env.CUTROOM_HOME!;
  process.env.CUTROOM_HOME = join(temp, "empty"); studio = await startStudio({ appDir: args.app, port });
  await page.goto("about:blank"); await page.goto(studio.url); await page.getByText("Nothing to review yet").waitFor(); await shot("1440-empty");
  await cp(join(full, "projects", projectId), join(temp, "empty", "projects", projectId), { recursive: true });
  await page.locator(".timeline").waitFor();
});

await browser.close(); await studio.close(); await rm(temp, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL PASSED", `in ${Math.round((Date.now() - began) / 1000)}s`);
process.exit(failed ? 1 : 0);
