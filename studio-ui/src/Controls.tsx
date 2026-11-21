import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import type { HitView, NoteView, VersionView } from "../../src/studio/types.ts";
import { player, SPEEDS, useMuted, usePlaying, useSpeed, useTime } from "./player.ts";
import { clamp, clock, stripTile } from "./util.ts";

const Icon = ({ children }: { children: ReactNode }) => <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">{children}</svg>;
function Clock({ duration }: { duration: number }) { const t = useTime(); return <span className="clock"><b>{clock(t)}</b><span> / {clock(duration)}</span></span>; }

function PlayButton({ disabled }: { disabled: boolean }) {
  const rate = usePlaying();
  return <button className="play" disabled={disabled} aria-label={rate ? "Pause" : "Play"} title={rate ? "Pause (Space)" : "Play (Space)"} onClick={() => player.toggle()}>
    <Icon>{rate ? <path d="M4 3h3v10H4zM9 3h3v10H9z" /> : <path d="M4 2.5v11l9-5.5z" />}</Icon></button>;
}
/** The chosen speed, and beside it the momentary one while J or L runs faster or backwards. */
function Speed() {
  const speed = useSpeed(), rate = usePlaying();
  return <><select className={`speed ${speed === 1 ? "" : "is-set"}`} aria-label="Playback speed" title="Playback speed (< and >)" value={speed} onChange={(e) => { player.setSpeed(Number(e.target.value)); e.target.blur(); }}>
    {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}</select>
    {rate !== 0 && rate !== speed && <span className="rate">{rate}×</span>}</>;
}
function MuteButton() {
  const muted = useMuted();
  return <button aria-pressed={muted} aria-label="Mute" title={muted ? "Unmute (M)" : "Mute (M)"} onClick={() => player.toggleMute()}>
    <Icon><path d="M2 6h2.5L8 3v10l-3.5-3H2z" />{muted ? <path d="M10 6l4 4M14 6l-4 4" stroke="currentColor" strokeWidth="1.4" /> : <path d="M10 5.5a3.5 3.5 0 0 1 0 5M11.8 3.7a6 6 0 0 1 0 8.6" fill="none" stroke="currentColor" strokeWidth="1.4" />}</Icon></button>;
}
function FullButton({ full, disabled, onFull }: { full: boolean; disabled: boolean; onFull: () => void }) {
  return <button disabled={disabled && !full} aria-label={full ? "Leave fullscreen" : "Fullscreen"} title={full ? "Leave fullscreen (F or Esc)" : "Fullscreen (F)"} onClick={onFull}>
    <Icon><path d={full ? "M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" : "M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4"} fill="none" stroke="currentColor" strokeWidth="1.6" /></Icon></button>;
}

const HitButton = ({ disabled, onHit }: { disabled: boolean; onHit: () => void }) => <button className="hit-button" aria-label="Hit" disabled={disabled} title="Mark a hit, a moment that should fall on the music (H)" onClick={onHit}><i className="hit-shape" /><span>Hit</span></button>;
/** For the chosen mark, in place of nothing: it shows up where the button was pressed. */
export function HitTools({ hit, onMove, onStrong, onDelete, onClose }: { hit: HitView; onMove: (frames: number) => void; onStrong: () => void; onDelete: () => void; onClose: () => void }) {
  return <span className="hit-tools" role="group" aria-label="Chosen hit"><b>{clock(hit.t)}</b>
    <button aria-label="One frame earlier" title="One frame earlier (,)" onClick={() => onMove(-1)}>‹</button><button aria-label="One frame later" title="One frame later (.)" onClick={() => onMove(1)}>›</button>
    <button aria-pressed={!!hit.strong} title="Strong hits go on the strongest beats" onClick={onStrong}>Strong</button><button title="Delete this mark (Delete)" onClick={onDelete}>Delete</button><button aria-label="Done with this hit" onClick={onClose}>×</button></span>;
}

type HitProps = { tools?: ReactNode; onHit: () => void };
type TransportProps = HitProps & { view: VersionView; disabled: boolean; zoom: number; setZoom: (z: number) => void; onFull: () => void; onHide: () => void };
/** The controls between the video and the timeline. */
export function Transport({ view, disabled, zoom, setZoom, onFull, onHide, tools, onHit }: TransportProps) {
  return (
    <div className="transport">
      <PlayButton disabled={disabled} />
      <button className="frame-step" aria-label="Back one frame" title="Back one frame (←)" onClick={() => player.step(-1)}><Icon><path d="M10.5 3v10L4.5 8zM3 3h1.4v10H3z" /></Icon></button>
      <button className="frame-step" aria-label="Forward one frame" title="Forward one frame (→)" onClick={() => player.step(1)}><Icon><path d="M5.5 3v10l6-5zM11.6 3H13v10h-1.4z" /></Icon></button>
      <Clock duration={view.duration} />
      <HitButton disabled={disabled} onHit={onHit} />{tools}
      <span className="grow" />
      <Speed /><MuteButton /><FullButton full={false} disabled={disabled} onFull={onFull} />
      <span className="zoom"><button aria-label="Zoom timeline out" disabled={zoom <= 1} onClick={() => setZoom(zoom / 1.6)}>−</button><button disabled={zoom <= 1} onClick={() => setZoom(1)}>Fit</button><button aria-label="Zoom timeline in" onClick={() => setZoom(zoom * 1.6)}>+</button></span>
      <button aria-label="Hide the timeline" title="Hide the timeline (2)" onClick={onHide}><Icon><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" strokeWidth="1.6" /></Icon></button>
    </div>
  );
}

type BarProps = HitProps & {
  hits: HitView[]; hit?: string; onPickHit: (h: HitView) => void;
  view: VersionView; disabled: boolean; full: boolean; notes: NoteView[]; numbers: Map<string, number>; mark?: { start: number; end?: number };
  /** The selected note, when the notes list is not there to show it. */
  spoken?: NoteView; onPick: (n: NoteView) => void; onFull: () => void; onNote: () => void;
};
const REST = 2500, LEFT = 500;
/** Controls that lie on the video when there is no timeline. They go away while playing, until the pointer, a key or focus calls them. */
export function VideoBar({ view, disabled, full, notes, numbers, mark, spoken, onPick, onFull, onNote, hits, hit, tools, onHit, onPickHit }: BarProps) {
  const bar = useRef<HTMLDivElement>(null), playing = usePlaying() !== 0;
  const [awake, setAwake] = useState(true), asleep = playing && !awake;
  useEffect(() => {
    const stage = bar.current!.closest<HTMLElement>(".stage")!;
    let timer: ReturnType<typeof setTimeout> | undefined, last = "";
    const wake = (rest = REST) => { setAwake(true); clearTimeout(timer); timer = setTimeout(() => { if (bar.current?.contains(document.activeElement)) wake(); else setAwake(false); }, rest); };
    // Browsers repeat the last position when something under a resting pointer changes. That is not movement.
    const move = (e: globalThis.PointerEvent) => { const now = `${e.clientX},${e.clientY}`; if (now !== last) { last = now; wake(); } };
    const leave = () => wake(LEFT), key = () => wake();
    stage.addEventListener("pointermove", move); stage.addEventListener("pointerleave", leave); stage.addEventListener("focusin", key); addEventListener("keydown", key);
    wake();
    return () => { clearTimeout(timer); stage.removeEventListener("pointermove", move); stage.removeEventListener("pointerleave", leave); stage.removeEventListener("focusin", key); removeEventListener("keydown", key); };
  }, [playing]);
  useEffect(() => { const stage = bar.current!.closest<HTMLElement>(".stage")!; stage.toggleAttribute("data-asleep", asleep); return () => stage.removeAttribute("data-asleep"); }, [asleep]);
  return (
    <div ref={bar} className={`video-bar ${asleep ? "is-asleep" : ""}`} role="group" aria-label="Video controls">
      {spoken && <p className="bar-note"><b>{numbers.get(spoken.id)}</b><span>{spoken.text}</span></p>}
      <Progress {...{ view, hits, hit, onPickHit, notes, numbers, mark, onPick }} />
      <div className="bar-row">
        <PlayButton disabled={disabled} /><MuteButton /><Clock duration={view.duration} /><HitButton disabled={disabled} onHit={onHit} />{tools}
        <span className="grow" />
        {full && <button title="Note this moment (N)" disabled={disabled} onClick={onNote}>Add note</button>}
        <Speed /><FullButton full={full} disabled={disabled} onFull={onFull} />
      </div>
    </div>
  );
}

function Progress({ view, notes, numbers, mark, onPick, hits, hit, onPickHit }: Pick<BarProps, "hits" | "hit" | "onPickHit" | "view" | "notes" | "numbers" | "mark" | "onPick">) {
  const track = useRef<HTMLDivElement>(null), resume = useRef<boolean>(undefined);
  const [hover, setHover] = useState<{ t: number; x: number; note?: NoteView }>();
  const { duration } = view, share = (t: number) => `${clamp(t / duration, 0, 1) * 100}%`;
  useLayoutEffect(() => {
    const draw = () => { const el = track.current!; el.style.setProperty("--at", share(player.time)); el.setAttribute("aria-valuenow", player.time.toFixed(2)); el.setAttribute("aria-valuetext", clock(player.time)); };
    draw();
    return player.onTime(draw);
  }, [duration]);
  const look = (e: PointerEvent) => {
    const b = track.current!.getBoundingClientRect(), x = clamp(e.clientX - b.left, 0, b.width), t = x / b.width * duration, near = 7 / b.width * duration;
    setHover({ t, x, note: notes.find((n) => t >= n.start - near && t <= (n.end ?? n.start) + near) });
    return t;
  };
  const end = () => { if (resume.current) player.play(); resume.current = undefined; };
  const H = 90, W = Math.min(160, H * view.width / view.height), half = Math.max(W, hover?.note ? 180 : 0) / 2 + 6;
  return (
    <div className="progress" ref={track} role="slider" tabIndex={0} aria-label="Position in the video" aria-valuemin={0} aria-valuemax={duration} onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); resume.current = player.playing; player.pause(); player.seek(look(e)); }}
      onPointerMove={(e) => { const t = look(e); if (resume.current !== undefined) player.seek(t); }} onPointerUp={end} onPointerCancel={end} onPointerLeave={() => setHover(undefined)}>
      <div className="progress-line"><i /></div>
      {mark && <span className="progress-mark is-new" style={{ left: share(mark.start), width: share((mark.end ?? mark.start) - mark.start) }} />}
      {/* Longer notes go underneath, so a short one inside them can still be clicked. */}
      {notes.toSorted((a, b) => ((b.end ?? b.start) - b.start) - ((a.end ?? a.start) - a.start)).map((n) => <button key={n.id} tabIndex={-1} className={`progress-mark ${n.status}`} style={{ left: share(n.start), width: share((n.end ?? n.start) - n.start) }} aria-label={`Note ${numbers.get(n.id)} at ${clock(n.start)}: ${n.text}`}
        onPointerDown={(e) => e.stopPropagation()} onClick={() => onPick(n)} />)}
      {hits.map((h) => <button key={`${h.id}-${h.clip}`} tabIndex={-1} className={`progress-hit ${h.id === hit ? "is-selected" : ""}`} style={{ left: share(h.t) }} aria-label={`Hit at ${clock(h.t)}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => onPickHit(h)}><i className="hit-shape" /></button>)}
      <span className="progress-knob" />
      {hover && <div className="bubble" style={{ left: `clamp(${half}px, ${hover.x}px, calc(100% - ${half}px))` }}>
        {view.strip && <div style={{ width: W, height: W * view.height / view.width, ...stripTile(view, hover.t, W * view.height / view.width) }} />}
        {hover.note && <p><b>{numbers.get(hover.note.id)}</b>{hover.note.text}</p>}<span>{clock(hover.t)}</span></div>}
    </div>
  );
}
