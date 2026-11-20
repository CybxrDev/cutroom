import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { projectDir, versionName } from "../core/paths.ts";

/** A name every system and upload page takes: letters of any script stay, everything with a meaning to a file system goes. */
export function safeName(title: string, fallback = "video"): string {
  let s = title.normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}/\\:*?"<>|]+/gu, " ").replace(/\s+/g, " ").replace(/^[. ~-]+|[. ]+$/g, "");
  while (Buffer.byteLength(s) > 120) s = [...s].slice(0, -1).join("");
  s = s.replace(/[. ]+$/, "");
  return !s || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s) ? fallback : s;
}

const LEDGER = ".cutroom.json";
/** Where the finished files of a version go. */
export const exportDir = (project: string, output: string, version: number) => join(projectDir(project), "exports", `${output}-${versionName(version)}`);
/** That folder, once something has been published into it. */
export const publishedDir = async (project: string, output: string, version: number) => { const dir = exportDir(project, output, version); return await kindOf(join(dir, LEDGER)).catch(() => undefined) === "file" ? dir : undefined; };
const digest = (file: string) => new Promise<string>((done, fail) => { const h = createHash("sha256"); createReadStream(file).on("data", (b) => h.update(b)).on("end", () => done(h.digest("hex"))).on("error", fail); });
const kindOf = async (path: string) => { try { const s = await lstat(path); return s.isSymbolicLink() ? "link" : s.isDirectory() ? "folder" : "file"; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };

/**
 * One folder of finished files inside the project. It remembers what it wrote, so publishing again renews its own files, and a file that the
 * user added or changed stays: the new one then gets a number.
 */
export class Folder {
  readonly dir: string;
  private written: Record<string, string>;
  private constructor(dir: string, written: Record<string, string>) { this.dir = dir; this.written = written; }
  static async open(project: string, output: string, version: number): Promise<Folder> {
    const dir = exportDir(project, output, version);
    await mkdir(projectDir(project), { recursive: true });
    for (const d of [join(dir, ".."), dir]) { const kind = await kindOf(d); if (kind && kind !== "folder") throw new Error(`${d} is not an ordinary folder. Move it away, then publish again.`); await mkdir(d, { recursive: true }); }
    const written = await readFile(join(dir, LEDGER), "utf8").then((s) => { const v: unknown = JSON.parse(s); return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, h]) => typeof h === "string")) as Record<string, string> : {}; }).catch(() => ({}));
    return new Folder(dir, written);
  }
  /** Puts a finished file in place under `name`, which may be in a subfolder. Returns where it went. */
  async put(name: string, make: (partial: string) => Promise<void>): Promise<string> {
    const slash = name.lastIndexOf("/"), sub = slash < 0 ? "" : name.slice(0, slash), base = name.slice(slash + 1), dot = base.lastIndexOf("."), stem = dot > 0 ? base.slice(0, dot) : base, ext = dot > 0 ? base.slice(dot) : "";
    const at = join(this.dir, sub);
    if (at !== this.dir && !at.startsWith(this.dir + sep)) throw new Error("Internal error: a file outside the export folder.");
    if (sub) { const kind = await kindOf(at); if (kind && kind !== "folder") throw new Error(`${at} is not an ordinary folder. Move it away, then publish again.`); await mkdir(at, { recursive: true }); }
    const partial = join(at, `.${randomUUID()}${ext}`);
    try {
      await make(partial);
      for (let i = 1; ; i++) {
        const key = `${sub ? `${sub}/` : ""}${stem}${i > 1 ? ` ${i}` : ""}${ext}`, file = join(this.dir, key), kind = await kindOf(file);
        if (kind === undefined || kind === "file" && this.written[key] === await digest(file)) {
          this.written[key] = await digest(partial);
          await rename(partial, file);
          await writeFile(join(this.dir, LEDGER), JSON.stringify(this.written, null, 1));
          return file;
        }
      }
    } finally { await rm(partial, { force: true }); }
  }
  text(name: string, content: string) { return this.put(name, (f) => writeFile(f, content)); }
  /** Shares the disk space of the original where the disk can. */
  copy(name: string, from: string) { return this.put(name, (f) => copyFile(from, f, constants.COPYFILE_FICLONE)); }
  /** Removes this folder's own files from an earlier publish that go by another name now. Files that the user changed stay. */
  async tidy(keep: string[]) {
    for (const [key, hash] of Object.entries(this.written)) {
      const file = join(this.dir, key);
      if (key !== basename(key) || keep.includes(file)) continue;
      if (await kindOf(file) === "file" && await digest(file) === hash) await rm(file);
      delete this.written[key];
    }
    await writeFile(join(this.dir, LEDGER), JSON.stringify(this.written, null, 1));
  }
  /** A subfolder made as a whole, under a new name when the wanted one is taken. */
  async folder(name: string): Promise<string> {
    for (let i = 1; ; i++) { const dir = join(this.dir, `${name}${i > 1 ? ` ${i}` : ""}`); if (await kindOf(dir) === undefined) { await mkdir(dir); return dir; } }
  }
}
