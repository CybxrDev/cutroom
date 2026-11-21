import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const REPO = resolve(import.meta.dirname, "../..");
if (existsSync(join(REPO, ".env"))) process.loadEnvFile(join(REPO, ".env"));

/** What the user chose for this computer. It lies outside the Cutroom folder, because it says where that folder is. */
export type Settings = {
  /** The Cutroom folder. Missing: the default one. */
  home?: string;
  /** Set after a move until the old folder is removed or given up. */
  moved?: { from: string; to: string; at: string };
  /** Folders used before, newest first. */
  earlier?: string[];
};
/** The usual place for settings on each system. CUTROOM_SETTINGS names another file, which tests need. */
export const settingsFile = () => process.env.CUTROOM_SETTINGS || join(process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Cutroom")
  : process.platform === "win32" ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Cutroom") : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cutroom"), "settings.json");

let read: { key: string; settings: Settings } | undefined;
/** Looked at on every call, so that processes already running follow when another one moves the folder. */
export function settings(): Settings {
  const file = settingsFile(), at = statSync(file, { throwIfNoEntry: false });
  if (!at) return {};
  const key = `${file}:${at.ino}:${at.mtimeMs}:${at.size}`;
  if (read?.key === key) return read.settings;
  // Going on with the default folder would look as if all projects were gone.
  const bad = () => new Error(`Cutroom's settings file is damaged: ${file}. It says where your projects are. Correct it, or delete it to go back to ${defaultHome()}.`);
  let s: Settings;
  try { s = JSON.parse(readFileSync(file, "utf8")) as Settings; } catch { throw bad(); }
  const text = (x: unknown) => typeof x === "string";
  if (!s || typeof s !== "object" || Array.isArray(s) || s.earlier !== undefined && !(Array.isArray(s.earlier) && s.earlier.every(text)) || s.moved !== undefined && !(s.moved && text(s.moved.from) && text(s.moved.to)) || s.home !== undefined && !(typeof s.home === "string" && isAbsolute(s.home))) throw bad();
  read = { key, settings: s };
  return s;
}
/** Replaces the settings in one step: whoever reads them sees the old ones or the new ones, also after a power cut. */
export function saveSettings(change: (s: Settings) => Settings) {
  const file = settingsFile(), tmp = `${file}.${process.pid}.tmp`;
  const next = change({ ...settings() });
  mkdirSync(dirname(file), { recursive: true });
  const f = openSync(tmp, "w", 0o600);
  try { writeFileSync(f, JSON.stringify(next, null, 2)); fsyncSync(f); } finally { closeSync(f); }
  renameSync(tmp, file);
}

export const defaultHome = () => join(homedir(), "Movies", "Cutroom");
/** Set by hand, in the shell, the assistant's settings or .env. It goes before the user's choice in setup and Studio. */
export const fixedHome = () => process.env.CUTROOM_HOME || undefined;
/** The Cutroom folder. Ask each time: it can change while a process runs. */
export const home = () => fixedHome() ?? settings().home ?? defaultHome();
const safe = (id: string) => {
  if (!/^[a-zA-Z0-9][\w-]{0,63}$/.test(id)) throw new Error(`Invalid id "${id}": use letters, digits, - and _.`);
  return id;
};
export const projectDir = (p: string) => join(home(), "projects", safe(p));
export const analysisDir = (p: string, media: string) => join(projectDir(p), "analysis", safe(media));
export const assetsDir = (p: string) => join(projectDir(p), "assets");
export const outputDir = (p: string, out: string) => join(projectDir(p), "outputs", safe(out));
/** Rendered pieces, safe to delete. Outside the project folder, so a project from someone else cannot bring its own. */
export const renderCacheDir = (p: string) => join(home(), "cache", "projects", safe(p));
export const versionName = (n: number) => `v${String(n).padStart(3, "0")}`;

export type LibraryKind = "scenes" | "styles" | "formats" | "rules";
export const userLibrary = (k: LibraryKind) => join(home(), "library", k);
/** User folder first, so a user item overrides a built-in with the same id. */
export const libraryDirs = (k: LibraryKind) => [userLibrary(k), join(REPO, "library", k)];
