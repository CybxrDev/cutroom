import { useEffect, useRef, useState } from "react";
import type { FolderCheck } from "../../src/core/folder.ts";
import type { FolderInfo } from "../../src/studio/types.ts";
import { api } from "./api.ts";

const size = (b: number) => b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`;
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const text = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Chooses where projects are kept. Moving copies first; the old folder goes only when the user asks for that afterwards. */
export function FolderDialog({ info, onInfo, onClose }: { info: FolderInfo; onInfo: (i: FolderInfo) => void; onClose: () => void }) {
  const d = useRef<HTMLDialogElement>(null), [path, setPath] = useState(""), [check, setCheck] = useState<FolderCheck>(), [problem, setProblem] = useState<string>();
  const [take, setTake] = useState(true), [agreed, setAgreed] = useState(false), [sure, setSure] = useState(false), [begun, setBegun] = useState(false);
  const { work, old } = info, running = work?.status === "running", said = begun || running ? work : undefined;
  useEffect(() => { d.current?.showModal(); }, []);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { api.folder().then(onInfo, () => {}); }, 400);
    return () => clearInterval(t);
  }, [running]);
  useEffect(() => {
    setCheck(undefined); setProblem(undefined); setAgreed(false);
    if (!path.trim()) return;
    let on = true;
    const t = setTimeout(() => { api.checkFolder(path).then((c) => { if (on) setCheck(c); }, (e) => { if (on) setProblem(text(e)); }); }, 350);
    return () => { on = false; clearTimeout(t); };
  }, [path]);
  const run = (f: () => Promise<FolderInfo>) => { setProblem(undefined); setBegun(true); f().then(onInfo, (e) => { setBegun(false); setProblem(text(e)); }); };
  const bad = check?.problem ?? problem, other = check?.kind === "cutroom", empty = check && !other && !check.files, moving = !!check && !other && !empty && take;
  const go = () => check && run(() => api.changeFolder(path, moving || check.kind === "unfinished" ? "move" : "switch", agreed));

  return <dialog ref={d} className="folder-dialog" aria-label="Where Cutroom keeps your files" onClose={onClose}>
    <div className="dialog-body">
      <h2>Where Cutroom keeps your files</h2>
      <p>Projects, finished videos and your own library items are in</p><code className="path">{info.path}</code>
      {info.by === "fixed" ? <p className="note-box">This place is set by <b>CUTROOM_HOME</b>, in your shell, your assistant’s settings or Cutroom’s .env file. It goes before a choice made here, so it can only be changed there.</p>
        : running ? <Working info={info} />
        : said?.status === "done" && said.what !== "remove" ? <div className="note-box is-good" role="status"><b>{said.what === "move" ? "Everything is in the new folder." : "Cutroom now uses this folder."}</b><p>{said.what === "move" ? "Each file was compared with the original. Your assistant uses the new folder from now on, without a restart." : "Your earlier folder was not touched. Choose it again here to go back."}</p></div>
        : said?.status === "done" ? <div className="note-box is-good" role="status"><b>The old folder is gone.</b></div>
        : said?.status === "failed" ? <div className="note-box is-bad" role="alert"><b>{said.what === "remove" ? "The old folder was not removed" : "The folder was not changed"}</b><p>{said.error}</p></div> : null}
      {!running && old && <div className="note-box old-folder"><p>The old folder is still there, with {count(old.files, "file")}, {size(old.bytes)}:</p><code className="path">{old.path}</code>
        {sure ? <><p>Cutroom first makes sure that every file in it is in the new folder. Then the old one is deleted for good.</p><div className="row"><button className="danger" onClick={() => { setSure(false); run(api.removeOldFolder); }}>Delete the old folder</button><button onClick={() => setSure(false)}>Not now</button></div></>
          : <div className="row"><button onClick={() => setSure(true)}>Remove the old folder…</button><button onClick={() => run(api.keepOldFolder)}>Keep it, stop asking</button></div>}</div>}
      {info.by !== "fixed" && !running && said?.status !== "done" && <form onSubmit={(e) => { e.preventDefault(); if (check && !bad) go(); }}>
        <label htmlFor="new-folder">Use another folder</label>
        <input id="new-folder" autoFocus spellCheck={false} autoComplete="off" placeholder="Full path, for example ~/Videos/Cutroom" value={path} onChange={(e) => setPath(e.target.value)} aria-describedby="folder-said" />
        {info.earlier.length > 0 && !path && <p className="earlier">Used before: {info.earlier.map((p) => <button type="button" key={p} onClick={() => setPath(p)}>{p}</button>)}</p>}
        <div id="folder-said" aria-live="polite">
          {bad && <p className="bad">{bad}</p>}
          {check && !bad && (other ? <p>There is a Cutroom folder here already, with {count(check.there, "project")}. Cutroom will use it as it is. Your present folder stays where it is, and nothing is mixed.</p>
            : check.kind === "unfinished" ? <p>A move to this folder was cut off. Moving again completes it: {count(check.files, "file")}, {size(check.bytes)}.</p>
            : empty ? <p>Cutroom will make this folder and use it.</p>
            : <div className="choices"><label><input type="radio" name="take" checked={take} onChange={() => setTake(true)} /><span><b>Move my files there</b><small>{count(check.projects, "project")}, {count(check.files, "file")}, {size(check.bytes)}. They are copied and compared first. The old folder stays until you remove it.</small></span></label>
              <label><input type="radio" name="take" checked={!take} onChange={() => setTake(false)} /><span><b>Start with an empty folder</b><small>Your present files stay where they are.</small></span></label></div>)}
          {!bad && check?.warnings.map((w) => <p key={w} className="caution">{w}</p>)}
          {!bad && !!check?.warnings.length && <label className="agree"><input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />Use it anyway</label>}
        </div>
        <div className="row"><button className="primary" disabled={!check || !!bad || check.warnings.length > 0 && !agreed}>{moving || check?.kind === "unfinished" ? "Move my files" : "Use this folder"}</button><button type="button" onClick={() => d.current?.close()}>Cancel</button></div>
      </form>}
      {(info.by === "fixed" || running || said?.status === "done") && <div className="row"><button className={running ? "" : "primary"} onClick={() => d.current?.close()}>{running ? "Close; it goes on" : "Done"}</button></div>}
    </div>
  </dialog>;
}
function Working({ info: { work } }: { info: FolderInfo }) {
  return <div className="note-box" role="status"><b>{work!.what === "remove" ? "Removing the old folder" : "Moving your files"}</b><p>{work!.stage || "Getting ready"}</p><progress value={work!.progress} />
    <div className="row"><button onClick={() => { api.stopFolder().catch(() => {}); }}>Stop</button><small>Until it is finished, the folder in use stays as it was.</small></div></div>;
}
