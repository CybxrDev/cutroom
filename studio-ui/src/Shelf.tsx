import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import type { FolderInfo, PreviewState, Shape, ShelfItem } from "../../src/studio/types.ts";
import { api } from "./api.ts";
import { FolderDialog } from "./Folder.tsx";
import { isTyping } from "./util.ts";

type Kind = ShelfItem["kind"];
const KINDS: { kind: Kind; name: string; about: string; ask: (id: string) => string }[] = [
  { kind: "scene", name: "Scenes", about: "Titles, cards and animated graphics that go over your footage or fill the screen. Point at one to see it move.", ask: (id) => `Use the scene ${id} for this.` },
  { kind: "captions", name: "Captions", about: "How the spoken words appear on screen.", ask: (id) => `Use ${id} captions.` },
  { kind: "style", name: "Styles", about: "Colours, fonts and motion for a whole video. Every scene takes them on.", ask: (id) => `Make it in the style ${id}.` },
  { kind: "format", name: "Formats", about: "The shape and length of a video, and the edges that an app covers with its buttons.", ask: (id) => `Make it in the format ${id}.` },
  { kind: "guide", name: "Guides", about: "Written advice on cutting a kind of video. Your assistant reads the one that fits.", ask: (id) => `Follow the guide ${id}.` },
];
const kindOf = (k: Kind) => KINDS.find((x) => x.kind === k)!;
type Look = { style: string; shape: Shape };
const LOOK = "cutroom-library-look";
const savedLook = (): Look => { try { const l = JSON.parse(localStorage.getItem(LOOK) ?? "{}") as Partial<Look>; return { style: typeof l.style === "string" ? l.style : "clean", shape: l.shape === "tall" ? "tall" : "wide" }; } catch { return { style: "clean", shape: "wide" }; } };

/** Every scene, caption preset, style, format and guide, and where they are kept. */
export function Shelf({ onClose }: { onClose: () => void }) {
  const [items, setItems] = useState<ShelfItem[]>(), [problem, setProblem] = useState<string>();
  const [folder, setFolder] = useState<FolderInfo>(), [changing, setChanging] = useState(false);
  const [kind, setKind] = useState<Kind | "all">("all"), [mine, setMine] = useState(false), [query, setQuery] = useState("");
  const [look, setLookRaw] = useState(savedLook), [open, setOpen] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const setLook = (l: Look) => { setLookRaw(l); try { localStorage.setItem(LOOK, JSON.stringify(l)); } catch { /* Chosen until reload. */ } };

  const load = useCallback(() => { api.shelf().then((x) => { setItems(x); setProblem(undefined); }, (e: Error) => setProblem(e.message)); api.folder().then(setFolder, () => {}); }, []);
  useEffect(load, [load]);
  // The assistant may save something while this page is open in the background.
  useEffect(() => { addEventListener("focus", load); return () => removeEventListener("focus", load); }, [load]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") { if (isTyping(e.target) && query) setQuery(""); else onClose(); }
      else if (e.key === "/" && !isTyping(e.target)) { e.preventDefault(); search.current?.focus(); }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [query, onClose]);

  const styles = useMemo(() => (items ?? []).filter((i) => i.kind === "style" && !i.problem), [items]);
  const style = styles.some((s) => s.id === look.style) ? look.style : styles[0]?.id ?? "clean";
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = (items ?? []).filter((i) => (!mine || i.yours) && words.every((w) => `${i.id} ${i.about} ${i.tags?.join(" ") ?? ""} ${kindOf(i.kind).name}`.toLowerCase().includes(w)));
  const groups = KINDS.filter((k) => kind === "all" || k.kind === kind).map((k) => ({ ...k, items: matching.filter((i) => i.kind === k.kind) })).filter((g) => g.items.length);
  const opened = items?.find((i) => `${i.kind}/${i.id}` === open), own = (items ?? []).filter((i) => i.yours).length, drawn = kind === "all" || kind === "scene" || kind === "captions";

  return (
    <div className="shelf">
      <header className="topbar">
        <button onClick={onClose}>← Back to your videos</button>
        <h1>Library</h1><span className="grow" />
        <input ref={search} type="search" placeholder="Search, for example title" aria-label="Search the library" value={query} onChange={(e) => setQuery(e.target.value)} />
      </header>
      <main className="shelf-body">
        <div className="shelf-intro">
          <p>What Cutroom can put in a video. Ask your assistant for any of these by name, or ask it to make a new one: it is saved here as yours.</p>
          {folder && <Place folder={folder} own={own} onChange={() => setChanging(true)} />}
        </div>
        <div className="shelf-tools">
          <div className="chips" role="group" aria-label="Kind">
            {[{ kind: "all" as const, name: "All" }, ...KINDS].map((k) => <button key={k.kind} aria-pressed={kind === k.kind} onClick={() => setKind(k.kind)}>{k.name}{items && <small>{items.filter((i) => k.kind === "all" || i.kind === k.kind).length}</small>}</button>)}
            <button className="only-mine" aria-pressed={mine} onClick={() => setMine(!mine)}>Only yours<small>{own}</small></button>
          </div>
          <span className="grow" />
          {drawn && <><label>Show in style <select value={style} onChange={(e) => setLook({ ...look, style: e.target.value })}>{styles.map((s) => <option key={s.id}>{s.id}</option>)}</select></label>
            <label>as <select value={look.shape} onChange={(e) => setLook({ ...look, shape: e.target.value as Shape })}><option value="wide">wide video</option><option value="tall">upright video</option></select></label></>}
        </div>
        {problem && !items && <div className="page-message"><strong>The library could not be read</strong><p>{problem}</p><button className="primary" onClick={load}>Try again</button></div>}
        {items && !groups.length && <div className="shelf-none"><strong>{mine && !own ? "Nothing of your own yet" : "Nothing found"}</strong>
          <p>{mine && !own ? "Ask your assistant, for example: “Make a scene like title-pop with my channel’s logo and save it to my library.”" : "Try another word, or show all kinds."}</p>
          <button onClick={() => { setQuery(""); setKind("all"); setMine(false); }}>Show everything</button></div>}
        {groups.map((g) => (
          <section key={g.kind} aria-label={g.name}>
            <h2>{g.name}</h2><p>{g.about}</p>
            <div className={`cards cards-${g.kind} ${look.shape === "tall" && (g.kind === "scene" || g.kind === "captions") ? "is-tall" : ""}`}>
              {g.items.map((i) => <Card key={i.id} item={i} look={{ ...look, style }} onOpen={() => setOpen(`${i.kind}/${i.id}`)} />)}
            </div>
          </section>))}
      </main>
      {opened && <Detail item={opened} look={{ ...look, style }} onClose={() => setOpen(undefined)} />}
      {changing && folder && <FolderDialog info={folder} onInfo={setFolder} onClose={() => { setChanging(false); load(); }} />}
    </div>
  );
}

function Place({ folder, own, onChange }: { folder: FolderInfo; own: number; onChange: () => void }) {
  return <div className="place">
    <div><small>Your projects{own ? ` and your own ${own === 1 ? "library item" : `${own} library items`}` : ""} are in</small><b title={folder.path}>{folder.shown}</b>
      {folder.missing && <small className="bad">This folder is not there now. If it is on another disk, connect it.</small>}
      {folder.by === "fixed" && <small>Set by CUTROOM_HOME, which goes before a choice made here</small>}
      {folder.old && <small className="attention">The folder from before the move is still there: {folder.old.path}</small>}</div>
    <button onClick={onChange}>{folder.by === "fixed" ? "Details" : folder.old ? "Change or tidy up" : "Change folder"}</button>
  </div>;
}

const Whose = ({ item }: { item: ShelfItem }) => <span className={`whose ${item.yours ? "is-yours" : ""}`} title={item.yours ? item.replaces ? "Yours is used instead of the default with this name" : "You or your assistant made this" : "Comes with Cutroom"}>{item.yours ? item.replaces ? "Yours, replaces the default" : "Yours" : "Default"}</span>;
/** The button says so when it has copied. Where a browser refuses, the text is shown to copy by hand. */
function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(false), 1800); return () => clearTimeout(t); }, [done]);
  return <button className="copy" onClick={(e) => { e.stopPropagation(); navigator.clipboard.writeText(text).then(() => setDone(true), () => { window.prompt("Copy this:", text); }); }}>{done ? "Copied" : label}</button>;
}

function Card({ item, look, onOpen }: { item: ShelfItem; look: Look; onOpen: () => void }) {
  const box = useRef<HTMLElement>(null), seen = useSeen(box), [over, setOver] = useState(false), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const enter = () => { clearTimeout(timer.current); timer.current = setTimeout(() => setOver(true), 160); }, leave = () => { clearTimeout(timer.current); setOver(false); };
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <article ref={box} className="card" data-id={item.id} onPointerEnter={(e) => { if (e.pointerType !== "touch") enter(); }} onPointerLeave={leave} onFocus={enter} onBlur={leave}>
      <button className="card-open" aria-label={`${item.id}: ${item.about}`} onClick={onOpen}><Picture item={item} look={look} seen={seen} moving={over} /></button>
      <div className="card-text"><div><h3>{item.id}</h3><Whose item={item} /></div><p>{item.problem ? <span className="bad">Cannot be used: {item.problem}</span> : item.about}</p></div>
      <Copy text={item.id} label="Copy name" />
    </article>
  );
}
function Picture({ item, look, seen, moving, large }: { item: ShelfItem; look: Look; seen: boolean; moving: boolean; large?: boolean }) {
  if (item.problem) return <div className="art art-none">This file has a mistake in it</div>;
  if (item.style) return <StyleArt s={item.style} seen={seen} moving={moving} />;
  if (item.format) return <FormatArt f={item.format} />;
  if (item.guide) return large ? null : <GuideArt text={item.guide.text} />;
  return <ScenePicture key={`${look.style}/${look.shape}`} item={item} look={look} seen={seen} moving={moving} />;
}
/** True while an element is near the visible part of the page. */
function useSeen(box: RefObject<HTMLElement | null>) {
  const [seen, setSeen] = useState(false);
  useEffect(() => { const o = new IntersectionObserver((all) => setSeen(all.at(-1)!.isIntersecting), { rootMargin: "120px" }); o.observe(box.current!); return () => o.disconnect(); }, []);
  return seen;
}

// ---- Scenes: pictures and clips drawn by the renderer. Their code never runs in this page.

const ready = new Map<string, string>();
/** Asks for a finished picture or clip while `wanted`, and again until it is there. */
function usePreview(url: string, wanted: boolean): { src?: string; state?: PreviewState } {
  const [got, setGot] = useState<{ src?: string; state?: PreviewState }>(() => ({ src: ready.get(url) }));
  useEffect(() => {
    const have = ready.get(url);
    if (have) return setGot({ src: have });
    if (!wanted) return;
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      try {
        const r = await fetch(url, { signal: stop.signal });
        if (r.status === 200) { const src = URL.createObjectURL(await r.blob()); ready.set(url, src); if (ready.size > 300) { const [old, gone] = ready.entries().next().value!; ready.delete(old); URL.revokeObjectURL(gone); } return setGot({ src }); }
        const state = await r.json() as PreviewState & { error?: string };
        if (r.status !== 202) return setGot({ state: { state: "failed", error: state.error ?? "It could not be drawn." } });
        setGot({ state }); timer = setTimeout(ask, state.state === "busy" ? 2000 : 600);
      } catch { if (!stop.signal.aborted) timer = setTimeout(ask, 3000); }
    };
    ask();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [url, wanted]);
  return got;
}
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function ScenePicture({ item, look, seen, moving }: { item: ShelfItem; look: Look; seen: boolean; moving: boolean }) {
  // Changes when the user's own scene goes in or out of place of the default.
  const at = (kind: string) => `/media/~library/${kind}/${item.id}?style=${encodeURIComponent(look.style)}&shape=${look.shape}${item.yours ? "&own" : ""}`;
  const move = moving && !calm(), still = usePreview(at("still"), seen), clip = usePreview(at("clip"), move && !!still.src), failed = still.state?.state === "failed" && still.state.error;
  return <div className={`art art-scene is-${look.shape}`}>
    {still.src ? <img src={still.src} alt="" draggable={false} /> : failed ? <span className="art-none">It could not be drawn. {failed}</span>
      : <span className="art-none">{still.state?.state === "busy" ? "Drawn after the render that is running" : still.state?.state === "drawing" ? "Drawing…" : ""}</span>}
    {move && clip.src && <video src={clip.src} autoPlay loop muted playsInline />}
    {move && still.src && !clip.src && clip.state?.state !== "failed" && <i className="art-wait" />}
  </div>;
}

// ---- Styles

const loaded = new Map<string, Promise<unknown>>();
/** Fonts get names of our own, so nothing from a style file ends up in the page's CSS. */
function useFonts(s: NonNullable<ShelfItem["style"]>, seen: boolean) {
  const [, redraw] = useState(0), name = (url: string) => `lib${[...url].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)}`;
  useEffect(() => {
    if (!seen) return;
    for (const { url } of s.fonts) if (url && !loaded.has(url)) loaded.set(url, new FontFace(name(url), `url("${url}")`, { weight: "100 900" }).load().then((f) => document.fonts.add(f)));
    Promise.allSettled(s.fonts.flatMap((f) => f.url ? [loaded.get(f.url)] : [])).then(() => redraw((n) => n + 1));
  }, [seen]);
  return (role: string): CSSProperties => { const f = s.fonts.find((x) => x.role === role)!; return { fontFamily: `${f.url ? name(f.url) : JSON.stringify(f.family.replace(/[^\w .-]/g, ""))}, system-ui, sans-serif`, fontWeight: f.weight }; };
}
function StyleArt({ s, seen, moving }: { s: NonNullable<ShelfItem["style"]>; seen: boolean; moving: boolean }) {
  const font = useFonts(s, seen), c = s.colors, word = useRef<HTMLElement>(null), k = s.caption, size = 27;
  useEffect(() => {
    if (!moving || calm()) return;
    const move = (easing: string) => word.current?.animate([{ transform: "scale(.6)", opacity: 0.2 }, { transform: "none", opacity: 1, offset: 0.35 }, { transform: "none", opacity: 1 }], { duration: 1500 * Math.min(3, s.pace), easing, iterations: Infinity });
    let a: Animation | undefined;
    try { a = move(s.ease); } catch { a = move("ease"); }
    return () => a?.cancel();
  }, [moving]);
  const cased = (t: string) => k.case === "upper" ? t.toUpperCase() : t;
  return <div className="art art-style" style={{ background: c.field ?? c.bg, color: c.onField ?? c.text }}>
    <div className="style-type"><b style={font("heading")}>Make it move</b><span style={{ ...font("body"), color: c.field ? c.onField : c.muted }}>{s.fonts[0]!.family}{s.fonts[1]!.family !== s.fonts[0]!.family && ` with ${s.fonts[1]!.family}`}</span></div>
    <span className="style-plate" style={{ ...font("body"), background: c.plate ?? c.surface, color: c.onPlate ?? c.text, borderRadius: Math.min(18, s.radius / 3) }}><i style={{ background: c.accent, color: c.onAccent, borderRadius: Math.min(12, s.radius / 4) }}>New</i>A card in this style</span>
    <div className="style-caption" style={{ ...font("caption"), fontSize: size, color: k.color, WebkitTextStroke: `${k.strokeWidth * size / 88}px ${k.stroke}`, paintOrder: "stroke fill" }}>{cased("you said")} <b ref={word} style={{ color: k.active }}>{cased("this")}</b></div>
    <div className="style-colours">{["bg", "surface", "text", "muted", "accent"].map((n) => <i key={n} title={`${n} ${c[n]}`} style={{ background: c[n] }} />)}</div>
  </div>;
}

// ---- Formats

function FormatArt({ f }: { f: NonNullable<ShelfItem["format"]> }) {
  const H = 150, w = Math.min(250, H * f.width / f.height), h = w * f.height / f.width, x = (320 - w) / 2, y = (180 - h) / 2, { top, right, bottom, left } = f.safe, inner = { x: x + left * w, y: y + top * h, w: (1 - left - right) * w, h: (1 - top - bottom) * h };
  const row = { top: inner.y + 8, upper: y + h * (h > w ? .27 : .17), middle: y + h / 2, lower: inner.y + inner.h - 10 }[f.captions ?? "lower"] ?? y + h / 2;
  return <div className="art art-format"><svg viewBox="0 0 320 180" role="img" aria-label={`${f.width} by ${f.height}. The app covers ${Math.round(top * 100)}% at the top, ${Math.round(right * 100)}% on the right, ${Math.round(bottom * 100)}% at the bottom and ${Math.round(left * 100)}% on the left.`}>
    <path className="covered" fillRule="evenodd" d={`M${x} ${y}h${w}v${h}h${-w}z M${inner.x} ${inner.y}v${inner.h}h${inner.w}v${-inner.h}z`} />
    <rect className="frame-line" x={x} y={y} width={w} height={h} rx="4" />
    <rect className="safe-line" x={inner.x} y={inner.y} width={inner.w} height={inner.h} rx="2" />
    <path className="caption-line" d={`M${inner.x + inner.w * .18} ${row}h${inner.w * .64}`} />
    <text x={inner.x + inner.w / 2} y={y + h / 2 - 1}>{f.width} × {f.height}</text>
    <text className="minor" x={inner.x + inner.w / 2} y={y + h / 2 + 12}>{length(f.duration)}</text>
  </svg></div>;
}
const length = ({ min, max }: { min: number; max: number }) => { const t = (s: number) => s < 100 ? `${s} s` : `${Math.round(s / 60)} min`; return `${t(min)} to ${t(max)}`; };

// ---- Guides

function GuideArt({ text }: { text: string }) {
  const parts = text.split("\n").filter((l) => /^##\s/.test(l)).slice(0, 5).map((l) => l.replace(/^#+\s*(\d+\.\s*)?/, ""));
  return <div className="art art-guide"><b>{text.split("\n")[0]!.replace(/^#+\s*/, "")}</b><ol>{parts.map((p, i) => <li key={i}>{p}</li>)}</ol></div>;
}
const inline = (s: string): ReactNode[] => s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((p, i) => p.startsWith("**") && p.length > 4 ? <b key={i}>{p.slice(2, -2)}</b> : p.startsWith("`") && p.length > 2 ? <code key={i}>{p.slice(1, -1)}</code> : p);
/** The few parts of Markdown that guides use, as elements. HTML in a guide stays text. */
function Prose({ text }: { text: string }) {
  const out: ReactNode[] = [], lines = text.split("\n");
  const run = (i: number, is: RegExp) => { let j = i; while (j < lines.length && is.test(lines[j]!)) j++; return j; };
  for (let i = 0; i < lines.length;) {
    const l = lines[i]!, key = i;
    if (l.startsWith("```")) { let j = i + 1; while (j < lines.length && !lines[j]!.startsWith("```")) j++; out.push(<pre key={key}>{lines.slice(i + 1, j).join("\n")}</pre>); i = j + 1; }
    else if (/^#{1,6}\s/.test(l)) { out.push(l.startsWith("# ") ? <h3 key={key}>{inline(l.slice(2))}</h3> : <h4 key={key}>{inline(l.replace(/^#+\s*/, ""))}</h4>); i++; }
    else if (/^\s*[-*]\s/.test(l)) { const j = run(i, /^\s*[-*]\s|^\s{2,}\S/); out.push(<ul key={key}>{lines.slice(i, j).map((x, n) => <li key={n}>{inline(x.replace(/^\s*[-*]\s/, ""))}</li>)}</ul>); i = j; }
    else if (/^\d+\.\s/.test(l)) { const j = run(i, /^\d+\.\s|^\s{2,}\S/); out.push(<ol key={key}>{lines.slice(i, j).map((x, n) => <li key={n}>{inline(x.replace(/^\d+\.\s/, ""))}</li>)}</ol>); i = j; }
    else if (l.startsWith("|")) { const j = run(i, /^\|/), cells = lines.slice(i, j).filter((x) => !/^\|[\s:|-]+\|?$/.test(x)).map((x) => x.replace(/^\||\|\s*$/g, "").split("|")); out.push(<table key={key}><tbody>{cells.map((r, n) => <tr key={n}>{r.map((c, m) => n ? <td key={m}>{inline(c.trim())}</td> : <th key={m}>{inline(c.trim())}</th>)}</tr>)}</tbody></table>); i = j; }
    else { if (l.trim()) out.push(<p key={key}>{inline(l)}</p>); i++; }
  }
  return <div className="prose">{out}</div>;
}

// ---- One item, large

function Detail({ item, look, onClose }: { item: ShelfItem; look: Look; onClose: () => void }) {
  const d = useRef<HTMLDialogElement>(null), { style: s, format: f, scene, guide } = item;
  useEffect(() => { d.current?.showModal(); }, []);
  return <dialog ref={d} className={`detail ${guide ? "is-text" : ""}`} aria-label={item.id} onClose={onClose} onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
    <div className="dialog-body">
      <div className="detail-head"><h2>{item.id}</h2><Whose item={item} /><span className="grow" /><Copy text={item.id} label="Copy name" /><form method="dialog"><button aria-label="Close" title="Close (Esc)">×</button></form></div>
      <Picture item={item} look={look} seen moving large />
      {item.problem ? <p className="bad">Cannot be used: {item.problem}</p> : !guide && <p>{item.about}</p>}
      {!item.problem && <blockquote>{kindOf(item.kind).ask(item.id)}</blockquote>}
      {scene && item.kind === "scene" && <p className="facts">{scene.seconds} seconds unless you say otherwise.{scene.three && " Drawn in 3D."} The words shown are examples; in a video they are yours.</p>}
      {scene && scene.options.length > 0 && <details open={scene.options.length < 9}><summary>What can be changed ({scene.options.length})</summary><dl>{scene.options.map((o) => <div key={o.name}><dt>{o.name}</dt><dd>{o.about}</dd></div>)}</dl></details>}
      {s && <dl>{s.fonts.map((x) => <div key={x.role}><dt>{x.role}</dt><dd>{x.family}, weight {x.weight}</dd></div>)}<div><dt>colours</dt><dd className="colour-list">{Object.entries(s.colors).map(([n, v]) => <span key={n}><i style={{ background: v }} />{n} {v}</span>)}</dd></div></dl>}
      {f && <dl><div><dt>size</dt><dd>{f.width} × {f.height}, {f.fps} frames a second</dd></div><div><dt>length</dt><dd>{length(f.duration)}</dd></div>
        <div><dt>kept clear</dt><dd>top {Math.round(f.safe.top * 100)}%, right {Math.round(f.safe.right * 100)}%, bottom {Math.round(f.safe.bottom * 100)}%, left {Math.round(f.safe.left * 100)}%. Apps put buttons and text there, so captions and graphics stay out.</dd></div>
        {f.pacing.length > 0 && <div><dt>pace</dt><dd>{f.pacing.join(" ")}</dd></div>}</dl>}
      {guide && <Prose text={guide.text} />}
      <div className="where"><small>{item.yours ? "Your file" : "Comes with Cutroom, at"}</small><code>{item.file}</code><Copy text={item.file} label="Copy path" />
        {item.replaces && <><small>Used instead of the default at</small><code>{item.replaces}</code></>}
        {!item.yours && <small>To change it, ask your assistant to save its own version under the same name. The default stays as it is.</small>}</div>
    </div>
  </dialog>;
}
