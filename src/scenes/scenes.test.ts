/** Built-in scenes in a real browser. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
const dir = await mkdtemp(join(tmpdir(), "cutroom-scenes-"));
process.env.CUTROOM_HOME = dir;
const { listLibrary, loadFormat, loadScene, loadStyle, resolveProps, sceneFormat, sceneInput } = await import("./index.ts"), { sceneAsset, scenePage } = await import("./page.ts");

/** Text that is one line by nature: names of files and buttons, numbers and their units. */
const ONE_LINE = new Set(["devlog-title.episode", "big-number.prefix", "big-number.suffix", "chapter-card.number", "code-snippet.title", "day-counter.unit", "end-card.slotLabel", "follow-prompt.handle", "follow-prompt.action", "follow-prompt.done", "screenshot-frame.address", "title-pop.kicker"]);
test("a line break in a text prop starts a new line in every scene", async () => {
  const browser = await chromium.launch(), format = await loadFormat("short"), style = await loadStyle("clean"), wrong: string[] = [];
  let tried = 0;
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
    for (const id of await listLibrary("scenes")) {
      const scene = await loadScene(id);
      if (scene.stage) continue; // Words there are part of the picture; scripts/gallery.ts checks them.
      for (const [key, spec] of Object.entries(scene.props)) {
        if (scene.props.words || !(spec.type === "text" || key === "items") || ONE_LINE.has(`${id}.${key}`)) continue;
        const text = "Upper\nLower", props = resolveProps(scene, { [key]: spec.type === "list" ? [text] : text, ...(id === "meme-frame" && key === "bottom" && { look: "classic" }) }), input = sceneInput(style, sceneFormat(format, format), props, 4), html = await scenePage(scene, input);
        tried++;
        await page.unrouteAll();
        await page.route("**/*", async (r) => { const { pathname } = new URL(r.request().url()), a = pathname === "/scene/" ? undefined : await sceneAsset(pathname, scene, style, {}); return pathname === "/scene/" ? r.fulfill({ body: html, contentType: "text/html" }) : a ? r.fulfill({ body: a.body, contentType: a.type }) : r.abort(); });
        await page.goto("http://scene.test/scene/");
        const tops = await page.evaluate(async (given) => {
          const w = window as unknown as { cutroom: { mount: (x: unknown) => Promise<unknown>; seek: (t: number) => void } };
          await w.cutroom.mount(given); w.cutroom.seek(2);
          const top = (word: string) => {
            const all = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            for (let n = all.nextNode() as Text | null; n; n = all.nextNode() as Text | null) { const i = n.data.toLowerCase().indexOf(word); if (i >= 0 && n.parentElement!.tagName !== "SCRIPT") { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + word.length); return r.getBoundingClientRect(); } }
          };
          const a = top("upper"), b = top("lower");
          return a && b && [a.top, b.top, a.height];
        }, input);
        if (!tops || tops[1]! - tops[0]! < tops[2]! * 0.6) wrong.push(`${id}.${key} ${tops ?? "not shown"}`);
      }
    }
  } finally { await browser.close(); await rm(dir, { recursive: true, force: true }); }
  assert.deepEqual(wrong, []); assert.ok(tried >= 20, `${tried} props tried`);
});
