/**
 * Moving the Cutroom folder. The old folder stays the one in use, whole and untouched, until everything is in the new one and has been compared.
 * The switch is one rename of the settings file. Removing the old folder is another step, which first makes sure that nothing in it is missing.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, statfs, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { run } from "./ffmpeg.ts";
import { holdHeavy, shut, takeLock } from "./lock.ts";
import { defaultHome, fixedHome, home, REPO, saveSettings, settings, settingsFile, versionName } from "./paths.ts";
import { Project } from "./schema.ts";
import { writeJson } from "./store.ts";

/** Lies in the new folder while it is being filled, and afterwards holds what was copied, until the old folder is gone. */
const RECORD = ".cutroom-move.json";
/** What Cutroom keeps in its folder. Anything else there is somebody's own: it is neither moved nor removed. */
const OWN = new Set(["projects", "library", "stated-rules.json"]);
/** Made again when needed, or only meaningful to running processes. Not moved. */
const SPARE = ["cache", ".locks"], NOISE = new Set([".DS_Store", ".localized", RECORD]);
/** What tells that a file has not been touched. Some disks keep whole seconds only, so a new inode counts as well. */
type Look = { size: number; mtime: number; ino?: number | undefined; ctime?: number | undefined };
const lookOf = (s: { size: number; mtimeMs: number; ino: number; ctimeMs: number }): Look => ({ size: s.size, mtime: s.mtimeMs, ino: s.ino, ctime: s.ctimeMs });
const alike = (a: Look, b: Look) => a.size === b.size && a.mtime === b.mtime && a.ino === b.ino && a.ctime === b.ctime;
/** The original, its hash, when it was read, and what the copy looked like when the move was done. */
type Item = Look & { hash: string; read?: number; copy: { size: number; mtime: number; hash: string } };
/** Whether a file is still what was read. One that had just been written then may have been written again within the same tick of its disk's clock. */
const untouched = (i: Item, now: Look) => alike(i, now) && i.read !== undefined && Math.max(i.mtime, i.ctime ?? 0) < i.read - 2500;
type Record_ = { from: string; state: "copying" | "done"; files: Record<string, Item> };
export type Progress = { signal?: AbortSignal; report?: (fraction: number, stage: string) => void };

const missing = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
const orUndefined = (e: unknown) => { if (missing(e)) return undefined; throw e; };
const readRecord = async (dir: string): Promise<Record_ | undefined> => { try { const r = JSON.parse(await readFile(join(dir, RECORD), "utf8")) as Record_; return typeof r.from === "string" && r.files && typeof r.files === "object" ? r : undefined; } catch { return undefined; } };
const hashOf = (file: string, signal?: AbortSignal) => new Promise<string>((done, fail) => { const h = createHash("sha256"); createReadStream(file, { highWaterMark: 1 << 20, ...(signal && { signal }) }).on("data", (b) => h.update(b)).on("end", () => done(h.digest("hex"))).on("error", fail); });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const sizeText = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`;
/** A few names, for messages. */
const some = (names: string[]) => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;

// ---- What is there

type Found = { files: Map<string, Look>; links: string[]; dirs: string[]; bytes: number };
async function scan(root: string): Promise<Found> {
  const out: Found = { files: new Map(), links: [], dirs: [], bytes: 0 };
  const visit = async (dir: string) => {
    for (const e of await readdir(join(root, dir), { withFileTypes: true }).catch((x) => { if (dir && missing(x)) return []; throw x; })) {
      const rel = dir ? join(dir, e.name) : e.name;
      if (!dir && !OWN.has(e.name) || NOISE.has(e.name)) continue;
      if (e.isDirectory()) { out.dirs.push(rel); await visit(rel); }
      else if (e.isSymbolicLink()) out.links.push(rel);
      else if (e.isFile()) { const s = await lstat(join(root, rel)).catch(orUndefined); if (s) { out.files.set(rel, lookOf(s)); out.bytes += s.size; } }
      else throw new Error(`"${join(root, rel)}" is not an ordinary file, so it cannot be moved. Take it out of the folder first.`);
    }
  };
  await visit("");
  return out;
}
const projectsIn = async (dir: string) => { const names = await readdir(join(dir, "projects")).catch(() => [] as string[]); return (await Promise.all(names.map((n) => stat(join(dir, "projects", n, "project.json")).then(() => 1, () => 0)))).reduce<number>((a, b) => a + b, 0); };
/** A folder that Cutroom has used: its own locks beside projects, or a project that it can read. */
async function isCutroomFolder(dir: string) {
  const names = await readdir(dir).catch(() => [] as string[]);
  if (!names.includes("projects")) return false;
  if (names.includes(".locks")) return true;
  for (const n of await readdir(join(dir, "projects")).catch(() => [])) if (await readFile(join(dir, "projects", n, "project.json"), "utf8").then((s) => Project.safeParse(JSON.parse(s)).success).catch(() => false)) return true;
  return false;
}

// ---- Is the place safe

/** The deepest folder on the way to a path that exists. */
async function ground(path: string): Promise<string> { for (let p = path; ; p = dirname(p)) if (await stat(p).catch(orUndefined) || p === dirname(p)) return p; }
/** By the folders themselves, not their names: links and capital letters do not matter. */
async function within(child: string, parent: string): Promise<boolean> {
  const p = await stat(parent).catch(orUndefined);
  if (!p) return false;
  for (let c = await realpath(await ground(child)); ; c = dirname(c)) { const s = await stat(c); if (s.dev === p.dev && s.ino === p.ino) return true; if (c === dirname(c)) return false; }
}
export function expand(input: string): string {
  const clean = input.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (!clean) throw new Error("Type the full path of a folder.");
  if (/[\p{Cc}]/u.test(clean)) throw new Error("That path has characters in it that a folder cannot have.");
  const path = clean.replace(/^~(?=$|[/\\])/, homedir());
  if (!isAbsolute(path)) throw new Error(`Type the full path, for example ${join(homedir(), clean)}.`);
  return resolve(path);
}
async function syncedBy(path: string): Promise<string | undefined> {
  const real = await realpath(await ground(path)), at = (...p: string[]) => within(real, join(homedir(), ...p)), cloud = join("Library", "Mobile Documents");
  if (await at(cloud)) return "iCloud Drive";
  if (await at("Library", "CloudStorage")) return `${/CloudStorage\/([A-Za-z ]+)/.exec(real)?.[1]?.trim() ?? "a cloud service"}`;
  for (const d of ["Desktop", "Documents"]) if (await at(d) && await lstat(join(homedir(), cloud, "com~apple~CloudDocs", d)).catch(() => undefined)) return "iCloud Drive";
  return /(?:^|\/)(Dropbox|OneDrive|Google Drive|pCloud Drive|MEGA|Nextcloud|Syncthing)[^/]*(?:\/|$)/i.exec(`${real}${path.slice(real.length)}/`)?.[1];
}
const APFS = 0x1a;
/** Copies on one APFS disk share their space. */
const shares = async (a: string, b: string) => process.platform === "darwin" && (await stat(a)).dev === (await stat(b)).dev && (await statfs(a)).type === APFS;

export type FolderCheck = {
  path: string;
  /** new: empty or not there yet. cutroom: another Cutroom folder, which can be used as it is. unfinished: an earlier move to it was cut off. */
  kind: "new" | "cutroom" | "unfinished";
  /** Why it cannot be used. */
  problem?: string;
  /** Things to agree to. */
  warnings: string[];
  /** What would be copied. */
  projects: number; files: number; bytes: number;
  /** Projects already in that folder. */
  there: number;
  free: number;
};
/** Looks at a folder the user would like to use. Changes nothing. */
export async function checkFolder(input: string): Promise<FolderCheck> {
  const path = expand(input), now = home(), out: FolderCheck = { path, kind: "new", warnings: [], projects: 0, files: 0, bytes: 0, there: 0, free: 0 }, no = (problem: string) => ({ ...out, problem });
  if (fixedHome()) return no(FIXED);
  if (await within(path, now) && await within(now, path)) return no("Cutroom already uses this folder.");
  if (await within(path, now)) return no(`This is inside the present Cutroom folder, ${now}. Choose a place outside it.`);
  if (await within(now, path)) return no("The present Cutroom folder is inside this one. Choose another place, or a new folder in it.");
  if (await within(path, REPO) || await within(REPO, path)) return no("This is where the Cutroom program is. An update could overwrite your work there, so choose another place.");
  const base = await ground(path), at = await stat(base);
  if (!at.isDirectory()) return no(`"${base}" is a file, not a folder.`);
  if (base === "/Volumes") return no(`No disk with the name "${relative(base, path).split(sep)[0]}" is connected.`);
  if (base === path) {
    const names = (await readdir(path)).filter((n) => !NOISE.has(n)), record = await readRecord(path);
    if (record?.state === "copying") {
      if (record.from !== now && !(await within(record.from, now) && await within(now, record.from))) return no(`A move from ${record.from} to this folder was cut off, so it is not complete. Empty the folder, or choose another.`);
      out.kind = "unfinished";
    } else if (names.length) {
      if (!await isCutroomFolder(path)) return no(`This folder has other things in it. Choose an empty or a new one, for example ${join(path, "Cutroom")}.`);
      const last = settings().moved?.from;
      if (last && await within(path, last) && await within(last, path)) return no("This is the old folder from before the move, so it is out of date. Remove it first, then you can move back to this place.");
      Object.assign(out, { kind: "cutroom", there: await projectsIn(path) });
    }
  }
  if (!await access(base, constants.W_OK).then(() => true, () => false)) return no(`Cutroom may not write in "${base}". Choose another place, or change its permissions.`);
  const space = await statfs(base);
  out.free = space.bavail * space.bsize;
  const synced = await syncedBy(path);
  if (synced) out.warnings.push(`This place is kept in sync by ${synced}. Videos are large and change often, files may be taken off this computer to save space, and two computers may not use the folder at once. A place that is not synced is safer.`);
  if (await realpath(base).then((p) => p.startsWith("/Volumes/"))) out.warnings.push("This is on another disk. Cutroom finds your projects only while that disk is connected. Network disks are not supported.");
  if (out.kind !== "cutroom") {
    const found = await scan(now).catch(orUndefined);
    if (found) {
      Object.assign(out, { projects: await projectsIn(now), files: found.files.size, bytes: found.bytes });
      const need = await shares(now, base) ? 2e8 : found.bytes * 1.01 + 2e7;
      if (found.files.size && out.free < need) return no(`There is not enough space: ${sizeText(need)} needed, ${sizeText(out.free)} free.`);
    }
  }
  return out;
}
const FIXED = "The folder is set by CUTROOM_HOME, in your shell, in your assistant's settings or in Cutroom's .env file. That goes before a choice made here. Remove it there first.";

// ---- The move

const busy = () => { throw new Error("Cutroom is rendering, analyzing or drawing something in this folder. Try again when it has finished."); };
/** Copies one file with its time. On APFS this takes no space or time. */
async function copyOne(from: string, to: string, mtime: number, signal?: AbortSignal) {
  const part = join(dirname(to), `.${randomUUID().slice(0, 13)}${PART}`);
  await mkdir(dirname(to), { recursive: true });
  // Node does not clone files on macOS; cp does, and keeps the exact time.
  if (process.platform === "darwin") await run("/bin/cp", ["-c", "-p", from, part], signal ? { signal } : {});
  else { await copyFile(from, part); await utimes(part, mtime / 1000, mtime / 1000); }
  await rename(part, to).catch(async (e: NodeJS.ErrnoException) => {
    // Locked in the Finder, and the copy with it.
    if (e.code !== "EPERM" || process.platform !== "darwin") throw e;
    await run("/usr/bin/chflags", ["nouchg", part]); await rename(part, to);
  });
}
const PART = ".cutroom-part";
async function pool<T>(items: T[], n: number, work: (x: T) => Promise<void>) {
  const left = [...items];
  await Promise.all(Array.from({ length: Math.min(n, left.length) }, async () => { for (let x; (x = left.shift()) !== undefined;) try { await work(x); } catch (e) { left.length = 0; throw e; } }));
}
/** Brings the copy up to date with the original and compares every file it copied. `last`: nobody else writes now, so a file that will not come out the same is an error; before that it is left for the last round. */
async function mirror(from: string, to: string, olds: string[], had: Record<string, Item>, last: boolean, o: Progress): Promise<Record<string, Item>> {
  const found = await scan(from), files: Record<string, Item> = {};
  for (const d of found.dirs) await mkdir(join(to, d), { recursive: true });
  let done = 0;
  await pool([...found.files], 4, async ([rel, look]) => {
    o.signal?.throwIfAborted();
    const a = join(from, rel), b = join(to, rel);
    for (let i = 0; ; i++) {
      const before = i ? await lstat(a).then(lookOf, orUndefined) : look, read = Date.now();
      // Taken away meanwhile, such as a temporary file.
      if (!before) { await rm(b, { force: true }); break; }
      const old = had[rel], there = !i && old && old.size === before.size && await lstat(b).then((s) => s.size === before.size, () => false);
      if (there && untouched(old, before)) { files[rel] = old; break; }
      // Too fresh to tell by its times: reading it is quicker than another copy.
      if (there && await hashOf(a, o.signal).catch(orUndefined) === old.hash && await lstat(a).then((s) => alike(lookOf(s), before), () => false)) { files[rel] = { ...old, ...before, read }; break; }
      try { await copyOne(a, b, before.mtime, o.signal); } catch (e) { if (!await lstat(a).catch(orUndefined)) continue; throw e; }
      const [x, y] = [await hashOf(a, o.signal).catch(orUndefined), await hashOf(b, o.signal)], s = await lstat(b), now = await lstat(a).catch(orUndefined);
      if (x === y && now && alike(lookOf(now), before)) { files[rel] = { ...before, hash: y, read, copy: { size: s.size, mtime: s.mtimeMs, hash: y } }; break; }
      if (i === 4 && !last) break;
      if (i === 4) throw new Error(`"${rel}" ${x === y ? "keeps changing" : "could not be copied correctly"}. Nothing was switched; your files are where they were.`);
    }
    done += look.size;
    o.report?.(found.bytes ? done / found.bytes : 1, `Copying and comparing ${plural(found.files.size, "file")}`);
  });
  for (const rel of found.links) await linkOver(from, to, rel, olds);
  for (const rel of Object.keys(had)) if (!files[rel]) await rm(join(to, rel), { force: true });
  // On a disk that takes "Take.mov" and "take.mov" for one name, the second would have replaced the first.
  const by = new Map<number, string>();
  for (const rel of Object.keys(files)) { const { ino } = await lstat(join(to, rel)), twin = by.get(ino); if (twin) throw new Error(`"${twin}" and "${rel}" have the same name on that disk, because it does not tell capital letters apart. Rename one of them first. Nothing was switched; your files are where they were.`); by.set(ino, rel); }
  return files;
}
/** A link, pointed at the new folder when what it points to has moved along. */
async function linkOver(from: string, to: string, rel: string, olds: string[]) {
  const target = resolve(dirname(join(from, rel)), await readlink(join(from, rel)));
  await rm(join(to, rel), { force: true }); await mkdir(dirname(join(to, rel)), { recursive: true });
  await symlink(forward(target, olds, to) ?? target, join(to, rel));
}
/** Where a path into the old folder is now. Undefined for a place outside it, and for things in it that are not Cutroom's: they stay. */
function forward(path: string, olds: string[], to: string): string | undefined {
  const old = olds.find((d) => path === d || path.startsWith(d + sep)), rest = old === undefined ? undefined : path.slice(old.length + 1);
  return rest === undefined || rest && !OWN.has(rest.split(sep)[0]!) && !SPARE.includes(rest.split(sep)[0]!) ? undefined : rest ? join(to, rest) : to;
}
/** Every spelling under which files may name the old folder. */
async function spellings(dir: string): Promise<string[]> {
  const out = new Set([dir, await realpath(dir).catch(() => dir)]), it = await stat(dir).catch(orUndefined), seen = new Map<string, boolean>();
  if (!it) return [...out];
  const same = async (p: string) => { if (!seen.has(p)) seen.set(p, await stat(p).then((s) => s.dev === it.dev && s.ino === it.ino, () => false)); return seen.get(p)!; };
  // Projects may name it with other capitals, or through a link that was used once.
  for (const n of await readdir(join(dir, "projects")).catch(() => [] as string[])) {
    const media = await readFile(join(dir, "projects", n, "project.json"), "utf8").then((s) => Project.parse(JSON.parse(s)).media).catch(() => []);
    for (const m of media) for (let p = dirname(m.path); isAbsolute(p) && p !== dirname(p); p = dirname(p)) if (await same(p)) out.add(p);
  }
  return [...out];
}
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Full paths into the old folder, inside the projects of the new one. Returns the files that were changed. */
async function repoint(to: string, olds: string[], files: Iterable<string>): Promise<string[]> {
  const changed: string[] = [], moved = (s: string) => forward(s, olds, to) ?? s;
  const walk = (v: unknown): unknown => typeof v === "string" ? moved(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  const links = olds.flatMap((d) => ["projects", "library"].map((k) => [xml(`${pathToFileURL(join(d, k)).href}/`), xml(`${pathToFileURL(join(to, k)).href}/`)] as const));
  for (const rel of files) {
    if (!rel.startsWith(`projects${sep}`)) continue;
    const file = join(to, rel);
    if (rel.endsWith(".json")) {
      const raw = await readFile(file, "utf8");
      let data: unknown;
      // A damaged file stays as it is, as in the old folder.
      try { data = JSON.parse(raw); } catch { continue; }
      const next = walk(data);
      if (JSON.stringify(next) !== JSON.stringify(data)) { await writeJson(file, next); changed.push(rel); }
    } else if (rel.endsWith(".fcpxml")) {
      // The timeline for other editors, made by Cutroom.
      const raw = await readFile(file, "utf8"), next = links.reduce((s, [a, b]) => s.replaceAll(a, b), raw);
      if (next === raw) continue;
      const was = await hashOf(file), tmp = `${file}.tmp`;
      await writeFile(tmp, next); await rename(tmp, file); changed.push(rel);
      // The export remembers what it wrote. Without this it would take the change for one of the user's.
      const at = rel.split(sep), dir = join(to, ...at.slice(0, 4)), ledger = join(dir, ".cutroom.json");
      const known = await readFile(ledger, "utf8").then((s) => JSON.parse(s) as Record<string, unknown>).catch(() => undefined), key = at.slice(4).join("/");
      if (known?.[key] === was) { known[key] = await hashOf(file); await writeJson(ledger, known); changed.push([...at.slice(0, 4), ".cutroom.json"].join(sep)); }
    }
  }
  return changed;
}
/** Analysis belongs to a file by its size and time. A copied file whose time came out differently must not count as changed: it would be transcribed again, under edits tied to the words. */
async function restamp(from: string, to: string, olds: string[], files: Record<string, Item>): Promise<string[]> {
  const changed: string[] = [];
  for (const rel of Object.keys(files)) {
    const at = rel.split(sep);
    if (at.length !== 5 || at[0] !== "projects" || at[2] !== "analysis" || at[4] !== "source.json") continue;
    const project = await readFile(join(from, "projects", at[1]!, "project.json"), "utf8").then((s) => Project.parse(JSON.parse(s))).catch(() => undefined), path = project?.media.find((m) => m.id === at[3])?.path;
    const old = path && olds.find((d) => path.startsWith(d + sep)), item = old && files[path.slice(old.length + 1)];
    const stamp = await readFile(join(to, rel), "utf8").then((s) => JSON.parse(s) as { size?: number; modified?: number }).catch(() => undefined);
    if (item && stamp && stamp.size === item.size && stamp.modified === item.mtime && item.copy.mtime !== item.mtime) { await writeJson(join(to, rel), { ...stamp, modified: item.copy.mtime }); changed.push(rel); }
  }
  return changed;
}
/** The last look before the switch: each project that opened before opens in the new folder, with its files. */
async function proof(from: string, to: string, olds: string[]) {
  for (const name of await readdir(join(from, "projects")).catch(() => [] as string[])) {
    const open = (dir: string) => readFile(join(dir, "projects", name, "project.json"), "utf8").then((s) => Project.parse(JSON.parse(s))).catch(() => undefined), [a, b] = [await open(from), await open(to)];
    if (!a) continue;
    if (!b || b.media.length !== a.media.length || b.outputs.length !== a.outputs.length) throw new Error(`The project "${name}" could not be read in the new folder. Nothing was switched; your files are where they were.`);
    for (const [i, m] of a.media.entries()) {
      const copy = b.media[i]!;
      if (forward(m.path, olds, to) && (copy.path === m.path || await lstat(m.path).catch(orUndefined) && !await lstat(copy.path).catch(orUndefined))) throw new Error(`"${m.name}" of the project "${name}" is not in the new folder. Nothing was switched; your files are where they were.`);
    }
    for (const x of b.outputs) for (const v of x.versions) { const file = join("projects", name, "outputs", x.id, `${versionName(v.n)}.json`); if (!await lstat(join(to, file)).catch(orUndefined) && await lstat(join(from, file)).catch(orUndefined)) throw new Error(`Version ${v.n} of "${x.title}" is not in the new folder. Nothing was switched; your files are where they were.`); }
  }
}
const remember = (list: string[] | undefined, now: string, next: string) => [now, ...(list ?? [])].filter((p, i, all) => p !== next && all.indexOf(p) === i).slice(0, 5);
const choose = (from: string, to: string, moved: boolean) => saveSettings(({ moved: before, home: _, ...s }) => ({ ...s, ...(to !== defaultHome() && { home: to }), earlier: remember(s.earlier, from, to), ...(moved ? { moved: { from, to, at: new Date().toISOString() } } : before && before.to === to ? { moved: before } : {}) }));
/** A move that was cut off may have brought things that are gone from the folder in use since. They must not come back, but nothing unknown is deleted. */
async function setAside(to: string, files: Record<string, Item>, links: string[]) {
  const found = await scan(to), aside = join(to, `set aside ${new Date().toISOString().slice(0, 19).replace(/:/g, ".")}`);
  for (const rel of [...found.files.keys(), ...found.links]) {
    if (files[rel] || links.includes(rel)) continue;
    if (rel.endsWith(PART)) { await rm(join(to, rel), { force: true }); continue; }
    await mkdir(dirname(join(aside, rel)), { recursive: true }); await rename(join(to, rel), join(aside, rel));
  }
  const dirs = new Set((await scan(home())).dirs);
  for (const d of found.dirs.reverse()) if (!dirs.has(d)) await rmdir(join(to, d)).catch(() => {});
}
/** Takes away what a move that did not finish has put into the new folder, and nothing else. */
async function undo(to: string, existed: boolean) {
  const found = await scan(to).catch(() => undefined), record = await readRecord(to);
  if (!found || record?.state !== "copying") return;
  const from = await scan(record.from).catch(() => undefined), ours = (rel: string) => from?.files.has(rel) || rel in record.files || rel.endsWith(PART);
  for (const rel of found.files.keys()) if (ours(rel)) await rm(join(to, rel), { force: true });
  for (const rel of found.links) if (from?.links.includes(rel)) await rm(join(to, rel), { force: true });
  await rm(join(to, RECORD), { force: true });
  for (const d of [...found.dirs.reverse(), ...(existed ? [] : [""])]) await rmdir(join(to, d)).catch(() => {});
}

export type MoveMode = /** Take everything along. */ "move" | /** Begin with an empty folder, or use another Cutroom folder; the old one is left alone. */ "switch";
/** Changes the Cutroom folder. `agreed`: the user has seen the warnings of checkFolder. When it fails or is stopped, the old folder is still the one in use. */
export async function changeFolder(input: string, mode: MoveMode, o: Progress & { agreed?: boolean } = {}): Promise<{ from: string; to: string; files: number; bytes: number }> {
  const check = await checkFolder(input), from = home();
  let { path: to } = check;
  if (check.problem) throw new Error(check.problem);
  if (check.warnings.length && !o.agreed) throw new Error(check.warnings.join(" "));
  if (mode === "move" && check.kind === "cutroom") throw new Error("There is a Cutroom folder already, and two are not mixed. Use that one as it is, or choose an empty place.");
  if (mode === "switch" && check.kind === "unfinished") throw new Error("An earlier move to this folder was cut off, so it is not complete. Move there again to complete it, or choose another place.");
  // Without a folder yet there is nothing to wait for, and none is made just to lock it.
  const patience = Date.now() + 3000;
  const heavy = await lstat(from).catch(orUndefined) ? await takeLock("heavy", { pollMs: 50, onWait: () => { if (Date.now() > patience) busy(); } }) : () => {};
  try {
    // Another window may have moved everything while this one waited.
    if (home() !== from) throw new Error("The Cutroom folder has just been changed somewhere else. Look at where it is now, and try again.");
    const again = await checkFolder(to);
    if (again.problem || again.kind !== check.kind) throw new Error(again.problem ?? "That folder has just changed. Look at it again.");
    const existed = !!await lstat(to).catch(orUndefined);
    await mkdir(to, { recursive: true });
    // As the disk itself spells it: projects hold full paths, and one place must not have two names.
    to = await realpath(to);
    if (mode === "switch") { await mkdir(join(to, "projects"), { recursive: true }); await mkdir(join(to, ".locks"), { recursive: true }); choose(from, to, false); return { from, to, files: 0, bytes: 0 }; }
    const olds = await spellings(from), save = (r: Record_) => writeJson(join(to, RECORD), r);
    await save({ from, state: "copying", files: {} });
    try {
      let files = await mirror(from, to, olds, {}, false, { ...(o.signal && { signal: o.signal }), report: (f, s) => o.report?.(f * 0.94, s) });
      // Now nobody else writes for a moment, and what has changed since is copied again.
      o.report?.(0.95, "Checking the last changes");
      const until = Date.now() + 15_000, release = await shut(from, { pollMs: 15, onWait: () => { if (Date.now() > until) throw new Error("Another Cutroom process keeps changing a project. Nothing was switched. Try again shortly."); } });
      try {
        files = await mirror(from, to, olds, files, true, o.signal ? { signal: o.signal } : {});
        if (check.kind === "unfinished") await setAside(to, files, (await scan(from)).links);
        o.report?.(0.97, "Changing the paths inside the projects");
        for (const rel of new Set([...await repoint(to, olds, Object.keys(files)), ...await restamp(from, to, olds, files)])) { const f = join(to, rel), s = await lstat(f), item = files[rel]; if (item) item.copy = { size: s.size, mtime: s.mtimeMs, hash: await hashOf(f) }; }
        await proof(from, to, olds);
        await mkdir(join(to, "projects"), { recursive: true }); await mkdir(join(to, ".locks"), { recursive: true });
        await save({ from, state: "copying", files });
        o.signal?.throwIfAborted();
        choose(from, to, true);
      } finally { release(); }
      await save({ from, state: "done", files }).catch(() => {});
      o.report?.(1, "Done");
      return { from, to, files: Object.keys(files).length, bytes: Object.values(files).reduce((n, f) => n + f.size, 0) };
    } catch (e) {
      if (home() === from) await undo(to, existed).catch(() => {});
      if (o.signal?.aborted) throw new Error("Stopped. Nothing was changed: your files are where they were.");
      throw e;
    }
  } finally { heavy(); }
}

// ---- The old folder

export type OldFolder = { path: string; files: number; bytes: number };
export type FolderState = {
  path: string;
  /** Who chose it. "fixed": CUTROOM_HOME, which cannot be changed here. */
  by: "fixed" | "chosen" | "default";
  /** Not there, such as when its disk is not connected. */
  missing: boolean;
  /** Left over from a move. */
  old?: OldFolder; earlier: string[]; settings: string;
};
export async function folderState(): Promise<FolderState> {
  const path = resolve(home()), s = fixedHome() ? {} : settings();
  const state: FolderState = { path, by: fixedHome() ? "fixed" : s.home ? "chosen" : "default", missing: !await stat(path).catch(() => undefined), earlier: [], settings: settingsFile() };
  for (const p of s.earlier ?? []) if (p !== path && p !== s.moved?.from && await isCutroomFolder(p)) state.earlier.push(p);
  if (s.moved?.to === path) {
    const r = await readRecord(path);
    // The switch had happened and the process ended before it could say so.
    if (r?.state === "copying" && r.from === s.moved.from) await writeJson(join(path, RECORD), { ...r, state: "done" });
    const found = await scan(s.moved.from).catch(() => undefined);
    if (found) state.old = { path: s.moved.from, files: found.files.size, bytes: found.bytes };
  }
  return state;
}
export const keepOldFolder = async () => { const { moved } = settings(); saveSettings(({ moved: _, ...s }) => s); if (moved) await rm(join(moved.to, RECORD), { force: true }); };
/** Deletes the folder that was moved away from, once each file in it is known to be in the new one. */
export async function removeOldFolder(o: Progress = {}): Promise<OldFolder> {
  if (fixedHome()) throw new Error(FIXED);
  const { moved } = settings(), to = home();
  if (!moved || moved.to !== to) throw new Error("There is no old folder to remove.");
  const { from } = moved, keep = (why: string): never => { throw new Error(`${why} The old folder was kept: ${from}`); };
  if (!await stat(from).catch(orUndefined)) { await keepOldFolder(); return { path: from, files: 0, bytes: 0 }; }
  if (await within(from, to) || await within(to, from)) keep("One of the two folders is inside the other.");
  const record = await readRecord(to);
  if (record?.from !== from) keep("The list of what was moved is missing, so it cannot be compared.");
  // Work that began before the move may still be going on in the old folder.
  const patience = Date.now() + 5000, busyThere = () => { if (Date.now() > patience) keep("Another Cutroom process is still working in it. Try again when it has finished."); };
  const locks: (() => void)[] = [], aside = join(from, ".cutroom-removing");
  try {
    locks.push(await holdHeavy(from, { pollMs: 50, onWait: busyThere })); locks.push(await shut(from, { pollMs: 15, onWait: busyThere }));
    // An earlier removal was cut off: what is left takes its place again and is compared like everything else.
    for (const n of await readdir(aside).catch(() => [] as string[])) if (!await lstat(join(from, n)).catch(orUndefined)) await rename(join(aside, n), join(from, n)); else keep(`Something new is in the way of what an earlier removal left in ${aside}.`);
    const found = await scan(from), olds = await spellings(from), files = record!.files;
    const changed: string[] = [], late: string[] = [], lost: string[] = [];
    for (const [rel, s] of found.files) { const f = files[rel]; if (!f) late.push(rel); else if (!untouched(f, s) && (f.size !== s.size || await hashOf(join(from, rel), o.signal) !== f.hash)) changed.push(rel); }
    if (changed.length) keep(`${plural(changed.length, "file")} in it changed after the move: ${some(changed)}. Another program still uses it, perhaps with CUTROOM_HOME set.`);
    // Finished after the move by a process that had begun before it.
    for (const rel of late) {
      const a = join(from, rel), b = join(to, rel);
      if (await lstat(b).catch(orUndefined)) { if (await hashOf(a) !== await hashOf(b)) keep(`"${rel}" was made in both folders after the move.`); continue; }
      const s = await lstat(a);
      await copyOne(a, b, s.mtimeMs, o.signal);
      if (await hashOf(a) !== await hashOf(b)) keep(`"${rel}" could not be copied to the new folder.`);
    }
    for (const rel of found.links) if (!await lstat(join(to, rel)).catch(orUndefined)) await linkOver(from, to, rel, olds);
    const now = await scan(to);
    for (const rel of now.links) { const at = resolve(dirname(join(to, rel)), await readlink(join(to, rel))), next = forward(at, olds, to); if (next) { await rm(join(to, rel), { force: true }); await symlink(next, join(to, rel)); } }
    await repoint(to, olds, now.files.keys());
    let done = 0;
    await pool([...found.files.keys()], 4, async (rel) => {
      o.signal?.throwIfAborted();
      const f = files[rel], s = await lstat(join(to, rel)).catch(orUndefined);
      // What was changed in the new folder since is newer. All else must still be what was copied.
      if (!s || f && s.size === f.copy.size && s.mtimeMs === f.copy.mtime && await hashOf(join(to, rel), o.signal) !== f.copy.hash) lost.push(rel);
      o.report?.(++done / found.files.size * 0.95, "Comparing once more");
    });
    if (lost.length) keep(`${plural(lost.length, "file")} of it ${lost.length === 1 ? "is" : "are"} no longer in the new folder: ${some(lost)}. If you deleted them yourself, delete the old folder by hand.`);
    o.signal?.throwIfAborted();
    o.report?.(0.97, "Removing the old folder");
    // Out of everyone's reach first, and then one more look: comparing took a while, and not every program asks for the locks.
    await mkdir(aside, { recursive: true });
    const taken: string[] = [];
    for (const n of OWN) if (await lstat(join(from, n)).catch(orUndefined)) { await rename(join(from, n), join(aside, n)); taken.push(n); }
    const then = await scan(aside), differs = [...new Set([...then.files.keys(), ...found.files.keys()])].filter((rel) => { const x = then.files.get(rel), y = found.files.get(rel); return !x || !y || !alike(x, y); });
    if (differs.length || then.links.length !== found.links.length) {
      for (const n of taken) if (!await lstat(join(from, n)).catch(orUndefined)) await rename(join(aside, n), join(from, n)); else keep(`Another program wrote to it just now. Part of it is in ${aside}.`);
      await rmdir(aside).catch(() => {});
      keep(`Another program wrote to it just now: ${some(differs)}.`);
    }
    try {
// Unlocked first, or a file locked in the Finder stops everything halfway.
      const clear = async (dir: string) => { if (process.platform === "darwin") await run("/usr/bin/find", ["-P", dir, "!", "-type", "l", "-flags", "+uchg", "-exec", "/usr/bin/chflags", "nouchg", "{}", "+"]).catch(() => {}); await rm(dir, { recursive: true, force: true }); };
      await clear(aside);
      for (const n of SPARE) await clear(join(from, n));
      for (const n of NOISE) await rm(join(from, n), { force: true });
    } catch (e) { throw new Error(`Everything is in the new folder, but the old one could not be removed completely (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Delete the rest by hand: ${from}`); }
    // Only when it is empty: things that are not Cutroom's stay.
    await rmdir(await realpath(from)).then(() => rm(from, { force: true }), () => {});
    await keepOldFolder();
    return { path: from, files: found.files.size, bytes: found.bytes };
  } finally { for (const f of locks.reverse()) f(); }
}
/** For lists: the home folder as ~. */
export const short = (path: string) => { const h = homedir(); return path === h ? "~" : path.startsWith(h + sep) ? `~${path.slice(h.length)}` : path; };
