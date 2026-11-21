/** Moving the Cutroom folder: nothing may be lost, whenever it is interrupted. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const top = await mkdtemp(join(tmpdir(), "cutroom-folder-"));
process.env.CUTROOM_SETTINGS = join(top, "config", "settings.json");
// Between tests there is no settings file. The default folder must not be the user's own then.
process.env.HOME = top;
delete process.env.CUTROOM_HOME;
const { home, saveSettings, settings, defaultHome, REPO } = await import("./paths.ts"), F = await import("./folder.ts"), store = await import("./store.ts"), { takeLock } = await import("./lock.ts");
delete process.env.CUTROOM_HOME;
after(() => rm(top, { recursive: true, force: true }));

let n = 0, base = "", A = "", B = "";
/** A folder with two projects, one with footage inside the folder and analysis stamps, an export for other editors, and a library. */
async function fill(dir: string, files = 20) {
  for (const id of ["one", "two"]) {
    const p = join(dir, "projects", id), clip = join(p, "assets", "clip & cut.mov");
    await mkdir(join(p, "assets"), { recursive: true });
    await writeFile(clip, Buffer.alloc(300_000, id));
    await utimes(clip, 1700000000.1234567, 1700000000.1234567);
    for (let i = 0; i < files; i++) await writeFile(join(p, "assets", `f${i}.bin`), Buffer.alloc(5000 + i, `${id}${i}`));
    const s = await stat(clip);
    await store.writeJson(join(p, "project.json"), { schema: 1, id, title: id, createdAt: "2026-01-01T00:00:00Z", media: [
      { id: "m1", path: clip, kind: "video", name: "clip", duration: 2, hasAudio: true }, { id: "m2", path: "/elsewhere/raw.mov", kind: "video", name: "raw", duration: 2, hasAudio: true }], outputs: [{ id: "o", title: "o", versions: [{ n: 1, createdAt: "x", summary: `I put it in ${dir} for now` }] }] });
    await store.writeJson(join(p, "analysis", "m1", "source.json"), { cache: 1, size: s.size, modified: s.mtimeMs });
    await store.writeJson(join(p, "analysis", "m1", "analysis.json"), { proxy: join(p, "analysis", "m1", "proxy.mp4"), like: `${dir}-other/x` });
    const e = join(p, "exports", "o-v001", "editor"); await mkdir(e, { recursive: true });
    await writeFile(join(e, "o.fcpxml"), `<a src="${pathToFileURL(clip).href.replace(/&/g, "&amp;")}"/>`);
    await store.writeJson(join(e, "..", ".cutroom.json"), { "editor/o.fcpxml": execFileSync("shasum", ["-a", "256", join(e, "o.fcpxml")]).toString().split(" ")[0] });
  }
  await mkdir(join(dir, "library", "styles"), { recursive: true }); await writeFile(join(dir, "library", "styles", "mine.json"), "{}");
  await writeFile(join(dir, "projects", "one", "broken.json"), "{ not json");
  await mkdir(join(dir, "cache", "x"), { recursive: true }); await writeFile(join(dir, "cache", "x", "y"), "again");
  await writeFile(join(dir, "holiday.txt"), "not Cutroom's");
}
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(top, `t${n++}-`))); A = join(base, "Old Ünï & co"); B = join(base, "new", "Cutroom");
  await rm(process.env.CUTROOM_SETTINGS!, { force: true });
  await fill(A); saveSettings(() => ({ home: A }));
});
/** Every project opens, and the files it names inside the folder are there and whole. */
async function whole(dir: string) {
  assert.equal(home(), dir);
  const all = await store.listProjects(); assert.deepEqual(all.map((p) => p.id).sort(), ["one", "two"]);
  for (const p of all) {
    const clip = p.media[0]!; assert.equal(clip.path, join(dir, "projects", p.id, "assets", "clip & cut.mov"));
    assert.ok((await readFile(clip.path)).equals(Buffer.alloc(300_000, p.id))); assert.equal(p.media[1]!.path, "/elsewhere/raw.mov");
    assert.equal((await readdir(join(dir, "projects", p.id, "assets"))).filter((f) => f.startsWith("f")).length, 20);
  }
  assert.ok(existsSync(join(dir, "library", "styles", "mine.json")));
}

test("moves everything, changes the paths, and leaves the old folder until it is asked to go", async () => {
  const look = await F.checkFolder(B); assert.equal(look.problem, undefined); assert.equal(look.projects, 2); assert.equal(look.kind, "new");
  await F.changeFolder(B, "move");
  await whole(B);
  const p = join(B, "projects", "one"), sha = (f: string) => execFileSync("shasum", ["-a", "256", f]).toString().split(" ")[0];
  assert.equal((await store.getProject("one")).outputs[0]!.versions[0]!.summary, `I put it in ${A} for now`, "a sentence is not a path");
  assert.deepEqual(JSON.parse(await readFile(join(p, "analysis", "m1", "analysis.json"), "utf8")), { proxy: join(p, "analysis", "m1", "proxy.mp4"), like: `${A}-other/x` });
  const s = await stat(join(p, "assets", "clip & cut.mov")), stamp = JSON.parse(await readFile(join(p, "analysis", "m1", "source.json"), "utf8")); assert.equal(stamp.modified, s.mtimeMs, "analysis still belongs to the file"); assert.equal(stamp.size, s.size);
  const x = join(p, "exports", "o-v001", "editor", "o.fcpxml"); assert.equal(await readFile(x, "utf8"), `<a src="${pathToFileURL(join(p, "assets", "clip & cut.mov")).href.replace(/&/g, "&amp;")}"/>`);
  assert.equal(JSON.parse(await readFile(join(p, "exports", "o-v001", ".cutroom.json"), "utf8"))["editor/o.fcpxml"], sha(x), "the export still counts as untouched");
  assert.equal(await readFile(join(p, "broken.json"), "utf8"), "{ not json");
  assert.ok(!existsSync(join(B, "cache"))); assert.ok(!existsSync(join(B, "holiday.txt")));

  const state = await F.folderState(); assert.equal(state.old?.path, A); assert.equal(state.by, "chosen");
  assert.match((await F.checkFolder(A)).problem!, /out of date/);
  await store.updateProject("one", (q) => { q.title = "Changed since"; });
  await F.removeOldFolder();
  assert.deepEqual(await readdir(A), ["holiday.txt"], "what is not Cutroom's stays"); await whole(B); assert.equal((await F.folderState()).old, undefined); assert.ok(!existsSync(join(B, ".cutroom-move.json")));
  await F.changeFolder(join(base, "third"), "move"); await whole(join(base, "third"));
});
test("refuses unsafe places and says why", async () => {
  const no = async (path: string, why: RegExp) => assert.match((await F.checkFolder(path)).problem ?? "nothing", why, path);
  await no(A, /already uses/); await no(join(A, "projects", "sub"), /inside the present/); await no(base, /inside this one/); await no("/", /inside this one/); await no(join(REPO, "x"), /program is/);
  const full = join(base, "Films"); await mkdir(full); await writeFile(join(full, "a.mp4"), "x"); await no(full, /other things in it.*Films\/Cutroom/); await no(join(full, "a.mp4"), /is a file/); await no(join(full, "a.mp4", "b"), /is a file/);
  const link = join(base, "link"); await symlink(join(A, "projects"), link); await no(join(link, "deep"), /inside the present/); await no(join(base, "OLD ÜNÏ & CO", "x"), /inside the present/);
  const locked = join(base, "locked"); await mkdir(locked, { mode: 0o500 }); await no(join(locked, "x"), /may not write/); await chmod(locked, 0o700);
  if (process.platform === "darwin") await no("/Volumes/No Such Disk/Cutroom", /No disk with the name "No Such Disk"/);
  await assert.rejects(F.checkFolder("Cutroom"), /full path/); await assert.rejects(F.checkFolder(" "), /full path/); assert.equal(F.expand("~/a"), join(homedir(), "a"));
  const drop = join(base, "Dropbox"); await mkdir(drop); const w = await F.checkFolder(join(drop, "Cutroom")); assert.match(w.warnings[0]!, /in sync by Dropbox/);
  await assert.rejects(F.changeFolder(join(drop, "Cutroom"), "move"), /in sync/); await whole(A);
  await F.changeFolder(join(drop, "Cutroom"), "move", { agreed: true }); await whole(join(drop, "Cutroom"));
});
test("CUTROOM_HOME goes first, and damaged settings are not ignored", async () => {
  process.env.CUTROOM_HOME = join(base, "fixed");
  try { assert.equal(home(), join(base, "fixed")); assert.equal((await F.folderState()).by, "fixed"); assert.match((await F.checkFolder(B)).problem!, /CUTROOM_HOME/); await assert.rejects(F.changeFolder(B, "move"), /CUTROOM_HOME/); await assert.rejects(F.removeOldFolder(), /CUTROOM_HOME/); } finally { delete process.env.CUTROOM_HOME; }
  await writeFile(process.env.CUTROOM_SETTINGS!, "{"); assert.throws(home, /settings file is damaged/);
  await writeFile(process.env.CUTROOM_SETTINGS!, '{"home":"relative"}'); assert.throws(home, /damaged/);
  await rm(process.env.CUTROOM_SETTINGS!); assert.equal(home(), defaultHome());
});
test("can begin empty or use another Cutroom folder, without touching the first", async () => {
  await F.changeFolder(B, "switch"); assert.equal(home(), B); assert.deepEqual(await store.listProjects(), []);
  assert.deepEqual((await F.folderState()).earlier, [A]); assert.equal((await F.folderState()).old, undefined);
  const back = await F.checkFolder(A); assert.equal(back.kind, "cutroom"); assert.equal(back.there, 2);
  await assert.rejects(F.changeFolder(A, "move"), /not mixed/); await F.changeFolder(A, "switch"); await whole(A);
});
test("waits for no one: refuses while something heavy runs, and leaves nothing behind when stopped", async () => {
  const free = await takeLock("heavy", { pollMs: 10 }); await assert.rejects(F.changeFolder(B, "move"), /rendering, analyzing/); free();
  const stop = new AbortController(); await assert.rejects(F.changeFolder(B, "move", { signal: stop.signal, report: (f) => { if (f > 0.3) stop.abort(); } }), /Stopped/);
  assert.ok(!existsSync(B)); await whole(A);
});
test("keeps the old folder when anything about it is unclear", async () => {
  await F.changeFolder(B, "move");
  await writeFile(join(A, "projects", "one", "project.json"), "{}"); await assert.rejects(F.removeOldFolder(), /changed after the move.*kept/s); assert.ok(existsSync(join(A, "projects")));
  await rm(join(A, "projects", "one", "project.json"));
  // A download that began before the move and ended after it.
  await writeFile(join(A, "projects", "two", "assets", "late.bin"), "late"); await store.updateProject("two", (p) => { p.media.push({ ...p.media[0]!, id: "m3", path: join(A, "projects", "two", "assets", "late.bin") }); });
  // A copy that has gone bad on the disk, with its size and time unchanged.
  const f = join(B, "projects", "two", "assets", "f3.bin"), s = execFileSync("stat", ["-f", "%Fm", f]).toString().trim(); await writeFile(f, Buffer.alloc(5003, "x")); execFileSync("/usr/bin/touch", ["-r", join(A, "projects", "two", "assets", "f3.bin"), f]); assert.equal(execFileSync("stat", ["-f", "%Fm", f]).toString().trim(), s);
  await assert.rejects(F.removeOldFolder(), /no longer in the new folder.*f3\.bin/s); assert.ok(existsSync(join(A, "projects", "two")));
  await writeFile(f, await readFile(join(A, "projects", "two", "assets", "f3.bin")));
  await F.removeOldFolder(); assert.ok(!existsSync(join(A, "projects")));
  assert.equal((await store.getProject("two")).media[2]!.path, join(B, "projects", "two", "assets", "late.bin")); assert.equal(await readFile(join(B, "projects", "two", "assets", "late.bin"), "utf8"), "late");
});
const child = (code: string) => spawn(process.execPath, ["--input-type=module", "-e", `const F = await import(${JSON.stringify(join(import.meta.dirname, "folder.ts"))}), store = await import(${JSON.stringify(join(import.meta.dirname, "store.ts"))}); ${code}`], { stdio: ["ignore", "ignore", "pipe"], env: process.env });
test("killed at any moment, one whole folder is in use, and the move can be done again", async (t) => {
  let before = 0, after = 0, took = 0;
  { const s = Date.now(), c = child(`await F.changeFolder(${JSON.stringify(join(base, "timing"))}, "move")`); await new Promise((r) => c.on("exit", r)); took = Date.now() - s; saveSettings(() => ({ home: A })); }
  for (let i = 0; i < 40; i++) {
    const c = child(`await F.changeFolder(${JSON.stringify(B)}, "move")`), gone = new Promise((r) => c.on("exit", r));
    await sleep(took * (0.35 + 0.9 * i / 40)); c.kill("SIGKILL"); await gone;
    const now = home(); if (now === A) before++; else after++;
    await whole(now); assert.ok(existsSync(join(A, "projects", "one", "project.json")), "the old folder is still there");
    if (now === A && existsSync(join(B, ".cutroom-move.json"))) { assert.equal((await F.checkFolder(B)).kind, "unfinished"); await assert.rejects(F.changeFolder(B, "switch"), /not complete/); }
    if (now === B) { assert.equal((await F.folderState()).old?.path, A); await rm(B, { recursive: true }); saveSettings(() => ({ home: A })); }
  }
  await F.changeFolder(B, "move"); await whole(B); await F.removeOldFolder(); await whole(B);
  t.diagnostic(`a move takes ${took}ms; ${before} kills before the switch, ${after} after`);
});
test("work of other processes during the move arrives in the new folder", async () => {
  const stop = join(base, "stop"), wrote = join(base, "wrote");
  const c = child(`const { existsSync, writeFileSync } = await import("node:fs"); let i = 0; for (; !existsSync(${JSON.stringify(stop)}); i++) { await store.updateNotes("one", "o", 1, (all) => [...all, { id: "n" + i, start: 0, text: "note " + i, status: "open", createdAt: "x" }]); await store.updateProject("two", (p) => { p.title = "t" + i; }); await new Promise((r) => setTimeout(r, 3)); } writeFileSync(${JSON.stringify(wrote)}, String(i));`);
  let err = ""; c.stderr!.on("data", (b) => { err += b; }); const gone = new Promise((r) => c.on("exit", r)), count = async () => (await store.getNotes("one", "o", 1)).length;
  const until = async (n: number) => { while (await count() < n && c.exitCode === null) await sleep(20); };
  try { await until(5); await F.changeFolder(B, "move"); await until(await count() + 5); } finally { await writeFile(stop, ""); await gone; }
  assert.equal(err, ""); const n = Number(await readFile(wrote, "utf8")); assert.ok(n >= 10);
  assert.equal(await count(), n, "a note was lost"); assert.equal((await store.getProject("two")).title, `t${n - 1}`);
  await F.removeOldFolder(); await whole(B);
});
test("another disk: compared after copying, and refused when it is too small", { skip: process.platform !== "darwin" }, async () => {
  const image = join(base, "d.dmg"), at = join(base, "disk");
  for (const [mb, fits] of [[8, false], [60, true]] as const) {
    execFileSync("hdiutil", ["create", "-size", `${mb}m`, "-fs", "HFS+", "-volname", "cutroomtest", "-ov", image], { stdio: "ignore" }); await mkdir(at, { recursive: true });
    execFileSync("hdiutil", ["attach", image, "-mountpoint", at, "-nobrowse"], { stdio: "ignore" });
    try {
      if (!fits) await writeFile(join(A, "projects", "one", "assets", "big.bin"), Buffer.alloc(12e6, 1));
      const c = await F.checkFolder(join(at, "Cutroom"));
      if (!fits) { assert.match(c.problem!, /not enough space/); await rm(join(A, "projects", "one", "assets", "big.bin")); continue; }
      await F.changeFolder(join(at, "Cutroom"), "move", { agreed: true }); await whole(join(at, "Cutroom"));
      const p = join(home(), "projects", "one"), stamp = JSON.parse(await readFile(join(p, "analysis", "m1", "source.json"), "utf8")); assert.equal(stamp.modified, (await stat(join(p, "assets", "clip & cut.mov"))).mtimeMs, "HFS+ keeps whole seconds only");
      assert.ok(settings().moved); await F.changeFolder(join(base, "back"), "move"); await whole(join(base, "back"));
    } finally { execFileSync("hdiutil", ["detach", at, "-force"], { stdio: "ignore" }); }
  }
});

test("projects that are damaged or from a later Cutroom come along as they are", async () => {
  const odd = { bad: "{ no", later: '{"schema":2}' };
  for (const [id, text] of Object.entries(odd)) { await mkdir(join(A, "projects", id, "analysis", "m1"), { recursive: true }); await writeFile(join(A, "projects", id, "project.json"), text); await writeFile(join(A, "projects", id, "analysis", "m1", "source.json"), "{ no"); }
  await F.changeFolder(B, "move"); assert.equal(home(), B);
  for (const [id, text] of Object.entries(odd)) assert.equal(await readFile(join(B, "projects", id, "project.json"), "utf8"), text);
  await F.removeOldFolder(); assert.ok(!existsSync(join(A, "projects")));
});
