import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, RefObject } from "react";
import type { Rect } from "../../src/core/schema.ts";
import type { ChangeEvent, Library, NoteView, OutputSummary, Quality, VersionView } from "../../src/studio/types.ts";
import { api } from "./api.ts";
import type { Ref } from "./api.ts";
import { Composer } from "./Composer.tsx";
import type { Draft } from "./Composer.tsx";
import { Transport, VideoBar } from "./Controls.tsx";
import { Edge, LayoutButtons, PARTS, useLayout } from "./layout.tsx";
import { Notes, Transcript } from "./Panel.tsx";
import { player } from "./player.ts";
import { keyOf, Rail } from "./Rail.tsx";
import { Stage } from "./Stage.tsx";
import { Timeline } from "./Timeline.tsx";
import { byTime, clamp, clock, isTyping, latest, nearestMoment, sameMoment } from "./util.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const DRAFTS = "cutroom-drafts";
/** Below this width the page scrolls and the list is a drawer, as in style.css. */
const narrow = () => matchMedia("(max-width: 860px)").matches;
const savedDrafts = (): Record<string, Draft> => { try { return JSON.parse(sessionStorage.getItem(DRAFTS) ?? "{}"); } catch { return {}; } };
/** Keeps the old object when nothing changed, so an unrelated update does not redraw the page. */
const keep = <T,>(next: T) => (old: T | undefined) => JSON.stringify(old) === JSON.stringify(next) ? old : next;

/** The address, or else the newest version of the most recently edited output. */
function resolveRef(lib: Library, hash: string): { ref?: Ref; t?: number } {
  const [path = "", query] = hash.replace(/^#\/?/, "").split("?");
  const [p, o, n] = path.split("/");
  const usable = lib.projects.flatMap((x) => x.outputs.filter((y) => y.versions.length).map((y) => ({ p: x.id, o: y })));
  const at = (x: { p: string; o: OutputSummary }, v = latest(x.o)!.n): Ref => ({ p: x.p, o: x.o.id, n: v });
  const hit = usable.find((x) => x.p === p && x.o.id === o);
  const t = Number(new URLSearchParams(query).get("t") ?? NaN);
  if (hit) return { ref: at(hit, hit.o.versions.some((v) => v.n === Number(n)) ? Number(n) : undefined), ...(Number.isFinite(t) && { t }) };
  const inProject = usable.filter((x) => x.p === p);
  const newest = (inProject.length ? inProject : usable).sort((a, b) => latest(b.o)!.createdAt.localeCompare(latest(a.o)!.createdAt))[0];
  return newest ? { ref: at(newest) } : {};
}

export function App() {
  const [library, setLibrary] = useState<Library>();
  const [problem, setProblem] = useState<string>();
  const [offline, setOffline] = useState(false);
  const [current, setCurrent] = useState<Ref>();
  const [view, setView] = useState<VersionView>();
  const [viewProblem, setViewProblem] = useState<string>();
  const [notes, setNotes] = useState<NoteView[]>();
  const [selected, setSelected] = useState<string>();
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [other, setOther] = useState<{ n: number; view: VersionView }>();
  const [sync, setSync] = useState<"moment" | "time">("moment");
  const [hear, setHear] = useState<"lead" | "second">("lead");
  const [tab, setTab] = useState<"notes" | "transcript">("notes");
  const [zoom, setZoomRaw] = useState(1);
  const [rail, setRail] = useState(false);
  const layout = useLayout();
  const [full, setFull] = useState(false);
  const [drafts, setDrafts] = useState(savedDrafts);
  const [saveProblem, setSaveProblem] = useState<string>();
  const [toast, setToast] = useState<{ text: string; undo?: () => void }>();
  const [fallback, setFallback] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null), help = useRef<HTMLDialogElement>(null);

  const key = current && keyOf(current);
  const draft: Draft = (key && drafts[key]) || { text: "" };
  const draftRef = useRef(draft); draftRef.current = draft;
  const currentRef = useRef(current); currentRef.current = current;
  const setDraft = useCallback((d: Draft | undefined) => {
    const k = currentRef.current && keyOf(currentRef.current);
    if (!k) return;
    draftRef.current = d ?? { text: "" };
    setDrafts(({ [k]: _old, ...rest }) => d ? { ...rest, [k]: d } : rest);
  }, []);
  useEffect(() => { try { sessionStorage.setItem(DRAFTS, JSON.stringify(drafts)); } catch { /* A draft that cannot be stored still works until reload. */ } }, [drafts]);

  // Data. The files are the truth: every change on disk triggers a reload.
  const loadLibrary = useCallback(async () => {
    try { setLibrary(keep(await api.library())); setProblem(undefined); } catch (e) { setProblem(message(e)); }
  }, []);
  const isCurrent = (r: Ref) => !!currentRef.current && keyOf(currentRef.current) === keyOf(r);
  const loadNotes = useCallback(async () => {
    const r = currentRef.current;
    if (!r) return;
    const next = await api.notes(r.p, r.o).catch(() => undefined);
    if (next && currentRef.current?.p === r.p && currentRef.current.o === r.o) setNotes(keep(next));
  }, []);
  const loadView = useCallback(async () => {
    const r = currentRef.current;
    if (!r) return;
    try { const next = await api.view(r); if (isCurrent(r)) { setView(keep(next)); setViewProblem(undefined); } }
    catch (e) { if (isCurrent(r)) setViewProblem(message(e)); }
  }, []);

  const known = useRef<Set<string>>(undefined);
  useEffect(() => {
    if (!library) return;
    const all = library.projects.flatMap((p) => p.outputs.flatMap((o) => o.versions.map((v) => keyOf({ p: p.id, o: o.id, n: v.n }))));
    const added = known.current ? all.filter((k) => !known.current!.has(k)) : [];
    known.current = new Set(all);
    if (added.length) setFresh((f) => new Set([...f, ...added]));
    const r = currentRef.current;
    if (!r || !all.includes(keyOf(r))) { const next = resolveRef(library, location.hash); if (next.t !== undefined) player.time = next.t; setCurrent(next.ref); }
  }, [library]);

  useEffect(() => {
    loadLibrary();
    const events = new EventSource("/api/events");
    let timer: ReturnType<typeof setTimeout> | undefined;
    events.addEventListener("hello", () => { clearTimeout(timer); timer = undefined; setOffline(false); loadLibrary(); loadNotes(); loadView(); });
    events.addEventListener("progress", loadLibrary);
    events.addEventListener("change", (e) => {
      const { projects } = JSON.parse((e as MessageEvent<string>).data) as ChangeEvent;
      loadLibrary();
      if (projects.includes("*") || projects.includes(currentRef.current?.p ?? "")) { loadNotes(); loadView(); }
    });
    events.onerror = () => { timer ??= setTimeout(() => setOffline(true), 1500); };
    const onHash = () => { api.library().then((lib) => { const { ref, t } = resolveRef(lib, location.hash); if (ref) { setCurrent((old) => old && keyOf(old) === keyOf(ref) ? old : ref); if (t !== undefined) player.seek(t); } }).catch(() => {}); };
    addEventListener("hashchange", onHash);
    return () => { events.close(); clearTimeout(timer); removeEventListener("hashchange", onHash); };
  }, [loadLibrary, loadNotes, loadView]);

  useEffect(() => {
    if (!key || !current) return;
    const sameOutput = view?.projectId === current.p && view.outputId === current.o;
    if (!sameOutput || view.n !== current.n) setView(undefined);
    if (!sameOutput) setNotes(undefined);
    setViewProblem(undefined); setSaveProblem(undefined);
    if (location.hash.split("?")[0] !== `#/${key}`) history.replaceState(null, "", `#/${key}`);
    setFresh((f) => { if (!f.has(key)) return f; const next = new Set(f); next.delete(key); return next; });
    loadView(); loadNotes();
  }, [key]);

  const project = library?.projects.find((p) => p.id === current?.p), output = project?.outputs.find((o) => o.id === current?.o);
  const version = output?.versions.find((v) => v.n === current?.n);
  useEffect(() => { document.title = output ? `${output.title} v${current!.n} · Cutroom` : "Cutroom Studio"; }, [output?.title, current?.n]);
  useEffect(() => { if (view) player.configure(view.fps, view.duration); }, [view]);
  useEffect(() => {
    if (!view || !other) return player.compare((t) => t, "lead");
    player.compare((t) => sync === "moment" ? sameMoment(view, other.view, t) : t < other.view.duration ? t : undefined, hear);
  }, [view, other, sync, hear]);

  const go = useCallback((r: Ref) => {
    const old = currentRef.current;
    player.pause();
    if (!old || old.p !== r.p || old.o !== r.o) player.seek(0);
    setOther((o) => old && old.p === r.p && old.o === r.o && o?.n !== r.n ? o : undefined);
    setSelected(undefined); setRail(false); setCurrent(r);
  }, []);
  const compareWith = useCallback(async (n: number | undefined) => {
    const r = currentRef.current;
    if (!r || n === undefined) return void setOther(undefined);
    try { const v = await api.view({ ...r, n }); if (isCurrent(r)) setOther({ n, view: v }); return v; }
    catch (e) { setToast({ text: message(e) }); return undefined; }
  }, []);

  // Notes
  const here = useMemo(() => (notes ?? []).filter((n) => n.version === current?.n).sort(byTime), [notes, current?.n]);
  const numbers = useMemo(() => new Map(here.map((n, i) => [n.id, i + 1])), [here]);
  const compose = () => input.current?.focus();
  /** Fixes the moment the user is reacting to. Playback resumes once the note is saved. */
  const begin = () => {
    if (draftRef.current.mark) return;
    const resume = player.playing;
    player.pause();
    setDraft({ ...draftRef.current, mark: { start: player.time }, resume });
  };
  const newNote = () => {
    const d = draftRef.current;
    if (d.mark && !d.text && d.mark.end === undefined && !d.rect && !d.editing) setDraft(undefined);
    begin(); compose();
  };
  /** Marking something new while editing another version's note starts a new note instead. */
  const base = () => { const d = draftRef.current; return d.editing && d.editing.version !== currentRef.current?.n ? { text: "" } : d; };
  const setMark = (mark: { start: number; end?: number } | undefined, done: boolean) => {
    if (mark) setDraft({ ...base(), mark });
    if (done) compose();
  };
  const setRect = (rect: Rect | undefined, done: boolean) => {
    const d = base();
    if (rect) setDraft({ ...d, mark: d.editing || d.mark?.end !== undefined ? d.mark : { start: player.time }, rect });
    if (done) compose();
  };
  const cancel = () => { const { resume } = draftRef.current; setDraft(undefined); setSaveProblem(undefined); input.current?.blur(); if (resume) player.play(); };
  const leave = () => { const d = draftRef.current; if (!d.text.trim() && !d.rect && d.mark?.end === undefined && !d.editing) setDraft(undefined); };
  const save = async () => {
    const d = draftRef.current, r = currentRef.current, text = d.text.trim();
    if (!r || !text) return;
    const start = d.mark?.start ?? player.time, end = d.mark?.end ?? null, rect = d.rect ?? null;
    // Let go at once, so the next key already means playback or a new note. A failed save puts the words back.
    setSaveProblem(undefined); setDraft(undefined); setTab("notes"); input.current?.blur();
    if (d.resume) player.play();
    try {
      const e = d.editing;
      const note = !e ? await api.addNote(r, { start, end, rect, text })
        : await api.editNote({ ...r, n: e.version }, e.id, e.version === r.n ? { start, end, rect, text } : { text });
      setNotes((all) => [...(all ?? []).filter((x) => x.id !== note.id || x.version !== note.version), note]);
      if (!draftRef.current.mark) setSelected(note.id);
    } catch (e) {
      setSaveProblem(message(e));
      setDrafts((all) => { const typed = all[keyOf(r)]?.text; return { ...all, [keyOf(r)]: { ...d, resume: false, text: typed ? `${d.text}\n${typed}` : d.text } }; });
    }
  };
  const pick = async (n: NoteView) => {
    setSelected(n.id); player.pause();
    if (n.version === view?.n) return player.seek(n.start);
    const from = current && await api.view({ ...current, n: n.version }).catch(() => undefined);
    if (from && view) player.seek(nearestMoment(from, view, n.start));
  };
  const edit = (n: NoteView) => {
    setSelected(n.id); player.pause(); setSaveProblem(undefined);
    if (n.version === view?.n) player.seek(n.start);
    setDraft({ text: n.text, mark: { start: n.start, end: n.end }, rect: n.rect, editing: n });
    requestAnimationFrame(() => { compose(); input.current?.select(); });
  };
  const undo = useRef<() => void>(undefined);
  const act = async (work: () => Promise<unknown>) => { try { await work(); await loadNotes(); } catch (e) { setToast({ text: message(e) }); } };
  const remove = (n: NoteView) => act(async () => {
    const at = { ...current!, n: n.version };
    await api.deleteNote(at, n.id);
    if (draftRef.current.editing?.id === n.id) setDraft(undefined);
    undo.current = () => { undo.current = undefined; setToast(undefined); act(() => api.restoreNote(at, n)); };
    setToast({ text: "Note deleted", undo: undo.current });
  });
  const reopen = (n: NoteView) => act(() => api.editNote({ ...current!, n: n.version }, n.id, { status: "open" }));
  const before = async (n: NoteView) => {
    setSelected(n.id); setSync("moment");
    const from = await compareWith(n.version);
    if (from && view) player.seek(nearestMoment(from, view, n.start));
  };
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(undefined), toast.undo ? 8000 : 5000); return () => clearTimeout(t); }, [toast]);

  const openCount = (notes ?? []).filter((n) => n.status === "open").length;
  const copyPrompt = async () => {
    const text = api.prompt(current!.p, current!.o).then((p) => p.text);
    try {
      // A promise inside the clipboard item keeps Safari's permission from the click.
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
      setToast({ text: "Copied. Paste it to your agent." });
    } catch { await text.then(setFallback, (e: unknown) => setToast({ text: message(e) })); }
  };
  const startRender = (quality: Quality) => act(async () => { await api.render(current!, quality); await loadLibrary(); });
  const setZoom = useCallback((z: number) => setZoomRaw(clamp(z, 1, 60)), []);

  const compareOptions = output?.versions.filter((v) => v.n !== current?.n).toReversed() ?? [];
  const toggleCompare = () => compareWith(other ? undefined : (compareOptions.find((v) => v.n < current!.n && v.video) ?? compareOptions.find((v) => v.video))?.n);
  const hop = (d: 1 | -1) => {
    const i = here.findIndex((n) => n.id === selected);
    const next = i >= 0 ? here[clamp(i + d, 0, here.length - 1)] : d > 0 ? here.find((n) => n.start >= player.time) ?? here[0] : here.findLast((n) => n.start <= player.time) ?? here.at(-1);
    if (next) pick(next);
  };

  // The whole page goes fullscreen, so notes, messages and keys work there too. Where a browser refuses, the video fills the window.
  const toggleFull = () => {
    setFull(!full);
    if (full) { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); return; }
    // Chrome can leave Escape to the page, so it cancels a note first. Holding it still leaves fullscreen.
    const keys = (navigator as { keyboard?: { lock?: (codes: string[]) => Promise<void> } }).keyboard;
    document.documentElement.requestFullscreen?.().then(() => keys?.lock?.(["Escape"])).catch(() => {});
  };
  useEffect(() => {
    const change = () => { if (!document.fullscreenElement) setFull(false); };
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);

  // Keyboard. One listener that always sees the latest state.
  const onKey = useRef<(e: KeyboardEvent) => void>(undefined);
  onKey.current = (e) => {
    if (e.defaultPrevented || isTyping(e.target) || help.current?.open || fallback !== undefined) return;
    if (e.key === "Escape" && full && !draftRef.current.mark) return toggleFull();
    if (!view) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "z" && undo.current) { e.preventDefault(); return undo.current(); }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const picked = notes?.find((n) => n.id === selected);
    const frame = e.shiftKey ? Math.round(view.fps) : 1;
    const run: Record<string, () => void> = {
      " ": () => player.toggle(), k: () => player.toggle(), j: () => player.shuttle(-1), l: () => player.shuttle(1),
      ArrowLeft: () => player.step(-frame), ArrowRight: () => player.step(frame), ArrowUp: () => hop(-1), ArrowDown: () => hop(1),
      Home: () => { player.pause(); player.seek(0); }, End: () => { player.pause(); player.seek(view.duration); },
      n: newNote,
      "[": () => { player.pause(); const end = draftRef.current.mark?.end; setMark({ start: player.time, end: end !== undefined && end > player.time ? end : undefined }, false); },
      "]": () => { player.pause(); const s = draftRef.current.mark?.start, t = player.time; setMark({ start: s !== undefined && s < t ? s : Math.max(0, t - 1), end: t || 1 / view.fps }, true); },
      r: () => { if (!version?.video) return; player.pause(); setRect(draftRef.current.rect ?? { x: 0.3, y: 0.4, w: 0.4, h: 0.2 }, false); requestAnimationFrame(() => document.querySelector<HTMLElement>(".region.draft")?.focus()); },
      e: () => { if (picked) edit(picked); }, Delete: () => { if (picked) remove(picked); }, Backspace: () => { if (picked) remove(picked); },
      c: () => { toggleCompare(); }, t: () => { setTab(tab === "notes" ? "transcript" : "notes"); layout.show("panel", true); },
      f: () => { if (version?.video || full) toggleFull(); }, "<": () => player.changeSpeed(-1), ">": () => player.changeSpeed(1),
      ...(!full && Object.fromEntries(PARTS.map(({ part, key: k }) => [k, () => part === "rail" && narrow() ? setRail(!rail) : layout.toggle(part)]))),
      m: () => player.toggleMute(),
      "=": () => setZoom(zoom * 1.6), "+": () => setZoom(zoom * 1.6), "-": () => setZoom(zoom / 1.6), "?": () => help.current?.showModal(),
      Escape: () => { if (rail) setRail(false); else if (draftRef.current.mark) cancel(); else if (other) setOther(undefined); else setSelected(undefined); },
    };
    const f = run[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!f || (e.target instanceof HTMLButtonElement && e.key === " ")) return;
    e.preventDefault(); f();
  };
  useEffect(() => {
    const down = (e: KeyboardEvent) => onKey.current?.(e);
    // A clicked button gives focus back, so Space goes on meaning play. Keyboard focus is left alone.
    const click = (e: MouseEvent) => { if (e.detail > 0) (e.target as HTMLElement).closest?.("button")?.blur(); };
    addEventListener("keydown", down); addEventListener("click", click);
    return () => { removeEventListener("keydown", down); removeEventListener("click", click); };
  }, []);

  if (!library) return <main className="page-message">{problem ? <><strong>Studio could not load your projects</strong><p>{problem}</p><button className="primary" onClick={() => loadLibrary()}>Try again</button></> : <p className="quiet-in">Loading your projects…</p>}</main>;

  const newer = output?.versions.findLast((v) => v.n > (current?.n ?? 0) && fresh.has(keyOf({ ...current!, n: v.n })));
  const second = other && output?.versions.find((v) => v.n === other.n);
  const foreignEdit = !!draft.editing && draft.editing.version !== current?.n;
  const { sizes, shows } = layout, bar = full || !shows("timeline"), chosen = here.find((n) => n.id === selected);
  const frame = { ...(sizes.rail && { "--rail": `${sizes.rail}px` }), ...(sizes.panel && { "--panel": `${sizes.panel}px` }), ...(view && { "--ratio": view.width / view.height }) } as CSSProperties;
  return (
    <div className={`app ${full ? "is-full" : ""} ${shows("rail") ? "" : "no-rail"} ${shows("panel") ? "" : "no-panel"} ${view && view.width / view.height < 0.8 && !other ? "is-tall" : ""}`} style={frame}>
      {offline && <div className="offline" role="alert">Studio has stopped. Saved notes are safe. Ask your agent to open Studio again; this page reconnects by itself.</div>}
      <header className="topbar">
        <button className="rail-toggle" aria-expanded={rail} onClick={() => setRail(!rail)}>Versions</button>
        <h1>{output ? <>{output.title} <b>v{current!.n}</b></> : "Cutroom"}</h1>
        {version && <p title={version.summary}>{version.summary}</p>}
        <span className="grow" />
        {output && compareOptions.length > 0 && (
          <div className="compare">
            <label>Compare with <select value={other?.n ?? ""} onChange={(e) => { compareWith(e.target.value ? Number(e.target.value) : undefined); e.target.blur(); }}>
              <option value="">nothing</option>{compareOptions.map((v) => <option key={v.n} value={v.n} disabled={!v.video}>v{v.n}{v.video ? "" : " (not rendered)"}</option>)}
            </select></label>
            {other && <>
              <label>Match <select value={sync} onChange={(e) => { setSync(e.target.value as typeof sync); e.target.blur(); }}><option value="moment">same moment</option><option value="time">same time</option></select></label>
              <label>Hear <select value={hear} onChange={(e) => { setHear(e.target.value as typeof hear); e.target.blur(); }}><option value="lead">v{current!.n}</option><option value="second">v{other.n}</option></select></label>
            </>}
          </div>
        )}
        {version?.published && <CopyFolder key={version.published} path={version.published} />}
        {version?.video && <a className="download" href={`${version.video.url}&download`} download>Download</a>}
        <LayoutButtons layout={layout} />
        <button className="help-button" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" onClick={() => help.current?.showModal()}>?</button>
      </header>

      {rail && <div className="scrim" onClick={() => setRail(false)} />}
      <aside id="part-rail" className={`rail ${rail ? "is-open" : ""}`}><Rail library={library} current={current} fresh={fresh} go={go} /></aside>
      <Edge part="rail" layout={layout} />

      {!current || !output || !version ? <main className="page-message"><FirstRun library={library} /></main>
        : viewProblem ? <main className="page-message"><strong>v{current.n} could not be opened</strong><p>{viewProblem}</p><button className="primary" onClick={() => loadView()}>Try again</button></main>
        : !view || view.n !== current.n ? <main className="page-message"><p className="quiet-in">Loading v{current.n}…</p></main> : <>
          <main className="centre">
            <Stage key={key} lead={{ view, version }} second={other && second && { view: other.view, version: second }} notes={here} numbers={numbers} selected={selected}
              rect={foreignEdit ? undefined : draft.rect} onRect={setRect} onPick={pick} onRender={library.canRender ? startRender : undefined} onFull={toggleFull}>
              {newer && <div className="arrival" role="status">v{newer.n} {newer.video ? "is ready" : "was created"}
                <button className="primary" onClick={() => { go({ ...current, n: newer.n }); player.seek(0); }}>{newer.video ? "Watch it" : "Open it"}</button>
                <button aria-label="Dismiss" onClick={() => setFresh((f) => { const x = new Set(f); x.delete(keyOf({ ...current, n: newer.n })); return x; })}>×</button></div>}
              {bar && <VideoBar view={view} disabled={!version.video} full={full} notes={here} numbers={numbers} mark={foreignEdit ? undefined : draft.mark}
                spoken={full || !shows("panel") ? chosen : undefined} onPick={pick} onFull={toggleFull} onNote={newNote} />}
            </Stage>
            {!bar && <Transport view={view} disabled={!version.video} zoom={zoom} setZoom={setZoom} onFull={toggleFull} onHide={() => layout.show("timeline", false)} />}
            <Composer draft={draft} view={view} timeline={shows("timeline")} input={input} error={saveProblem} onChange={setDraft} onBegin={begin} onSave={save} onCancel={cancel} onLeave={leave} />
            <Edge part="timeline" layout={layout} />
            {shows("timeline") && <Timeline height={sizes.timeline} view={view} notes={here} numbers={numbers} selected={selected} mark={foreignEdit ? undefined : draft.mark} zoom={zoom} setZoom={setZoom} onMark={setMark} onPick={pick} />}
          </main>
          <Edge part="panel" layout={layout} />
          <aside id="part-panel" className="panel" aria-label="Notes and transcript">
            <div className="tabs" role="tablist">
              <button role="tab" aria-selected={tab === "notes"} onClick={() => setTab("notes")}>Notes{openCount > 0 && <span className="count">{openCount}</span>}</button>
              <button role="tab" aria-selected={tab === "transcript"} onClick={() => setTab("transcript")}>Transcript</button>
              <span className="grow" /><button className="hide-panel" aria-label="Hide the notes" title="Hide the notes (3)" onClick={() => layout.show("panel", false)}>×</button>
            </div>
            <div className="panel-body" role="tabpanel">
              {tab === "transcript" ? <Transcript view={view} onMark={(m) => setMark(m, true)} />
                : notes ? <Notes notes={notes} n={current.n} numbers={numbers} selected={selected} actions={{ pick, edit, remove, reopen, before }} /> : <p className="empty quiet-in">Loading notes…</p>}
            </div>
            <footer><button className="primary wide" disabled={!openCount} onClick={copyPrompt}>Copy prompt for my agent</button>
              <small>{openCount ? `Includes ${openCount} open note${openCount === 1 ? "" : "s"}. The new version appears here by itself.` : "Add a note first. Your agent can also read notes directly."}</small></footer>
          </aside>
        </>}

      <div className="toast-area" role="status">{toast && <div className="toast">{toast.text}{toast.undo && <button onClick={toast.undo}>Undo</button>}</div>}</div>
      <Help dialog={help} />
      {fallback !== undefined && <CopyByHand text={fallback} onClose={() => setFallback(undefined)} />}
    </div>
  );
}

function FirstRun({ library }: { library: Library }) {
  const some = library.projects.some((p) => !p.error);
  return <><strong>{some ? "No edits to review yet" : "Nothing to review yet"}</strong>
    <p>{some ? "Your project is set up. Ask your agent for an edit, for example:" : "Ask your agent to start a project, for example:"}</p>
    <blockquote>{some ? "Make a 45 second vertical short from the best takes, with bold captions." : "Import ~/Movies/clip.mov into Cutroom and make a 45 second vertical short from the best takes."}</blockquote>
    <p>The first version appears here by itself.</p><small>Projects folder: {library.home}</small></>;
}

const KEYS: [string, string][] = [
  ["N", "Note this moment"], ["[ and ]", "Mark the start and end of a stretch"], ["R", "Mark an area, then arrows and Shift+arrows"], ["Enter", "Save the note"], ["Esc", "Cancel"],
  ["↑ ↓", "Previous or next note"], ["E", "Edit the selected note"], ["Delete", "Delete it (⌘Z brings it back)"],
  ["Space or K", "Play or pause"], ["J and L", "Play back or forward; press again for faster"], ["< and >", "Slower or faster"], ["← →", "One frame; with Shift, one second"], ["Home End", "Start or end"],
  ["C", "Compare with the previous version"], ["T", "Notes or transcript"], ["M", "Mute"], ["+ −", "Zoom the timeline (or pinch)"],
  ["F", "Fullscreen (or double-click the video)"], ["1, 2, 3", "Show or hide the versions, the timeline, the notes"],
];
function Help({ dialog }: { dialog: RefObject<HTMLDialogElement | null> }) {
  return <dialog ref={dialog} aria-label="Keyboard shortcuts" onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
    <div className="dialog-body"><h2>Keyboard shortcuts</h2><dl>{KEYS.map(([k, what]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{what}</dd></div>)}</dl><form method="dialog"><button className="primary">Close</button></form></div>
  </dialog>;
}
/** A web page cannot open a folder, so it gives the path to paste into Finder's Go to Folder. */
function CopyFolder({ path }: { path: string }) {
  const [done, setDone] = useState<"copied" | "shown">();
  const copy = () => { navigator.clipboard.writeText(path).then(() => setDone("copied"), () => { setDone("shown"); window.prompt("The folder with the files for posting:", path); }); setTimeout(() => setDone(undefined), 2500); };
  return <button className="folder" title={`Files for posting: ${path}`} onClick={copy}>{done === "copied" ? "Path copied" : "Copy folder path"}</button>;
}
function CopyByHand({ text, onClose }: { text: string; onClose: () => void }) {
  const d = useRef<HTMLDialogElement>(null);
  useEffect(() => { d.current?.showModal(); d.current?.querySelector("textarea")?.select(); }, []);
  return <dialog ref={d} onClose={onClose} aria-label="Prompt for your agent"><div className="dialog-body"><h2>Copy this to your agent</h2><p>The browser did not allow copying. Press ⌘C.</p><textarea readOnly rows={12} value={text} /><form method="dialog"><button className="primary">Close</button></form></div></dialog>;
}
