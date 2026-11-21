// Checks library items and draws contact sheets, through the same scene pages the renderer uses.
//
//   scripts/heavy.sh node scripts/gallery.ts check [ids] [--styles clean,hype] [--formats short,square,youtube] [--part 1/3]
//   scripts/heavy.sh node scripts/gallery.ts sheet <ids> [--styles ...] [--formats ...] [--text long] [--bg gameplay] [--times 0,.1,.5,2] [--props JSON] [--speech words] [--whole] [--captions upper] [--zoom 4]
//   scripts/heavy.sh node scripts/gallery.ts grid  [ids] [--formats ...]        every scene in every style, one held frame each
//
// check prints one line per scene and exits 1 on failure. sheet and grid write JPEGs to --out and print their paths. sheet has
// one row per scene and style, time running left to right. Footage from samples/youtube is used as background when present, test patterns otherwise.
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ffmpeg } from "../src/core/ffmpeg.ts";
import { REPO } from "../src/core/paths.ts";
import { captionBand, listLibrary, loadFormat, loadScene, loadStyle, resolveProps, sceneAsset, sceneFiles, sceneFormat, sceneInput, scenePage } from "../src/scenes/index.ts";
import { launch } from "../src/render/capture.ts";
import { sceneSounds } from "../src/render/sfx.ts";
import type { Media, Rect } from "../src/core/schema.ts";
import type { Scene } from "../src/scenes/index.ts";

const { positionals, values: opt } = parseArgs({ allowPositionals: true, options: { whole: { type: "boolean" }, captions: { type: "string" }, styles: { type: "string" }, formats: { type: "string" }, text: { type: "string", default: "default" }, bg: { type: "string" }, times: { type: "string" }, props: { type: "string" }, part: { type: "string" }, speech: { type: "string" }, zoom: { type: "string", default: "1" }, out: { type: "string" } } });
const [mode = "check", only] = positionals, list = (s?: string) => s?.split(",").filter(Boolean);
const OUT = opt.out ?? join(tmpdir(), "cutroom-gallery");
const ORIGIN = "http://scene.invalid", PAGES = 3;
await mkdir(OUT, { recursive: true });

// ---- What to put in the props

type Props = Record<string, unknown>;
const words = (text: string, emphasis = -1) => text.split(" ").map((w, i) => ({ text: w, start: i * .3, end: i * .3 + .28, emphasis: i === emphasis }));
const PHOTO = "photo";
const region = { x: .55, y: .3, w: .3, h: .12 };
/** Texts a general rule would get wrong, and extra cases worth checking. */
const CASES: Record<string, Record<string, Props>> = {
  "hook-blocks": { long: { text: "Nobody told me that shipping a tiny multiplayer game would cost me eleven months" }, first: { accent: "first-line", position: "bottom" } },
  "title-pop": { long: { title: "Nobody told me that shipping a tiny multiplayer game would take months", kicker: "A devlog about mistakes" } },
  "lower-third": { long: { name: "Alexandria Featherstonehaugh-Montgomery", role: "Lead gameplay programmer and occasional level designer" }, right: { side: "right" }, bare: { role: "" } },
  "chapter-card": { short: { number: "2", title: "Art" }, long: { number: "Day 128", title: "Rewriting the entire enemy pathfinding system from scratch", subtitle: "Which took four attempts, two of them in the wrong programming language" }, bare: { number: "", subtitle: "" } },
  "big-number": { short: { value: 3, label: "" }, long: { value: 1234567.89, decimals: 2, prefix: "$", suffix: " USD", label: "spent on servers before a single person had played the finished game" }, down: { value: 7, from: 100, suffix: "%", label: "of players finish it", position: "top" } },
  "list-build": { short: { title: "", items: ["Fun"] }, long: { title: "Everything that went wrong this month", items: ["The save system corrupted every file on Windows", "Two boss fights could not be finished", "Localization", "Our trailer music was copyrighted by somebody else", "Nobody understood the crafting menu"], marker: "cross" }, checks: { marker: "check", times: [.2, .9, 3], position: "bottom" } },
  "quote": { short: { text: "Wow.", author: "" }, long: { text: "I have played this for sixty hours and I still could not tell you what the crafting system is for, but the moment the whale swims under your boat at night is the best thing I have seen in any game this year.", author: "A very patient early access reviewer", source: "Store review, 63.4 hours on record" } },
  "compare": { short: { beforeText: "1", afterText: "2" }, long: { beforeLabel: "What the tutorial told me", afterLabel: "What actually happens in practice", beforeText: "Write clean reusable systems for everything", afterText: "Ship the ugly version, then fix what players notice" }, images: { beforeImage: PHOTO, afterImage: PHOTO }, "images only": { beforeImage: PHOTO, afterImage: PHOTO, beforeText: "", afterText: "" } },
  "code-snippet": { short: { code: "x = 1", highlight: [] }, long: { title: "src/systems/enemies/pathfinding_controller.gd", code: "func find_path(start: Vector2, goal: Vector2) -> Array:\n  var open_nodes = [start]\n  var came_from = {}\n  while open_nodes.size() > 0:\n    var current = open_nodes.pop_front()\n    # skip walls and anything already visited\n    if current.distance_to(goal) < 0.5:\n      return rebuild(came_from, current)\n  return []", highlight: [7, 8] }, terminal: { kind: "terminal", title: "zsh", code: "$ npm run build\nbuilt in 412ms\n$ ./deploy.sh --production\nerror: you are on the wrong branch", highlight: [4] } },
  "day-counter": { short: { value: 1, total: 0, note: "" }, long: { unit: "Attempt", value: 1284, total: 1500, note: "The enemies can finally see, hear and open doors, which was a mistake" }, last: { value: 7, total: 7, position: "bottom" } },
  "callout": { default: { ...region, label: "Right here" }, short: { ...region }, long: { ...region, x: .1, label: "This button does absolutely nothing" }, arrow: { ...region, shape: "arrow", label: "Look closely" }, box: { ...region, shape: "box", label: "The bug" }, spotlight: { ...region, shape: "spotlight", label: "Click this" }, corner: { x: 0, y: 0, w: .12, h: .08, shape: "arrow", label: "Up here" } },
  "meme-frame": { short: { top: "Me" }, long: { top: "Me explaining to my family that the small bug fix I started on Friday evening is why nobody has seen me since" }, classic: { look: "classic", top: "One does not simply", bottom: "fix one bug" }, "classic long": { look: "classic", top: "When the code works on the first try", bottom: "and you have no idea why it works" } },
  "screenshot-frame": { default: { image: PHOTO, address: "example.com/store", caption: "Top of the charts" }, short: { image: PHOTO }, long: { image: PHOTO, address: "example.com/a/very/long/path/to/an/article/that/keeps/going", caption: "The very first review said the thing everybody else was thinking" }, phone: { image: "tall", frame: "phone", caption: "Hour one" }, card: { image: PHOTO, frame: "card" } },
  "follow-prompt": { short: { handle: "@al", note: "" }, long: { handle: "@the_unreasonably_long_channel_name", note: "Weekly devlogs, postmortems and honest sales numbers", action: "Subscribe", done: "Subscribed", avatar: PHOTO } },
  "end-card": { short: { title: "Bye", action: "", handle: "", slots: 1 }, long: { title: "Next week the whole village burns down and it is entirely your fault", action: "Wishlist it now, it really helps small teams", handle: "@the_unreasonably_long_channel_name" } },
};
Object.assign(CASES, {
  "typing-shot": { message: { look: "message" }, "message long": { look: "message", text: "Can you send me the clips from last night, the ones where the whole team fell off the bridge?", result: "Sure, they are already in the shared folder, have a look at the third one first" }, prompt: { look: "prompt", camera: "turn" }, "prompt lines": { look: "prompt", text: "Make a trailer\nfast cuts, big titles", result: "" }, terminal: { look: "terminal", text: "npm run launch", result: "building 42 files\n✓ live in 3.1s" }, bare: { result: "", camera: "still" }, flat: { tilt: 0, speed: 45 }, steep: { tilt: 60, camera: "turn", look: "message" } },
  "character-scene": { walk: { action: "walk", set: "island", shot: "full" }, type: { action: "type", hold: "" }, fall: { action: "fall", shot: "full", set: "rooftop" }, extras: { extras: 6, shot: "wide", set: "classroom", hold: "phone", angle: "right" }, logo: { image: PHOTO, set: "studio", camera: "whip" }, over: { set: "none", shot: "close" }, skin: { skin: "skin", action: "celebrate", set: "machines" } },
  "dialogue-3d": { long: { lines: [{ who: "left", text: "I rewrote the entire networking layer over the weekend and nobody has complained yet", feel: "proud" }, { who: "right", text: "Nobody can log in" }, { who: "left", text: "Oh", feel: "shocked", do: "facepalm" }] }, nocuts: { cuts: "none", set: "classroom" }, skins: { leftSkin: "skin", right: "bit", set: "room" } },
  "react-card": { short: { text: "Wow", author: "" }, long: { title: "Tiny studio wins game of the year after eleven difficult years", text: "Critics called it unfinished, players called it home, and now it has outsold everything else this winter", author: "@the_daily_player", highlight: "outsold everything", reaction: "celebrate" }, picture: { text: "", author: "", image: PHOTO, reaction: "facepalm", set: "rooftop" }, fall: { reaction: "fall", set: "island" } },
  "object-spin": { named: { title: "First place", label: "after eleven months" }, long: { title: "The most expensive mistake of the year", label: "Which we made twice, in the same week, on a live server" }, logo: { image: PHOTO, set: "studio" }, sway: { object: "rocket", spin: "sway", set: "island", title: "Launch" }, over: { object: "coin", set: "none", spin: "full" } },
  "title-3d": { short: { title: "Go" }, long: { title: "Everything that went wrong with my multiplayer server", set: "studio" }, alone: { character: "", kicker: "Part 2", set: "machines" } },
  "world-tour": { bare: { stops: [], crowd: 0 }, long: { title: "Why every online game eventually gets hacked", subtitle: "And what the people who run them do about it", sign: "Made with 3D blocks", stops: [{ set: "grid", character: "guard", card: { author: "@someone", text: "I got banned for walking too smoothly" }, highlight: "walking too smoothly", do: "shrug" }, { set: "rooftop", character: "zoe", items: ["Position", "Speed", "Timing", "Reach"] }] }, picture: { image: PHOTO, stage: "studio" } },
} satisfies Record<string, Record<string, Props>>);
const CAPTIONS: Record<string, Props> = { default: { words: words("this changed the entire game", 3) }, short: { words: words("No.") }, long: { words: words("extraordinarily complicated", 1) }, "one long word": { words: words("Counterrevolutionaries", 0) }, "many words": { words: words("I am on my way to do it so", 5) }, top: { words: words("this is the best part", 3), position: "top" }, middle: { words: words("wait for it", 1), position: "middle" } };
/** Named sets of props. Scenes this file has never heard of get stretched and shortened versions of their own defaults. */
function cases(scene: Scene): Record<string, Props> {
  if (scene.props.words) return CAPTIONS;
  const text = (f: (s: string) => string) => Object.fromEntries(Object.entries(scene.props).filter(([, p]) => p.type === "text" && p.default).map(([k, p]) => [k, f(String(p.default))]));
  const LONG = "A considerably longer piece of text that somebody will certainly type here one day";
  return { default: {}, short: text(() => "Go"), long: text((s) => LONG.slice(0, Math.max(28, s.length * 3)).trim()), ...CASES[scene.id], ...scene.usesFace && !LARGE.test(scene.id) ? { [FACE_CASE]: {} } : {} };
}

// ---- Backgrounds

/** File, start, and where the face is in the wide picture: left, top, right, bottom. */
const CLIPS: Record<string, [string, number, [number, number, number, number]?]> = {
  studio: ["talking-short.mp4", 8, [.43, .2, .54, .5]], outdoor: ["talking-retakes.mp4", 400, [.36, .02, .56, .68]],
  gameplay: ["gameplay-parkour.mp4", 62], sky: ["gameplay-parkour.mp4", 200], devlog: ["devlog.mp4", 45],
};
const BG_FPS = 10, BG_SECONDS = 10;
/** Frames of footage cropped to a shape, ten a second. */
async function background(name: string, ratio: number): Promise<string[]> {
  const [file, start] = CLIPS[name] ?? ["", 0], source = join(REPO, "samples/youtube", file);
  const dir = join(OUT, "bg", `${name}-${ratio.toFixed(2)}`);
  if (!existsSync(join(dir, "001.jpg"))) {
    await mkdir(dir, { recursive: true });
    const plain: Record<string, string> = { white: "color=c=0xf6f6f6", black: "color=c=0x080808" };
    const input = file && existsSync(source) ? ["-ss", String(start), "-t", String(BG_SECONDS), "-i", source] : ["-f", "lavfi", "-i", `${plain[name] ?? "testsrc2"}${plain[name] ? ":" : "="}s=960x540:r=${BG_FPS}:d=${BG_SECONDS}`];
    await ffmpeg([...input, "-vf", `fps=${BG_FPS},crop='min(iw,ih*${ratio})':'min(ih,iw/${ratio})',scale='if(gt(${ratio},1),640,360)':-2`, "-q:v", "4", join(dir, "%03d.jpg")]);
  }
  return (await readdir(dir)).sort().map((f) => join(dir, f));
}
/** The face after a centred crop to the shape. */
function faceIn(name: string, ratio: number): Rect | null {
  const box = CLIPS[name]?.[2];
  if (!box || !existsSync(join(REPO, "samples/youtube", CLIPS[name]![0]))) return null;
  const w = Math.min(1, ratio / (16 / 9)), left = Math.max(0, (box[0] - (1 - w) / 2) / w), right = Math.min(1, (box[2] - (1 - w) / 2) / w);
  return { x: left, y: box[1], w: right - left, h: box[3] - box[1] };
}
/** Pictures for image props, made here so that nothing has to be committed. */
async function pictures(): Promise<Record<string, string>> {
  const made = { [PHOTO]: join(OUT, "photo.jpg"), tall: join(OUT, "tall.jpg"), skin: join(OUT, "skin.png") };
  if (!existsSync(made[PHOTO]!)) await ffmpeg(["-f", "lavfi", "-i", "gradients=s=1200x750:c0=0x2f6f8f:c1=0xe9c46a:x0=0:y0=0:x1=1200:y1=750,drawgrid=w=150:h=150:t=2:c=white@0.4", "-frames:v", "1", made[PHOTO]!]);
  if (!existsSync(made.tall!)) await ffmpeg(["-f", "lavfi", "-i", "gradients=s=600x1300:c0=0x264653:c1=0xe76f51:x0=0:y0=0:x1=600:y1=1300,drawgrid=w=600:h=130:t=3:c=white@0.5", "-frames:v", "1", made.tall!]);
  // A skin in the 64x64 layout: flat colours for each part, drawn here.
  if (!existsSync(made.skin)) await ffmpeg(["-f", "lavfi", "-i", "color=c=0x000000@0:s=64x64,format=rgba", "-vf", ["0:8:32:8:0xd9a27c", "8:0:16:8:0x5a3a22", "8:8:8:2:0x5a3a22", "10:12:2:1:0xffffff", "14:12:2:1:0xffffff", "11:12:1:1:0x3355aa", "14:12:1:1:0x3355aa", "24:8:8:8:0x5a3a22", "16:16:24:16:0x2f8f6f", "40:16:16:16:0x2f8f6f", "44:28:12:4:0xd9a27c", "40:28:4:4:0xd9a27c", "32:48:16:16:0x2f8f6f", "32:60:16:4:0xd9a27c", "0:16:16:16:0x3a3f66", "0:28:16:4:0x222222", "16:48:16:16:0x3a3f66", "16:60:16:4:0x222222"].map((b) => { const [x, y, w, h, c] = b.split(":"); return `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:c=${c}@1:t=fill:replace=1`; }).join(","), "-frames:v", "1", "-update", "1", made.skin]);
  return made;
}

// ---- Pages

const browser: Browser = await chromium.launch({ args: ["--force-color-profile=srgb", "--hide-scrollbars", "--host-resolver-rules=MAP * ~NOTFOUND"] });
/** 3D scenes are drawn as the renderer draws them, on the graphics chip. Started when the first one comes up. */
let chip: Promise<Browser> | undefined;
type Open = { page: Page; band: Rect | null;  duration: number; fps: number; width: number; height: number; warnings: string[]; errors: string[]; shoot(t: number, width: number): Promise<Buffer>; close(): Promise<void> };
async function open(scene: Scene, styleId: string, formatId: string, given: Props, face: Rect | null = null, more: { whole?: boolean; captions?: "lower" | "upper" } = {}): Promise<Open> {
  const style = await loadStyle(styleId), info = await loadFormat(formatId), pics = await pictures(), errors: string[] = [];
  const format = sceneFormat({ width: info.width, height: info.height, fps: info.fps }, info);
  const props = resolveProps(scene, given);
  const { images } = await sceneFiles(scene, props, (id) => ({ kind: "image", path: pics[id] ?? id }) as Media);
  const spoken = props.words as { end: number }[] | undefined, duration = spoken ? Math.round((spoken.at(-1)!.end + .3) * 30) / 30 : scene.duration;
  const band = scene.captions === "show" && !spoken ? captionBand(style, format, more.captions ?? "lower") : null, input = sceneInput(style, format, props, duration, { face, captions: band, ...(more.whole && { whole: true }), ...(scene.usesSpeech && { speech: opt.speech ? words(opt.speech) : [] }) }), html = await scenePage(scene, input);
  // Half size is plenty for a contact sheet, and what a draft uses.
  const context = await (scene.stage ? await (chip ??= launch(true)) : browser).newContext({ ...(scene.stage && { deviceScaleFactor: .5 }), viewport: { width: format.width, height: format.height }, serviceWorkers: "block" });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === "/scene/") return route.fulfill({ body: html, contentType: "text/html" });
    const asset = await sceneAsset(url.pathname, scene, style, images);
    if (!asset) errors.push(`missing file ${url.pathname}`);
    return asset ? route.fulfill({ body: asset.body, contentType: asset.type }) : route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${ORIGIN}/scene/`);
  const warnings = await page.evaluate((x) => (window as any).cutroom.mount(x), input).catch((e: Error) => { errors.push(e.message.split("\n")[0]!); return []; }) as string[];
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  return {
    page, band, duration, fps: format.fps, width: format.width, height: format.height, warnings, errors, close: () => context.close(),
    async shoot(t, width) {
      await page.evaluate((x) => (window as any).cutroom.seek(x), t);
      return Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: format.width, height: format.height, scale: width / format.width / (scene.stage ? .5 : 1) } })).data, "base64");
    },
  };
}

// ---- Checks

const judge = await browser.newPage();
/** Small areas that visibly differ. Compared at reduced size, because letter edges vary a little with what the browser drew before. */
const difference = async (a: Buffer, b: Buffer) => a.equals(b) ? 0 : judge.evaluate(async (files) => {
  const [x, y] = await Promise.all(files.map(async (f) => {
    const i = new Image(); i.src = `data:image/png;base64,${f}`; await i.decode();
    const w = Math.round(i.width / 4), h = Math.round(i.height / 4), c = new OffscreenCanvas(w, h).getContext("2d")!;
    c.imageSmoothingQuality = "high"; c.drawImage(i, 0, 0, w, h);
    return { w, d: c.getImageData(0, 0, w, h).data };
  }));
  const differs = (i: number) => [0, 1, 2, 3].some((k) => Math.abs((x!.d[i * 4 + k] ?? 0) - (y!.d[i * 4 + k] ?? 0)) > 40);
  // A single row or column is an edge that was rounded to the next pixel. Only solid areas count.
  let n = 0;
  for (let i = 0; i < x!.d.length / 4; i++) if (differs(i) && differs(i + 1) && differs(i + x!.w) && differs(i + x!.w + 1)) n++;
  return n;
}, [a.toString("base64"), b.toString("base64")]);

/** Runs in the page: problems with what is on screen now. */
function inspect({ busy }: { busy: { name: string; x: number; y: number; w: number; h: number }[] }) {
  const root = getComputedStyle(document.documentElement), px = (name: string) => parseFloat(root.getPropertyValue(name)), W = innerWidth, H = innerHeight, u = Math.min(W, H) / 1080;
  const safe = { l: px("--safe-left"), t: px("--safe-top"), r: W - px("--safe-right"), b: H - px("--safe-bottom") }, found = new Set<string>();
  const seen: { el: Element; text: string; l: number; t: number; r: number; b: number }[] = [];
  const hidden = (el: Element) => { for (let e: Element | null = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === "none" || +s.opacity < .05 || e === el && s.visibility !== "visible") return true; } return false; };
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode());) {
    const el = n.parentElement!, text = n.textContent!.trim();
    if (!text || /^(SCRIPT|STYLE)$/.test(el.tagName) || hidden(el)) continue;
    const range = document.createRange(); range.selectNodeContents(n);
    const size = parseFloat(getComputedStyle(el).fontSize), name = `"${text.slice(0, 24)}"`;
    if (size < 24 * u) found.add(`text too small to read on a phone (${(size / u).toFixed(0)} units): ${name}`);
    for (const b of range.getClientRects()) {
      if (!b.width) continue;
      if (getComputedStyle(el).textOverflow === "ellipsis") break; // Shortened on purpose.
      // Text boxes are taller than the letters, by an amount that depends on the font. An entrance may show them smaller.
      const now = (el as HTMLElement).offsetHeight ? Math.min(1, el.getBoundingClientRect().height / (el as HTMLElement).offsetHeight) : 1, slack = Math.max(0, (b.height - size * now * .9) / 2), r = { el, text, l: b.left, t: b.top + slack, r: b.right, b: b.bottom - slack };
      if (r.l < safe.l - 2 || r.r > safe.r + 2 || r.t < safe.t - 2 || r.b > safe.b + 2) found.add(`text outside the safe area: ${name}`);
      for (let e = el; e !== document.body && e; e = e.parentElement!) {
        const s = getComputedStyle(e);
        if (s.overflow === "visible") continue;
        const c = e.getBoundingClientRect();
        if (r.l < c.left - 2 || r.r > c.right + 2 || r.t < c.top - 2 || r.b > c.bottom + 2) found.add(`text cut off by its container: ${name}`);
      }
      seen.push(r);
    }
  }
  for (const [i, a] of seen.entries()) for (const b of seen.slice(i + 1)) {
    if (a.el === b.el) continue;
    const w = Math.min(a.r, b.r) - Math.max(a.l, b.l), h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
    if (w > 6 * u && h > 6 * u) found.add(`texts overlap: "${a.text.slice(0, 16)}" and "${b.text.slice(0, 16)}"`);
  }
  for (const el of document.querySelectorAll("body *")) {
    const s = getComputedStyle(el);
    if (/^(SCRIPT|STYLE)$/.test(el.tagName) || hidden(el) || s.backgroundColor === "rgba(0, 0, 0, 0)") continue;
    const b = el.getBoundingClientRect();
    for (const z of busy) if (Math.min(b.right, (z.x + z.w) * W) - Math.max(b.left, z.x * W) > 3 && Math.min(b.bottom, (z.y + z.h) * H) - Math.max(b.top, z.y * H) > 3) found.add(`covers the ${z.name}: .${el.className}`);
  }
  for (const el of document.querySelectorAll("svg, img")) if (!hidden(el)) { const b = el.getBoundingClientRect(); seen.push({ el, text: "", l: b.left, t: b.top, r: b.right, b: b.bottom }); }
  const reach = (a: "l" | "t", b: "r" | "b", all: number) => seen.length ? (Math.min(all, Math.max(...seen.map((s) => s[b]))) - Math.max(0, Math.min(...seen.map((s) => s[a])))) / all : 0;
  return { problems: [...found], texts: seen.filter((s) => s.text).length, span: Math.max(reach("l", "r", W), reach("t", "b", H)) };
}
/** A face with clear space around it, which graphics that place themselves must respect. */
const LARGE = /^(screenshot-frame|code-snippet|list-build)$/; // Too big to always fit beside a face.
const FACE_CASE = "with a face", SMALL_FACE: Rect = { x: .3, y: .34, w: .4, h: .16 };
async function checkScene(scene: Scene, styles: string[], formats: string[]) {
  const problems = new Map<string, string[]>();
  let runs = 0, drawn = 0, total = 0;
  for (const formatId of formats) for (const styleId of styles) for (const [name, props] of Object.entries(cases(scene))) {
    const face = name === FACE_CASE ? SMALL_FACE : null;
    // Over footage, and as the whole picture of a narration, under captions in either place. Graphics that point at something are never that. Three styles, with the most different letters, are enough for it.
    const alone = !scene.props.words && !scene.stage && scene.id !== "backdrop" && !/^(callout|meme-frame|lower-third|follow-prompt)$/.test(scene.id), ways: { whole?: boolean; captions?: "lower" | "upper" }[] = [{}, ...(face || styleId !== styles[0] && !/^(arcade|blueprint)$/.test(styleId) ? [] : alone ? [{ whole: true }, { whole: true, captions: "upper" as const }] : scene.stage && name === "default" ? [{ captions: "upper" as const }] : [])];
    for (const way of ways) {
    const o = await open(scene, styleId, formatId, props, face, way), where = `${formatId}/${styleId}/${name}${way.whole ? "/whole" : ""}${way.captions ? "/upper" : ""}`, caption = Boolean(scene.props.words);
    const add = (what: string) => problems.set(what, [...problems.get(what) ?? [], where]);
    try {
      runs++;
      try { sceneSounds(await o.page.evaluate(() => (window as any).cutroom.sounds()), `Scene "${scene.id}"`); } catch (e) { add((e as Error).message); }
      for (const p of [...o.errors, ...o.warnings]) add(p);
      if (o.errors.length) continue;
      // A callout goes where it is told, and a meme bar belongs on top of the picture.
      const busy = /callout|meme-frame/.test(scene.id) ? [] : [...o.band ? [{ name: "captions", ...o.band }] : [], ...face && scene.captions === "show" ? [{ name: "face", ...face }] : []];
      if (scene.stage) await checkStage(o, add);
      for (const t of caption ? [0, o.duration * .5, o.duration - .05] : [o.duration * .55, o.duration - .75]) {
        await o.page.evaluate((x) => (window as any).cutroom.seek(x), t);
        const r = await o.page.evaluate(inspect, { busy });
        r.problems.forEach(add);
        if (way.whole && name !== "short" && r.span < (/phone/.test(name) ? .3 : .35)) add(`as the whole picture it fills only ${(r.span * 100).toFixed(0)}% of the frame`);
        if (caption && !r.texts) add(`nothing visible at ${t.toFixed(2)}s`);
      }
      if (name !== "default" || styleId !== styles[0] || way.captions || way.whole) continue;
      const scan = await o.page.evaluate(([d, f]) => (window as any).cutroom.scan(0, Math.round(d! * f!), f), [o.duration, o.fps]) as { states: number[]; frames: number[] };
      drawn += scan.states.length; total += scan.frames.length;
      if (!caption && !scene.stage && scene.id !== "backdrop" && scan.states.length > scan.frames.length * .75) add("never comes to rest, so every frame has to be drawn");
      // The same frames, visited in another order on a fresh page, must be identical.
      const times = [.1, .3, .7, 1.1, o.duration - .1];
      const again = await open(scene, styleId, formatId, props);
      try {
        const first = new Map<number, Buffer>();
        for (const t of times) first.set(t, await o.shoot(t, 360));
        for (const t of [...times].reverse()) { const n = await difference(first.get(t)!, await again.shoot(t, 360)); if (n > 3) add(`frame at ${t.toFixed(2)}s depends on the frames drawn before it (${n} spots)`); }
      } finally { await again.close(); }
    } finally { await o.close(); }
    }
  }
  return { problems, runs, drawn, total };
}

/** 3D scenes: words live in the picture, so the scene reports where heads and cards are. */
async function checkStage(o: Open, add: (what: string) => void) {
  type Box = { l: number; r: number; t: number; b: number; behind: boolean };
  type Report = { heads: Box[]; cards: (Box & { text: string; letter: number })[] };
  const units = o.width / Math.min(o.width, o.height) * 1080, unread = new Set<string>(), read = new Set<string>(), inFrame = (b: Box) => !b.behind && b.l > -.005 && b.t > -.005 && b.r < 1.005 && b.b < 1.005;
  let lost = 0;
  for (let i = 1; i <= 12; i++) {
    const t = o.duration * (i - .4) / 12, r = await o.page.evaluate((x) => (window as any).stageReport(x), t) as Report;
    for (const c of r.cards) (inFrame(c) && c.letter * units >= 26 ? read : unread).add(c.text);
    const clear = (b: Box) => !b.behind && b.l > 0 && b.t > 0 && b.r < 1 && b.b < 1 && !(o.band && b.b > o.band.y + .01 && b.t < o.band.y + o.band.h && b.r > o.band.x && b.l < o.band.x + o.band.w);
    // Entrances, whips and looks at a card may hide faces for a moment.
    lost = r.heads.length && !r.heads.some(clear) && !r.cards.some(inFrame) ? lost + 1 : 0;
    if (i > 8 && lost > 1) add(`no face is clear of the edges and captions near ${t.toFixed(1)}s`);
  }
  for (const text of unread) if (!read.has(text)) add(`a card is never whole and large enough to read: "${text.slice(0, 24)}"`);
}

const light = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }); return .2126 * r! + .7152 * g! + .0722 * b!; };
const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x! + .05) / (y! + .05); };
/** Styles, formats and rules: no browser needed. */
async function checkFiles() {
  const bad: string[] = [], dir = join(REPO, "library");
  for (const id of await listLibrary("styles")) {
    const s = await loadStyle(id), c = s.colors, plate = c.plate ?? c.surface, onPlate = c.onPlate ?? c.text, field = c.field ?? c.bg, onField = c.onField ?? c.text, mark = c.fieldMark ?? c.accent;
    const pairs: [string, string, string, number][] = [["text on bg", c.text, c.bg, 7], ["text on surface", c.text, c.surface, 7], ["muted on surface", c.muted, c.surface, 4.5], ["onAccent on accent", c.onAccent, c.accent, 4.5], ["onPlate on plate", onPlate, plate, 7], ["onField on field", onField, field, 7], ["mark on field", mark, field, 3], ["end card button", c.fieldMark ? field : c.onAccent, mark, 3], ["caption on its outline", s.caption.color, s.caption.stroke, 7], ["active caption on its outline", s.caption.active, s.caption.stroke, 4.5], ["accent on surface", c.accent, c.surface, 2.5]];
    for (const [what, a, b, least] of pairs) if (contrast(a, b) < least) bad.push(`style ${id}: ${what} has contrast ${contrast(a, b).toFixed(1)}, needs ${least}`);
    for (const f of Object.keys(s.fontFiles)) if (!(await readdir(join(dir, "styles/fonts"))).includes(`${f.replace(/(-SemiBold)?\.\w+$/, "")}-OFL.txt`)) bad.push(`font ${f} has no licence file`);
  }
  for (const id of await listLibrary("formats")) { const f = await loadFormat(id); if (f.captions.preset) await loadScene(f.captions.preset).catch((e: Error) => bad.push(`format ${id}: ${e.message}`)); }
  const scenes = await listLibrary("scenes"), known = new Set([...scenes, ...await listLibrary("styles"), ...await listLibrary("formats")]);
  for (const name of (await readdir(join(dir, "rules")).catch(() => [])).filter((n) => n.endsWith(".md"))) {
    const text = await readFile(join(dir, "rules", name), "utf8");
    if (!/^---\ndescription: .+\n(style: [\w-]+\n)?---\n/.test(text)) bad.push(`rule ${name} must start with a description block`);
    for (const [, id] of text.matchAll(/`([a-z]+(?:-[a-z]+)*)`/g)) if (!known.has(id!) && !TERMS.has(id!)) bad.push(`rule ${name} mentions unknown item ${id}`);
  }
  console.log(bad.length ? bad.map((b) => `FAIL ${b}`).join("\n") : "PASS styles, formats, rules, font licences");
  return bad.length;
}
/** Words rules may put in backticks that are not library items: timeline values and sound names. */
const TERMS = new Set(["corner", "whip", "move", "current", "whoosh", "second", "transition", "shot", "action", "lower", "upper", "close", "medium", "full", "wide", "at", "box", "youtube", "short", "captions", "fill", "fit", "split", "pip", "blur", "fade", "slide", "wipe", "zoom", "flash", "push-in", "pull-out", "pan", "emphasize", "times", "smooth", "snap", "linear", "whoosh", "pop", "click", "riser", "impact", "ding", "duck", "denoise", "gameplay", "screen", "bar", "classic", "check", "cross", "spotlight", "arrow", "box", "circle", "middle", "top", "lower", "auto", "focus", "cut"]);

// ---- Sheets

type Cell = { png: Buffer; bg: string; label: string };
async function writeSheet(file: string, title: string, rows: { name: string; cells: Cell[] }[], cell: { w: number; h: number }) {
  const uri = async (f: string) => `data:image/jpeg;base64,${(await readFile(f)).toString("base64")}`;
  const esc = (s: string) => s.replace(/[&<]/g, (c) => c === "&" ? "&amp;" : "&lt;");
  const body = (await Promise.all(rows.map(async (r) => `<div class=r><div class=n>${esc(r.name)}</div>${(await Promise.all(r.cells.map(async (c) => `<div class=c style="background-image:url(${await uri(c.bg)})"><img src="data:image/png;base64,${c.png.toString("base64")}"><i>${esc(c.label)}</i></div>`))).join("")}</div>`))).join("");
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  await page.setContent(`<style>body{margin:0;width:max-content;background:#333;color:#fff;font:13px system-ui;padding:6px}.r{display:flex;gap:4px;margin-top:4px}.n{width:16px;writing-mode:vertical-rl;text-align:center}.c{position:relative;width:${cell.w}px;height:${cell.h}px;background-size:cover}img{width:100%;height:100%}i{position:absolute;right:2px;bottom:2px;background:#000a;font:11px system-ui;padding:1px 3px}</style>${esc(title)}${body}`, { waitUntil: "load" });
  await page.locator("body").screenshot({ path: file, type: "jpeg", quality: 82 });
  await page.close();
  console.log(file);
}
const DEFAULT_TIMES = (d: number) => [0, .1, .2, .35, .6, 1.1, d * .6, d - .2, d - .1, d - .034].filter((t, i, all) => t >= 0 && all.indexOf(t) === i);
const size = async (id: string, area = 58_000 * Number(opt.zoom)) => { const f = await loadFormat(id), r = f.width / f.height, h = Math.sqrt(area / r); return { w: Math.round(h * r), h: Math.round(h), ratio: r }; };
const BACKGROUNDS = ["studio", "sky", "outdoor", "devlog", "gameplay", "white"];

async function sheet(scenes: Scene[], styles: string[], formatId: string, name: string) {
  const s = await size(formatId), rows: { name: string; cells: Cell[] }[] = [];
  for (const [j, scene] of scenes.entries()) for (const [i, styleId] of styles.entries()) {
    const props = opt.props ? JSON.parse(opt.props) as Props : cases(scene)[name];
    if (!props) continue;
    const cells: Cell[] = [], bgName = opt.bg ?? BACKGROUNDS[(i + j) % BACKGROUNDS.length]!, bg = await background(bgName, s.ratio), o = await open(scene, styleId, formatId, props, opt.whole ? null : faceIn(bgName, s.ratio), { ...(opt.whole && { whole: true }), ...(opt.captions && { captions: opt.captions as "upper" }) });
    for (const t of list(opt.times)?.map(Number) ?? DEFAULT_TIMES(o.duration)) cells.push({ png: await o.shoot(Math.round(t * o.fps) / o.fps, s.w), bg: bg[Math.min(bg.length - 1, Math.floor(t * BG_FPS))]!, label: `${t.toFixed(2)}s` });
    if (o.errors.length) console.log(`ERROR ${scene.id} ${o.errors[0]}`);
    await o.close();
    rows.push({ name: `${scene.id} / ${styleId}`, cells });
  }
  await writeSheet(join(OUT, `motion-${scenes.length > 1 ? `${scenes[0]!.id}-and-${scenes.length - 1}-more` : scenes[0]!.id}-${formatId}-${name.replace(/\W/g, "-")}.jpg`), `${formatId} / ${name}`, rows, s);
}
async function grid(scenes: Scene[], styles: string[], formatId: string) {
  const s = await size(formatId, 42_000), rows = [];
  for (const [j, styleId] of styles.entries()) {
    const cells: Cell[] = [];
    for (const [i, scene] of scenes.entries()) {
      const bgName = opt.bg ?? BACKGROUNDS[(i + j) % BACKGROUNDS.length]!, bg = await background(bgName, s.ratio);
      const o = await open(scene, styleId, formatId, cases(scene)[opt.text!] ?? cases(scene).default!, faceIn(bgName, s.ratio));
      cells.push({ png: await o.shoot(scene.props.words ? o.duration * .75 : o.duration * .7, s.w), bg: bg[i % bg.length]!, label: scene.id });
      await o.close();
    }
    rows.push({ name: styleId, cells });
  }
  await writeSheet(join(OUT, `grid-${formatId}-${opt.text}.jpg`), `${formatId} / ${opt.text}`, rows, s);
}

/** A few at once: about twice as fast, and still light on memory. */
async function pool<T>(items: T[], work: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: PAGES }, async () => { for (let x; (x = queue.shift()) !== undefined;) await work(x); }));
}

let failures = 0;
try {
  const styles = list(opt.styles) ?? await listLibrary("styles");
  let scenes = await Promise.all((list(only) ?? await listLibrary("scenes")).map(loadScene));
  if (opt.part) { const [n, of] = opt.part.split("/").map(Number); scenes = scenes.filter((_, i) => i % of! === n! - 1); }
  if (mode === "check") {
    if (!only) failures += await checkFiles();
    const formats = list(opt.formats) ?? ["short", "square", "youtube"];
    await pool(scenes, async (scene) => {
      const r = await checkScene(scene, styles, formats);
      failures += r.problems.size;
      console.log(`${r.problems.size ? "FAIL" : "PASS"} ${scene.id}: ${r.runs} cases, ${r.drawn} of ${r.total} frames differ`);
      const lines = [...r.problems];
      if (lines.length > 6) console.log(`  ${lines.length} problems, the first 6:`);
      for (const [what, where] of lines.slice(0, 6)) console.log(`  ${what}  [${where.length}x: ${where.slice(0, 2).join(", ")}]`);
    });
  } else if (mode === "sheet") for (const formatId of list(opt.formats) ?? ["short"]) await sheet(scenes, styles, formatId, opt.text!);
  else if (mode === "grid") for (const formatId of list(opt.formats) ?? ["short"]) await grid(scenes, styles, formatId);
  else throw new Error(`Unknown command "${mode}". Use check, sheet or grid.`);
} finally { await browser.close(); await (await chip)?.close(); }
process.exitCode = failures ? 1 : 0;
