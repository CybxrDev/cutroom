import type { Note } from "../../src/core/schema.ts";
import type { FolderCheck, MoveMode } from "../../src/core/folder.ts";
import type { FolderInfo, HitAnswer, Library, NoteDraft, NotePatch, NoteView, Quality, ShelfItem, VersionView } from "../../src/studio/types.ts";

export type Ref = { p: string; o: string; n: number };
const version = ({ p, o, n }: Ref) => `projects/${p}/outputs/${o}/versions/${n}`;

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api/${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }) });
  } catch { throw new Error("Studio is not running. Ask your agent to open it again."); }
  const data = await r.json().catch(() => ({ error: `The server answered ${r.status}.` })) as T & { error?: string };
  if (!r.ok) throw new Error(data.error ?? `The server answered ${r.status}.`);
  return data;
}
export const api = {
  library: () => call<Library>("library"),
  view: (v: Ref) => call<VersionView>(version(v)),
  notes: (p: string, o: string) => call<NoteView[]>(`projects/${p}/outputs/${o}/notes`),
  prompt: (p: string, o: string) => call<{ text: string; open: number; hits: number }>(`projects/${p}/outputs/${o}/prompt`),
  addNote: (v: Ref, d: NoteDraft) => call<NoteView>(`${version(v)}/notes`, "POST", d),
  restoreNote: (v: Ref, { version: _on, ...restore }: NoteView) => call<NoteView>(`${version(v)}/notes`, "POST", { restore: restore satisfies Note }),
  editNote: (v: Ref, id: string, d: NotePatch) => call<NoteView>(`${version(v)}/notes/${id}`, "PATCH", d),
  deleteNote: (v: Ref, id: string) => call<NoteView>(`${version(v)}/notes/${id}`, "DELETE"),
  shelf: () => call<ShelfItem[]>("shelf"),
  folder: () => call<FolderInfo>("folder"),
  checkFolder: (path: string) => call<FolderCheck>("folder/check", "POST", { path }),
  changeFolder: (path: string, mode: MoveMode, agreed: boolean) => call<FolderInfo>("folder/move", "POST", { path, mode, agreed }),
  stopFolder: () => call<FolderInfo>("folder/stop", "POST", {}),
  removeOldFolder: () => call<FolderInfo>("folder/remove", "POST", {}),
  keepOldFolder: () => call<FolderInfo>("folder/keep", "POST", {}),
  hits: (v: Ref) => call<HitAnswer>(`${version(v)}/hits`),
  addHit: (v: Ref, t: number) => call<HitAnswer>(`${version(v)}/hits`, "POST", { t }),
  changeHit: (v: Ref, id: string, t: number, strong?: boolean) => call<HitAnswer>(`${version(v)}/hits/${id}`, "PATCH", { t, strong }),
  deleteHit: (v: Ref, id: string) => call<HitAnswer>(`${version(v)}/hits/${id}`, "DELETE"),
  render: (v: Ref, quality: Quality) => call(`${version(v)}/render`, "POST", { quality }),
};
