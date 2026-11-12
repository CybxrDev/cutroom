import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { NoteView, VersionView } from "../../src/studio/types.ts";
import { player } from "./player.ts";
import { byTime, span } from "./util.ts";

export type NoteActions = { pick: (n: NoteView) => void; edit: (n: NoteView) => void; remove: (n: NoteView) => void; reopen: (n: NoteView) => void; before: (n: NoteView) => void };
type NotesProps = { notes: NoteView[]; n: number; numbers: Map<string, number>; selected?: string; actions: NoteActions };

export function Notes({ notes, n, numbers, selected, actions }: NotesProps) {
  const groups = useMemo(() => {
    const sorted = [...notes].sort(byTime);
    return [
      { title: `Changed in v${n}`, items: sorted.filter((x) => x.version < n && x.addressedIn === n && x.status === "addressed") },
      { title: "To change", items: sorted.filter((x) => x.version === n && x.status === "open") },
      { title: "Still open from earlier versions", items: sorted.filter((x) => x.version < n && x.status === "open") },
      { title: "Closed", items: sorted.filter((x) => x.version === n && x.status !== "open") },
    ].filter((g) => g.items.length);
  }, [notes, n]);
  if (!groups.length) return (
    <div className="empty"><strong>No notes on v{n}</strong>
      <p>When something is off, press <kbd>N</kbd>, type what should change, and press <kbd>Enter</kbd>.</p>
      <p>Drag across the timeline to mark a stretch. Drag on the video to mark an area.</p></div>
  );
  return groups.map((g) => (
    <section key={g.title} className="note-group"><h3>{g.title}</h3>
      <ul>{g.items.map((x) => <Card key={x.id} note={x} current={n} number={numbers.get(x.id)} selected={x.id === selected} actions={actions} />)}</ul>
    </section>
  ));
}
function Card({ note, current, number, selected, actions }: { note: NoteView; current: number; number?: number; selected: boolean; actions: NoteActions }) {
  const el = useRef<HTMLLIElement>(null), here = note.version === current;
  useEffect(() => { if (selected) el.current?.scrollIntoView({ block: "nearest" }); }, [selected]);
  return (
    <li ref={el} className={`note ${note.status} ${selected ? "is-selected" : ""}`}>
      <button className="note-main" aria-pressed={selected} onClick={() => actions.pick(note)} onDoubleClick={() => actions.edit(note)}>
        <span className="note-time">{here && <b>{number}</b>}{!here && <i>v{note.version}</i>}{span(note)}{note.rect && <i>Area</i>}</span>
        <span className="note-text">{note.text}</span>
      </button>
      {note.reply && <p className="note-reply">{note.reply}</p>}
      {note.status !== "open" && here && <p className="note-status">{note.status === "dismissed" ? "Dismissed" : note.addressedIn ? `Changed in v${note.addressedIn}` : "Marked as done"}</p>}
      <div className="note-actions">
        {note.status === "addressed" && !here && <button onClick={() => actions.before(note)}>Before and after</button>}
        {note.status === "open" ? <button onClick={() => actions.edit(note)}>Edit</button> : <button onClick={() => actions.reopen(note)}>Reopen</button>}
        <button onClick={() => actions.remove(note)}>Delete</button>
      </div>
    </li>
  );
}

type TranscriptProps = { view: VersionView; onMark: (m: { start: number; end: number }) => void };
/** The words left in this edit. One tab stop; arrow keys move between words. */
export function Transcript({ view, onMark }: TranscriptProps) {
  const box = useRef<HTMLDivElement>(null), anchor = useRef<number | null>(null);
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const { words } = view;
  const lo = sel ? Math.min(sel.a, sel.b) : -1, hi = sel ? Math.max(sel.a, sel.b) : -1;
  useEffect(() => setSel(null), [view]);
  const indexAt = (t: number) => { let a = 0, b = words.length; while (a < b) { const m = (a + b) >> 1; if (words[m]!.start < t + 1 / view.fps) a = m + 1; else b = m; } return a - 1; };
  useEffect(() => {
    let now: Element | null = null;
    const draw = () => {
      const next = box.current?.querySelector(`[data-i="${indexAt(player.time)}"]`) ?? null;
      if (next === now) return;
      now?.classList.remove("now"); next?.classList.add("now"); now = next;
      if (player.playing) next?.scrollIntoView({ block: "nearest" });
    };
    draw();
    const off = player.onTime(draw);
    return () => { off(); now?.classList.remove("now"); };
  });
  const paragraphs = useMemo(() => view.clips.map((c) => words.flatMap((w, i) => w.clipId === c.id ? [i] : [])).filter((x) => x.length), [view, words]);
  if (!words.length) return (
    <div className="empty"><strong>No words here</strong><p>{view.untranscribed.length ? `${view.untranscribed.join(", ")} has no transcript yet. Ask your agent to analyze it.` : "Nobody speaks in this edit."}</p></div>
  );
  const note = (a: number, b: number) => { const [i, j] = [Math.min(a, b), Math.max(a, b)]; player.pause(); onMark({ start: words[i]!.start, end: words[j]!.end }); };
  const hit = (e: { target: EventTarget }) => { const i = (e.target as HTMLElement).dataset.i; return i === undefined ? undefined : +i; };
  const key = (e: KeyboardEvent) => {
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key], at = sel?.b ?? Math.max(0, indexAt(player.time));
    if (d) {
      const b = Math.min(words.length - 1, Math.max(0, at + d));
      setSel({ a: e.shiftKey ? sel?.a ?? at : b, b }); player.pause(); player.seek(words[b]!.start);
      box.current?.querySelector(`[data-i="${b}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" || e.key === "n") note(sel?.a ?? at, sel?.b ?? at);
    else return;
    e.preventDefault();
  };
  return (
    <>
      <p className="transcript-hint">Click a word to go there. Drag across words, or double-click one, to note them.</p>
      <div className="transcript" ref={box} tabIndex={0} role="group" aria-label="Transcript. Left and right move by word, Shift extends, Enter writes a note." onKeyDown={key}
        onPointerDown={(e) => { const i = hit(e); if (i !== undefined && e.button === 0) { anchor.current = i; setSel({ a: i, b: i }); player.seek(words[i]!.start); } }}
        onPointerOver={(e) => { const i = hit(e); if (i !== undefined && anchor.current !== null && e.pointerType === "mouse") setSel({ a: anchor.current, b: i }); }}
        onPointerUp={() => { const a = anchor.current; anchor.current = null; if (a !== null && sel && sel.a !== sel.b) note(sel.a, sel.b); }}
        onPointerLeave={() => { anchor.current = null; }}
        onDoubleClick={(e) => { const i = hit(e); if (i !== undefined) note(i, i); }}>
        {paragraphs.map((ids) => <p key={ids[0]}>{ids.map((i) => <span key={i} data-i={i} className={`${i >= lo && i <= hi ? "sel" : ""} ${words[i]!.filler ? "filler" : ""}`}>{words[i]!.text} </span>)}</p>)}
      </div>
    </>
  );
}
