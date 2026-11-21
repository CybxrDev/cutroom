import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent } from "react";
import type { HitView, NoteView, VersionView } from "../../src/studio/types.ts";
import { player } from "./player.ts";
import { clamp, clock, shortClock, stripTile } from "./util.ts";

type Mark = { start: number; end?: number };
type Props = {
  view: VersionView; notes: NoteView[]; numbers: Map<string, number>; selected?: string; mark?: Mark;
  /** Chosen by the user. Without it the timeline is as tall as its rows. */
  height?: number; zoom: number; setZoom: (z: number) => void;
  hits: HitView[]; hit?: string; onPickHit: (h: HitView) => void; onMoveHit: (id: string, frames: number) => void; onDeleteHit: (id: string) => void;
  onMark: (m: Mark | undefined, done: boolean) => void; onPick: (n: NoteView) => void;
};
const PAD = 12, CLIP_H = 46, CLIP_MOST = 200, PIN = 22, LABEL = 170, RULER = 24, NOTE_H = 24, HIT_H = 18, ROW_H = 18, ROW_MOST = 26, GAP = 3, END = 8;

/** Packs overlapping items into as few rows as possible. */
function rows<T extends { start: number; end: number }>(items: T[]) {
  const out: T[][] = [];
  for (const it of [...items].sort((a, b) => a.start - b.start)) {
    const row = out.find((r) => r.at(-1)!.end <= it.start + 1e-6);
    if (row) row.push(it); else out.push([it]);
  }
  return out;
}

export function Timeline({ view, notes, numbers, selected, mark, height, zoom, setZoom, hits, hit, onPickHit, onMoveHit, onDeleteHit, onMark, onPick }: Props) {
  const scroller = useRef<HTMLDivElement>(null), head = useRef<HTMLDivElement>(null), ghost = useRef<HTMLDivElement>(null);
  const [port, setPort] = useState({ left: 0, width: 0, height: 0, bar: 0 });
  const drag = useRef<{ x: number; t: number; mode: "scrub" | "range"; moved: boolean } | null>(null);
  const { duration, fps } = view;
  const scale = Math.max(0.01, (port.width - PAD * 2) / duration) * zoom;
  const width = duration * scale + PAD * 2;
  const x = (t: number) => PAD + t * scale;
  const box = (a: number, b: number): CSSProperties => ({ left: x(a), width: Math.max(2, (b - a) * scale) });
  const from = (port.left - 100 - PAD) / scale, to = (port.left + port.width + 100 - PAD) / scale;
  const visible = <T extends { start: number; end: number }>(items: T[]) => items.filter((i) => i.end >= from && i.start <= to);

  useLayoutEffect(() => {
    const el = scroller.current!;
    const read = () => setPort({ left: el.scrollLeft, width: el.clientWidth, height: el.clientHeight, bar: el.offsetHeight - el.clientHeight });
    const o = new ResizeObserver(read);
    o.observe(el); el.addEventListener("scroll", read, { passive: true });
    return () => { o.disconnect(); el.removeEventListener("scroll", read); };
  }, []);

  // The playhead moves without re-rendering, and the view follows it when zoomed in.
  useLayoutEffect(() => {
    const draw = () => {
      const px = PAD + player.time * scale, el = scroller.current!;
      head.current!.style.transform = `translateX(${px}px)`;
      head.current!.setAttribute("aria-valuenow", player.time.toFixed(2)); head.current!.setAttribute("aria-valuetext", clock(player.time));
      if (zoom > 1 && !drag.current && (px < el.scrollLeft + 20 || px > el.scrollLeft + el.clientWidth - 40)) el.scrollLeft = px - el.clientWidth * 0.25;
    };
    draw();
    return player.onTime(draw);
  }, [scale, zoom]);

  // Pinch, or scroll with Ctrl or Cmd, zooms around the pointer.
  const zoomAt = useRef<{ t: number; at: number } | null>(null);
  useEffect(() => {
    const el = scroller.current!;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const at = e.clientX - el.getBoundingClientRect().left;
      zoomAt.current = { t: (el.scrollLeft + at - PAD) / scale, at };
      setZoom(zoom * Math.exp(-e.deltaY * 0.01));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [scale, zoom, setZoom]);
  useLayoutEffect(() => { const z = zoomAt.current; if (z) { scroller.current!.scrollLeft = PAD + z.t * scale - z.at; zoomAt.current = null; } }, [scale]);

  const timeAt = (e: PointerEvent) => {
    const el = scroller.current!;
    return clamp(Math.round((e.clientX - el.getBoundingClientRect().left + el.scrollLeft - PAD) / scale * fps) / fps, 0, duration);
  };
  const down = (e: PointerEvent, mode: "scrub" | "range") => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, t: timeAt(e), mode, moved: false };
    if (mode === "scrub") { player.pause(); player.seek(timeAt(e)); }
  };
  const move = (e: PointerEvent) => {
    const t = timeAt(e), d = drag.current;
    ghost.current!.style.transform = `translateX(${x(t)}px)`; ghost.current!.dataset.time = clock(t);
    if (!d) return;
    if (d.mode === "scrub") return player.seek(t);
    if (!d.moved && Math.abs(e.clientX - d.x) < 4) return;
    if (!d.moved) { d.moved = true; player.pause(); }
    player.seek(t);
    onMark({ start: Math.min(d.t, t), end: Math.max(d.t, t) }, false);
  };
  const up = () => {
    const d = drag.current; drag.current = null;
    if (d?.mode !== "range") return;
    if (d.moved) onMark(undefined, true); else player.seek(d.t);
  };
  const lost = { onPointerMove: move, onPointerUp: up, onPointerCancel: () => { drag.current = null; } };

  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => s * scale >= 64) ?? 1200;
  const ticks = []; for (let t = Math.max(0, Math.floor(from / step) * step); t <= Math.min(duration - 30 / scale, to); t += step) ticks.push(t);
  const overlayRows = useMemo(() => rows(view.overlays), [view]), audioRows = useMemo(() => rows(view.audio), [view]);

  // Overlapping notes stack so each stays clickable. The lane keeps its height while there are none.
  const [noteRows, labelledRows] = useMemo(() => {
    const pack = (room: number) => rows(notes.map((note) => {
      const flip = note.end === undefined && x(note.start) + room > width, start = flip ? note.start - room / scale : note.start;
      return { note, flip, start, end: Math.max(note.end ?? 0, start + (note.end === undefined ? room : PIN) / scale) };
    }));
    const all = pack(PIN);
    // Past three rows the footage matters more; the rest share the last row and stay reachable from the list.
    return [all.length > 3 ? [...all.slice(0, 2), all.slice(2).flat()] : all.length ? all : [[]], pack(LABEL)];
  }, [notes, scale, width]);


  // A taller timeline first shows every note with its words, then the sound, then larger pictures and rows.
  const others = 1 + overlayRows.length + audioRows.length;
  const natural = RULER + Math.min(3, notes.length ? noteRows.length : 1) * NOTE_H + (hits.length ? HIT_H : 0) + CLIP_H + others * (ROW_H + GAP) + END;
  let free = height === undefined ? 0 : Math.max(0, port.height - natural);
  const take = (n: number) => { free -= n; return n; };
  const more = (labelledRows.length - noteRows.length) * NOTE_H, labelled = notes.length > 0 && free >= Math.max(16, more + 8);
  const lanes = labelled ? labelledRows : noteRows;
  if (labelled) take(Math.max(0, more));
  const waveH = view.wave && free >= 32 ? take(clamp(Math.round(free * 0.3), 28, 100) + GAP) - GAP : 0;
  const clipH = CLIP_H + take(Math.min(CLIP_MOST - CLIP_H, Math.round(free * 0.8)));
  const rowH = ROW_H + Math.min(ROW_MOST - ROW_H, Math.floor(free / others)), row = { height: rowH, lineHeight: `${rowH}px` };
  return (
    <section id="part-timeline" className="timeline" aria-label="Timeline" style={{ height: height ?? natural + port.bar + 1, maxHeight: height === undefined ? "50%" : undefined }}>
      <div className="timeline-scroll" ref={scroller}>
        <div className="timeline-body" style={{ width: zoom === 1 ? "100%" : width }}>
          <div className="ruler" onPointerDown={(e) => down(e, "scrub")} {...lost}>
            {ticks.map((t) => <span key={t} style={{ left: x(t) }}>{step < 1 ? clock(t).replace(/0$/, "") : shortClock(t)}</span>)}
          </div>
          <div className="lanes" onPointerDown={(e) => down(e, "range")} {...lost}>
            {lanes.map((r, i) => <div key={i} className="lane lane-notes">
              {r.map(({ note: n, flip }) => (
                <button key={n.id} className={`pin ${n.end === undefined ? "" : "pin-range"} ${flip ? "pin-flip" : ""} ${n.status} ${n.id === selected ? "is-selected" : ""}`} style={n.end === undefined ? { left: x(n.start) } : box(n.start, n.end)}
                  title={n.text} aria-label={`Note ${numbers.get(n.id)} at ${clock(n.start)}: ${n.text}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => onPick(n)}>{numbers.get(n.id)}{labelled && <span>{n.text}</span>}</button>
              ))}
            </div>)}
            {hits.length > 0 && <div className="lane lane-hits">{hits.filter((h) => h.t >= from && h.t <= to).map((h) => (
              <button key={`${h.id}-${h.clip}`} className={`hit ${h.strong ? "is-strong" : ""} ${h.id === hit ? "is-selected" : ""}`} style={{ left: x(h.t) }} title={`${h.strong ? "Strong hit" : "Hit"} at ${clock(h.t)}`} aria-label={`${h.strong ? "Strong hit" : "Hit"} at ${clock(h.t)}. Arrow keys move it by a frame, Delete removes it.`}
                onPointerDown={(e) => e.stopPropagation()} onClick={() => onPickHit(h)} onKeyDown={(e) => {
                  const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
                  if (d) onMoveHit(h.id, d); else if (e.key === "Delete" || e.key === "Backspace") onDeleteHit(h.id); else return;
                  e.preventDefault(); e.stopPropagation();
                }}><i className="hit-shape" /></button>))}</div>}
            <div className="lane lane-clips" style={{ height: clipH }}>
              <Film view={view} height={clipH} scale={scale} from={from} to={to} />
              {visible(view.clips).map((c) => <div key={c.id} className={`clip ${(c.end - c.start) * scale < 12 ? "thin" : ""}`} style={box(c.start, c.end)} title={`${c.name}, ${clock(c.in)} to ${clock(c.out)}${c.speed === 1 ? "" : `, ${c.speed}x`}`}>{(c.end - c.start) * scale > 44 && <span>{c.name}{c.speed === 1 ? "" : ` ${c.speed}x`}</span>}</div>)}
            </div>
            {waveH > 0 && <div className="lane lane-wave" style={{ height: waveH }}><img src={view.wave!.url} alt="" draggable={false} style={box(0, duration)} onError={(e) => { e.currentTarget.hidden = true; }} /></div>}
            <div className="lane lane-words" style={row}>{visible(view.words).map((w) => <div key={w.key} className="word" style={box(w.start, w.end)} title={w.text}>{scale > 45 && w.text}</div>)}</div>
            {overlayRows.map((r, i) => <div key={i} className="lane lane-items" style={row}>{visible(r).map((o) => <div key={o.id} className={`item ${o.kind}`} style={box(o.start, o.end)} title={o.label}>{o.label}</div>)}</div>)}
            {audioRows.map((r, i) => <div key={i} className="lane lane-items lane-audio" style={row}>{visible(r).map((o) => <div key={o.id} className={`item ${o.kind}`} style={box(o.start, o.end)} title={o.label}>{o.label}</div>)}</div>)}
          </div>
          <div className="ghost" ref={ghost} />
          {mark && <MarkBand mark={mark} x={x} duration={duration} fps={fps} timeAt={timeAt} onMark={onMark} />}
          <div className="playhead" ref={head} role="slider" tabIndex={0} aria-label="Playhead" aria-valuemin={0} aria-valuemax={duration} onPointerDown={(e) => down(e, "scrub")} {...lost} />
        </div>
      </div>
    </section>
  );
}

/** The stretch being noted. Both edges can be dragged or moved with the arrow keys. */
function MarkBand({ mark, x, duration, fps, timeAt, onMark }: { mark: Mark; x: (t: number) => number; duration: number; fps: number; timeAt: (e: PointerEvent) => number; onMark: Props["onMark"] }) {
  const end = mark.end ?? mark.start;
  const set = (edge: "start" | "end", t: number) => {
    const next = edge === "start" ? { start: clamp(t, 0, mark.end === undefined ? duration : end - 1 / fps), end: mark.end } : { start: mark.start, end: clamp(t, mark.start + 1 / fps, duration) };
    player.seek(edge === "start" ? next.start : next.end!); onMark(next, false);
  };
  const edge = (which: "start" | "end") => (
    <div className={`edge ${which}`} style={{ left: x(which === "start" ? mark.start : end) }} role="slider" tabIndex={0} aria-label={`Note ${which}`} aria-valuemin={0} aria-valuemax={duration}
      aria-valuenow={which === "start" ? mark.start : end} aria-valuetext={clock(which === "start" ? mark.start : end)}
      onPointerDown={(e) => { e.stopPropagation(); player.pause(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) set(which, timeAt(e)); }}
      onPointerUp={() => onMark(undefined, true)}
      onKeyDown={(e: KeyboardEvent) => { const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (d) { e.preventDefault(); set(which, (which === "start" ? mark.start : end) + d * (e.shiftKey ? 1 : 1 / fps)); } }} />
  );
  return <><div className="mark-band" style={{ left: x(mark.start), width: Math.max(1, x(end) - x(mark.start)) }} />{edge("start")}{mark.end !== undefined && edge("end")}</>;
}

/** Frames along the clip lane, drawn only where visible. */
const Film = memo(function Film({ view, height, scale, from, to }: { view: VersionView; height: number; scale: number; from: number; to: number }) {
  if (!view.strip) return null;
  const w = height * view.width / view.height, total = view.duration * scale, tiles = [];
  for (let i = Math.max(0, Math.floor(from * scale / w)); i * w < Math.min(total, to * scale); i++) {
    tiles.push(<div key={i} className="film" style={{ left: PAD + i * w, width: Math.min(w, total - i * w), ...stripTile(view, (i + 0.5) * w / scale, height) }} />);
  }
  return tiles;
});
