import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { clamp } from "./util.ts";

/** The areas around the video that can be resized and hidden. Their elements carry the id `part-<name>`. */
export type Part = "rail" | "timeline" | "panel";
type Saved = { sizes: Partial<Record<Part, number>>; hidden: Part[] };
export type Layout = Saved & { shows: (p: Part) => boolean; show: (p: Part, on: boolean) => void; toggle: (p: Part) => void; resize: (p: Part, size: number | undefined) => void };

const STORE = "cutroom-layout";
export const PARTS: { part: Part; name: string; key: string }[] = [
  { part: "rail", name: "versions list", key: "1" }, { part: "timeline", name: "timeline", key: "2" }, { part: "panel", name: "notes", key: "3" },
];
const LEAST = { rail: 160, timeline: 100, panel: 240 };
const STAGE_LEAST = 120;
const element = (p: Part) => document.getElementById(`part-${p}`);
const sizeOf = (p: Part) => { const b = element(p)?.getBoundingClientRect(); return !b ? 0 : Math.round(p === "timeline" ? b.height : b.width); };
/** The video always keeps room. The side limits are repeated in .app of style.css, which also holds when the window shrinks. */
const mostOf = (p: Part) => Math.max(LEAST[p], Math.floor(p === "rail" ? Math.min(420, innerWidth * 0.24) : p === "panel" ? Math.min(560, innerWidth * 0.36)
  : sizeOf(p) + (document.querySelector(".stage")?.clientHeight ?? 0) - STAGE_LEAST));

function saved(): Saved {
  try {
    const { sizes = {}, hidden = [] } = JSON.parse(localStorage.getItem(STORE) ?? "{}") as Partial<Saved>;
    const known = PARTS.map((x) => x.part);
    return { sizes: Object.fromEntries(known.flatMap((p) => Number.isFinite(sizes[p]) ? [[p, Math.max(LEAST[p], sizes[p]!)]] : [])), hidden: known.filter((p) => hidden.includes(p)) };
  } catch { return { sizes: {}, hidden: [] }; }
}

export function useLayout(): Layout {
  const [state, setState] = useState(saved);
  useEffect(() => { try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* The layout still works until reload. */ } }, [state]);
  const show = useCallback((p: Part, on: boolean) => setState((s) => on === !s.hidden.includes(p) ? s : { ...s, hidden: on ? s.hidden.filter((x) => x !== p) : [...s.hidden, p] }), []);
  const resize = useCallback((p: Part, size: number | undefined) => setState((s) => ({ ...s, sizes: { ...s.sizes, [p]: size } })), []);
  const shows = (p: Part) => !state.hidden.includes(p);
  return { ...state, shows, show, toggle: (p) => show(p, !shows(p)), resize };
}

/** The line between two areas. Drag it, or use the arrow keys. Dragging far past the smallest size hides the area; the line stays to pull it back. */
export function Edge({ part, layout }: { part: Part; layout: Layout }) {
  const el = useRef<HTMLDivElement>(null), drag = useRef<{ at: number; size: number; saved?: number; moved: boolean } | null>(null);
  const across = part !== "timeline", shown = layout.shows(part), name = PARTS.find((x) => x.part === part)!.name;
  useEffect(() => {
    const e = el.current!;
    e.setAttribute("aria-valuenow", String(sizeOf(part))); e.setAttribute("aria-valuemax", String(mostOf(part)));
  });
  const set = (size: number) => { layout.show(part, true); layout.resize(part, clamp(Math.round(size), LEAST[part], mostOf(part))); };
  const at = (e: PointerEvent) => across ? e.clientX : e.clientY;
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const by = (at(e) - d.at) * (part === "rail" ? 1 : -1), size = d.size + by;
    if (!d.moved && Math.abs(by) < 3) return;
    d.moved = true;
    if (size < LEAST[part] / 2) { layout.show(part, false); layout.resize(part, d.saved); } else set(size);
  };
  const end = () => { drag.current = null; };
  const key = (e: KeyboardEvent) => {
    const grow = { rail: { ArrowRight: 1, ArrowLeft: -1 }, panel: { ArrowLeft: 1, ArrowRight: -1 }, timeline: { ArrowUp: 1, ArrowDown: -1 } }[part] as Record<string, number>;
    if (grow[e.key]) set((shown ? sizeOf(part) : 0) + grow[e.key]! * (e.shiftKey ? 64 : 16));
    else if (e.key === "Home") set(0); else if (e.key === "End") set(Infinity); else if (e.key === "Enter") layout.toggle(part);
    else return;
    e.preventDefault();
  };
  return <div ref={el} className={`split split-${part}`} role="separator" tabIndex={0} aria-label={`Size of the ${name}`} aria-orientation={across ? "vertical" : "horizontal"} aria-controls={`part-${part}`} aria-valuemin={0}
    title={`Drag to resize the ${name}. Double-click to reset.`} onKeyDown={key}
    onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = { at: at(e), size: shown ? sizeOf(part) : 0, saved: layout.sizes[part], moved: false }; }}
    onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
    onDoubleClick={() => { layout.show(part, true); layout.resize(part, undefined); }} />;
}

const PICTURE: Record<Part, string> = { rail: "M3 4h3v8H3z", timeline: "M3 9h10v3H3z", panel: "M10 4h3v8h-3z" };
/** Three small pictures of the window, each switching one area. */
export function LayoutButtons({ layout }: { layout: Layout }) {
  return <div className="layout-buttons" role="group" aria-label="Areas">{PARTS.map(({ part, name, key }) => (
    <button key={part} className={`toggle-${part}`} aria-pressed={layout.shows(part)} aria-label={`Show the ${name}`} title={`${layout.shows(part) ? "Hide" : "Show"} the ${name} (${key})`} onClick={() => layout.toggle(part)}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" /><path d={PICTURE[part]} fill="currentColor" /></svg>
    </button>))}</div>;
}
