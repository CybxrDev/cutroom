import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dirname, "../..");
if (existsSync(join(REPO, ".env"))) process.loadEnvFile(join(REPO, ".env"));

export const home = () => process.env.CUTROOM_HOME || join(homedir(), "Movies", "Cutroom");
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
