import type { Library, OutputSummary, VersionSummary } from "../../src/studio/types.ts";
import type { Ref } from "./api.ts";
import { ago, latest } from "./util.ts";

export const keyOf = (r: Ref) => `${r.p}/${r.o}/${r.n}`;

export function renderLabel(v: VersionSummary) {
  if (v.rendering?.status === "failed") return "Render failed";
  if (v.rendering) return v.rendering.status === "queued" ? "Waiting to render" : `Rendering ${Math.round(v.rendering.progress * 100)}%`;
  return v.video ? (v.video.quality === "final" ? "Final" : "Draft") : "Not rendered";
}
type Props = { library: Library; current?: Ref; fresh: Set<string>; go: (r: Ref) => void };

/** Projects, their outputs, and the versions of the output being reviewed. */
export function Rail({ library, current, fresh, go }: Props) {
  return (
    <nav className="rail-list" aria-label="Projects and versions">
      {library.projects.map((p) => (
        <section key={p.id}>
          <h2 title={p.title}>{p.title}</h2>
          {p.error && <p className="rail-problem" title={p.error}>This project’s file is damaged and could not be opened.</p>}
          {!p.error && !p.outputs.length && <p className="rail-empty">{p.mediaCount ? `${p.mediaCount} source file${p.mediaCount === 1 ? "" : "s"}, no edits yet` : "No footage yet"}</p>}
          {p.outputs.map((o) => <Output key={o.id} p={p.id} o={o} current={current} fresh={fresh} go={go} />)}
        </section>
      ))}
    </nav>
  );
}
function Output({ p, o, current, fresh, go }: { p: string; o: OutputSummary } & Omit<Props, "library">) {
  const selected = current?.p === p && current.o === o.id, last = latest(o);
  if (!last) return <p className="rail-empty">{o.title}: being created</p>;
  const picture = o.versions.findLast((v) => v.video)?.video?.poster;
  const isFresh = o.versions.some((v) => fresh.has(keyOf({ p, o: o.id, n: v.n })));
  return (
    <div className={`output ${selected ? "is-open" : ""}`}>
      <button className="output-head" aria-expanded={selected} onClick={() => { if (!selected) go({ p, o: o.id, n: last.n }); }}>
        <span className="thumb">{picture && <img src={picture} alt="" loading="lazy" />}</span>
        <span className="output-name">{o.title}<small>{selected ? `${o.versions.length} version${o.versions.length === 1 ? "" : "s"}` : `v${last.n} · ${renderLabel(last)}`}{!selected && isFresh && <b className="new">New</b>}</small></span>
      </button>
      {selected && (
        <ol className="versions">
          {o.versions.toReversed().map((v) => (
            <li key={v.n}>
              <button aria-current={current.n === v.n ? "true" : undefined} onClick={() => go({ p, o: o.id, n: v.n })}>
                <span className="version-top"><b>v{v.n}</b>
                  <span className={v.video && !v.rendering ? "" : "attention"}>{renderLabel(v)}</span>
                  {fresh.has(keyOf({ p, o: o.id, n: v.n })) && <b className="new">New</b>}
                  {v.openNotes > 0 && <span className="count" title={`${v.openNotes} open note${v.openNotes === 1 ? "" : "s"}`}>{v.openNotes}<span className="sr"> open notes</span></span>}
                </span>
                <span className="version-summary">{v.summary}</span>
                <time dateTime={v.createdAt}>{ago(v.createdAt)}</time>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
