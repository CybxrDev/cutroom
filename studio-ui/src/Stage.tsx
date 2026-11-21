import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";
import type { Rect } from "../../src/core/schema.ts";
import type { NoteView, Quality, VersionSummary, VersionView } from "../../src/studio/types.ts";
import { player, useGap, useTime } from "./player.ts";
import { clamp } from "./util.ts";

export type Side = { view: VersionView; version: VersionSummary };
type Props = {
  lead: Side; second?: Side; numbers: Map<string, number>; notes: NoteView[]; selected?: string;
  rect?: Rect; onRect: (r: Rect | undefined, done: boolean) => void; onPick: (n: NoteView) => void;
  onRender?: (q: Quality) => void; onFull: () => void; children?: ReactNode;
};
const LABEL = 26, GAP = 14;

/** Shows one version, or two side by side or stacked, whichever gives the larger picture. */
export function Stage(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const o = new ResizeObserver(([e]) => setArea({ w: e!.contentRect.width, h: e!.contentRect.height }));
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);
  const ratio = (s: Side) => s.view.width / s.view.height;
  const fit = (r: number, w: number, h: number) => { const width = Math.max(0, Math.min(w, h * r)); return { width: Math.floor(width), height: Math.floor(width / r) }; };
  const r = ratio(p.lead), head = p.second ? LABEL : 0;
  const beside = fit(r, p.second ? (area.w - GAP) / 2 : area.w, area.h - head);
  const above = p.second ? fit(r, area.w, (area.h - GAP) / 2 - head) : beside;
  const stack = above.width > beside.width, size = stack ? above : beside;
  return (
    <div className="stage" ref={box}>
      {area.w > 0 && <div className={`frames ${stack ? "stack" : ""}`} style={{ gap: GAP }}>
        {p.second && <Second side={p.second} box={size} fit={fit(ratio(p.second), size.width, size.height)} />}
        <figure>
          {p.second && <figcaption>v{p.lead.version.n}<span>notes go on this one</span></figcaption>}
          <Lead {...p} size={size} />
        </figure>
      </div>}
      {p.children}
    </div>
  );
}
type Size = { width: number; height: number };

function Second({ side, box, fit }: { side: Side; box: Size; fit: Size }) {
  const gap = useGap();
  return (
    <figure>
      <figcaption>v{side.version.n}</figcaption>
      <div className="frame second" style={box}>
        {side.version.video
          ? <Video url={side.version.video.url} poster={side.version.video.poster} size={fit} dim={gap} attach={player.attachSecond} label={`Version ${side.version.n}`} />
          : <div className="frame-message">v{side.version.n} is not rendered.</div>}
        {gap && <div className="frame-message">This moment is not in v{side.version.n}</div>}
      </div>
    </figure>
  );
}
function Video({ url, poster, size, dim, attach, label }: { url: string; poster: string; size: Size; dim?: boolean; attach: (v: HTMLVideoElement | null) => void; label: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { const v = ref.current; attach(v); if (v && v.readyState > 0) player.ready(v); return () => attach(null); }, [attach, url, failed]);
  if (failed) return <div className="frame-message">This video could not be played.<button onClick={() => setFailed(false)}>Try again</button></div>;
  return <video key={url} ref={ref} src={url} poster={poster} style={size} className={dim ? "dim" : ""} preload="auto" playsInline disablePictureInPicture aria-label={label}
    onLoadedMetadata={(e) => player.ready(e.currentTarget)} onError={() => setFailed(true)} />;
}

function Lead({ lead: { view, version }, size, rect, onRect, notes, numbers, selected, onPick, onRender, onFull }: Props & { size: Size }) {
  const layer = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; mode: "draw" | "move" | "resize"; from?: Rect; moved: boolean } | null>(null);
  const at = (e: PointerEvent) => { const b = layer.current!.getBoundingClientRect(); return { x: clamp((e.clientX - b.left) / b.width, 0, 1), y: clamp((e.clientY - b.top) / b.height, 0, 1) }; };

  if (!version.video) return <div className="frame" style={size}><Unrendered version={version} onRender={onRender} /></div>;
  const down = (e: PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".region-note")) return;
    const target = e.target as HTMLElement;
    drag.current = { ...at(e), mode: target.closest(".region-corner") ? "resize" : target.closest(".region.draft") ? "move" : "draw", from: rect, moved: false };
    layer.current!.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = at(e), b = layer.current!.getBoundingClientRect();
    if (!d.moved && Math.hypot((p.x - d.x) * b.width, (p.y - d.y) * b.height) < 5) return;
    if (!d.moved) { d.moved = true; player.pause(); }
    if (d.mode === "draw") onRect({ x: Math.min(p.x, d.x), y: Math.min(p.y, d.y), w: Math.max(0.01, Math.abs(p.x - d.x)), h: Math.max(0.01, Math.abs(p.y - d.y)) }, false);
    else if (d.from) onRect(shift(d.from, d.mode, p.x - d.x, p.y - d.y), false);
  };
  const up = () => {
    const d = drag.current; drag.current = null;
    if (!d) return;
    if (d.moved) onRect(undefined, true); else if (d.mode === "draw") player.toggle(); else onRect(undefined, true);
  };
  const key = (e: KeyboardEvent) => {
    const step = e.altKey ? 0.002 : 0.02;
    const [dx, dy] = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, [number, number]>)[e.key] ?? [0, 0];
    if (rect && (dx || dy)) onRect(shift(rect, e.shiftKey ? "resize" : "move", dx, dy), false);
    else if (e.key === "Enter") onRect(undefined, true);
    else return;
    e.preventDefault();
  };
  return (
    <div className="frame" style={size}>
      <Video url={version.video.url} poster={version.video.poster} size={size} attach={player.attach} label={`Version ${version.n}`} />
      <div className="region-layer" ref={layer} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; }} onDoubleClick={(e) => { if (e.target === e.currentTarget) onFull(); }}>
        <NoteRegions {...{ notes, numbers, selected, onPick, view }} />
        {rect && <div className="region draft" style={place(rect)} tabIndex={0} role="group" onKeyDown={key}
          aria-label="Marked area. Arrow keys move it, Shift and arrow keys resize it, Enter writes the note."><span className="region-corner" /></div>}
      </div>
    </div>
  );
}
const place = (r: Rect) => ({ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
const shift = (r: Rect, mode: "move" | "resize", dx: number, dy: number): Rect => mode === "move"
  ? { ...r, x: clamp(r.x + dx, 0, 1 - r.w), y: clamp(r.y + dy, 0, 1 - r.h) }
  : { ...r, w: clamp(r.w + dx, 0.02, 1 - r.x), h: clamp(r.h + dy, 0.02, 1 - r.y) };

/** Boxes of saved notes, visible around the time they belong to. */
function NoteRegions({ notes, numbers, selected, onPick, view }: Pick<Props, "notes" | "numbers" | "selected" | "onPick"> & { view: VersionView }) {
  const t = useTime();
  return notes.filter((n) => n.rect && n.version === view.n && n.status === "open" && t >= n.start - 0.25 && t <= (n.end ?? n.start) + 0.25).map((n) => (
    <button key={n.id} className={`region region-note ${n.id === selected ? "is-selected" : ""}`} style={place(n.rect!)} title={n.text} onClick={() => onPick(n)}><span>{numbers.get(n.id)}</span></button>
  ));
}
function Unrendered({ version, onRender }: { version: VersionSummary; onRender?: (q: Quality) => void }) {
  const r = version.rendering;
  if (r && r.status !== "failed") return (
    <div className="frame-message"><strong>{r.status === "queued" ? "Waiting to render" : `Rendering v${version.n}`}</strong>
      <progress value={r.progress} max={1} />{r.stage && <span>{r.stage}</span>}<span>It will appear here when it is ready.</span></div>
  );
  return (
    <div className="frame-message"><strong>{r ? `v${version.n} did not render` : `v${version.n} is not rendered yet`}</strong>
      {r?.error && <span className="render-error">{r.error}</span>}
      {onRender ? <span className="row"><button className="primary" onClick={() => onRender("draft")}>Render draft</button><button onClick={() => onRender("final")}>Render final</button></span>
        : <span>Ask your agent to render it. It will appear here by itself.</span>}
    </div>
  );
}
