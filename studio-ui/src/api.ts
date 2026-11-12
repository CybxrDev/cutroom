import type { Note } from "../../src/core/schema.ts";
import type { Library, NoteDraft, NotePatch, NoteView, Quality, VersionView } from "../../src/studio/types.ts";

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
  prompt: (p: string, o: string) => call<{ text: string; open: number }>(`projects/${p}/outputs/${o}/prompt`),
  addNote: (v: Ref, d: NoteDraft) => call<NoteView>(`${version(v)}/notes`, "POST", d),
  restoreNote: (v: Ref, { version: _on, ...restore }: NoteView) => call<NoteView>(`${version(v)}/notes`, "POST", { restore: restore satisfies Note }),
  editNote: (v: Ref, id: string, d: NotePatch) => call<NoteView>(`${version(v)}/notes/${id}`, "PATCH", d),
  deleteNote: (v: Ref, id: string) => call<NoteView>(`${version(v)}/notes/${id}`, "DELETE"),
  render: (v: Ref, quality: Quality) => call(`${version(v)}/render`, "POST", { quality }),
};
