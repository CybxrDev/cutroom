/** The question "where should Cutroom keep your files?" in `cutroom setup`. Nothing is asked, and nothing changes, when no person is at the keyboard and no folder is given. */
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { changeFolder, checkFolder, folderState, removeOldFolder, short, sizeText } from "./folder.ts";
import { fixedHome, home } from "./paths.ts";

export type FolderOptions = { /** --folder */ folder?: string; /** --remove-old-folder */ removeOld?: boolean; /** --yes: accept warnings. */ yes?: boolean };

export async function setupFolder(say: (line: string) => void, o: FolderOptions = {}): Promise<void> {
  const person = !!process.stdin.isTTY && !!process.stdout.isTTY;
  if (fixedHome()) {
    if (o.folder !== undefined) throw new Error(`CUTROOM_HOME is set to ${home()}, and it goes before any other choice. Change it there, or remove it and run this again.`);
    say(`Your files are in ${short(home())}, set by CUTROOM_HOME.`);
  }
  const stop = new AbortController(), onStop = () => stop.abort(new Error("Stopped. Your files are still in the old folder, and nothing is missing there."));
  const input = person ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  // Ctrl+D or Ctrl+C at a question ends setup instead of leaving it waiting.
  const ask = (q: string) => new Promise<string>((ok, bad) => { const end = () => bad(new Error("Setup was stopped.")); input!.once("close", end); input!.question(q).then((a) => { input!.off("close", end); ok(a.trim()); }, bad); });
  const yes = async (q: string) => /^y(es)?$/i.test(await ask(`${q} [y/N] `));
  const work = async <T>(f: (p: { signal: AbortSignal; report: (n: number, stage: string) => void }) => Promise<T>) => {
    let last = ""; process.once("SIGINT", onStop); input?.on("SIGINT", onStop);
    try { return await f({ signal: stop.signal, report: (_, stage) => { const s = stage.replace(/\d+ ?%?$/, "").trim(); if (s !== last) say(`  ${last = s}`); } }); } finally { process.off("SIGINT", onStop); input?.off("SIGINT", onStop); }
  };
  const change = async (path: string, asking: boolean) => {
    const c = await checkFolder(path);
    if (c.problem) throw new Error(c.problem);
    for (const w of c.warnings) say(`Note: ${w}`);
    if (c.warnings.length && !o.yes && !(asking && await yes("Use it anyway?"))) { if (asking) return false; throw new Error("Nothing was changed. Add --yes to use this folder anyway."); }
    const from = home(), move = c.files > 0 && c.kind !== "cutroom" && (!asking || !/^n/i.test(await ask(`Move your ${c.projects} project${c.projects === 1 ? "" : "s"} there (${c.files} file${c.files === 1 ? "" : "s"}, ${sizeText(c.bytes)})? They are copied and compared first. [Y/n] `)));
    await work((p) => changeFolder(path, move ? "move" : "switch", { ...p, agreed: true }));
    say(`Cutroom now keeps your files in ${short(home())}.${move || !c.files ? "" : ` What you had stays in ${short(from)}.`}`);
    return true;
  };
  try {
    if (!fixedHome()) {
      if (o.folder !== undefined) await change(o.folder, false);
      else if (person) for (;;) {
        const answer = await ask(`\nWhere should Cutroom keep your projects and finished videos?\nPress Return for ${short(home())}, or type another folder: `);
        if (!answer) break;
        try { if (await change(answer, true)) break; } catch (e) { if (stop.signal.aborted || (e as Error).message === "Setup was stopped.") throw e; say((e as Error).message); }
      }
    }
    const { old } = await folderState();
    if (o.removeOld && !old) say("There is no old folder to remove.");
    if (!old || !existsSync(old.path)) return;
    if (o.removeOld || person && await yes(`The old folder is still there: ${short(old.path)} (${sizeText(old.bytes)}). Delete it?`)) {
      const gone = await work((p) => removeOldFolder(p)); say(`Removed the old folder ${short(gone.path)}.`);
    } else say(`The old folder is still there: ${short(old.path)}. To delete it: cutroom setup --remove-old-folder`);
  } finally { input?.close(); }
}
