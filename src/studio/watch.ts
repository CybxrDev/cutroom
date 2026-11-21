/** Reports which projects changed on disk, whichever process wrote them. */
import { mkdirSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join, sep } from "node:path";
import { home } from "../core/paths.ts";

const SHOWN = /^(project\.json|hits\.json|outputs\/[^/]+\/[^/]+\.json|analysis\/[^/]+\/transcript\.json)$/;
export function watchProjects(onChange: (projectIds: string[]) => void): () => void {
  const root = join(home(), "projects");
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined, retry: NodeJS.Timeout | undefined, watcher: FSWatcher | undefined, closed = false;

  const mark = (id: string) => {
    pending.add(id);
    timer ??= setTimeout(() => { timer = undefined; const ids = [...pending]; pending.clear(); onChange(ids); }, 80);
  };
  const start = () => {
    if (closed) return;
    const again = () => { watcher?.close(); watcher = undefined; clearTimeout(retry); retry = setTimeout(start, 1000); };
    try {
      mkdirSync(root, { recursive: true });
      watcher = watch(root, { recursive: true }, (_event, name) => {
        if (!name) return mark("*");
        const parts = name.toString().split(sep);
        // Only what the app shows: a project coming or going, its file, versions, notes and transcripts. A render writes many other files.
        if (parts.length === 1 || SHOWN.test(parts.slice(1).join("/"))) mark(parts[0]!);
      });
      watcher.on("error", again);
    } catch { again(); }
  };
  start();
  return () => { closed = true; clearTimeout(timer); clearTimeout(retry); watcher?.close(); };
}
