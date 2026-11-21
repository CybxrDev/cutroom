import { useLayoutEffect } from "react";
import type { RefObject } from "react";
import type { Rect } from "../../src/core/schema.ts";
import type { NoteView, VersionView } from "../../src/studio/types.ts";
import { useTime } from "./player.ts";
import { clock, span, wordsIn } from "./util.ts";

export type Draft = { text: string; mark?: { start: number; end?: number }; rect?: Rect; editing?: NoteView; resume?: boolean };
type Props = {
  draft: Draft; view: VersionView; timeline: boolean; input: RefObject<HTMLTextAreaElement | null>; error?: string;
  onChange: (d: Draft) => void; onBegin: () => void; onSave: () => void; onCancel: () => void; onLeave: () => void;
};

/** Always on screen, so writing a note never starts with opening something. */
export function Composer({ draft, view, timeline, input, error, onChange, onBegin, onSave, onCancel, onLeave }: Props) {
  const { mark, rect, editing, text } = draft;
  const foreign = editing && editing.version !== view.n;
  useLayoutEffect(() => { const el = input.current; if (el) { el.style.height = "0"; el.style.height = `${Math.min(120, el.scrollHeight)}px`; } }, [text, input]);
  const quote = mark && !foreign ? wordsIn(view, mark.start, mark.end) : "";
  return (
    <form className={`composer ${mark ? "is-active" : ""}`} aria-label={editing ? "Edit note" : "New note"} onSubmit={(e) => { e.preventDefault(); onSave(); }}>
      <div className="composer-context">
        {editing && <strong>Editing{foreign ? ` a v${editing.version} note` : ""}</strong>}
        {mark ? <span className="chip">{span(mark)}{mark.end !== undefined && !foreign && <button type="button" aria-label="Use only the start time" onClick={() => onChange({ ...draft, mark: { start: mark.start } })}>×</button>}</span> : <Hint timeline={timeline} />}
        {rect && <span className="chip">Area{!foreign && <button type="button" aria-label="Remove the marked area" onClick={() => onChange({ ...draft, rect: undefined })}>×</button>}</span>}
        {quote && <q>{quote}</q>}
        {error && <span className="composer-error" role="alert">Not saved. {error}</span>}
      </div>
      <div className="composer-row">
        <textarea ref={input} rows={1} value={text} maxLength={4000} aria-label="What should change?" placeholder="What should change?"
          onFocus={onBegin} onBlur={onLeave} onChange={(e) => onChange({ ...draft, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSave(); }
            else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
          }} />
        {(mark || text) && <button type="button" onClick={onCancel}>Cancel</button>}
        <button className="primary" disabled={!text.trim()}>{editing ? "Save" : "Add note"}</button>
      </div>
    </form>
  );
}
function Hint({ timeline }: { timeline: boolean }) {
  const t = useTime();
  return <span className="hint"><kbd>N</kbd> notes {clock(t)}<span className="hint-more">. {timeline ? "Drag the timeline to mark a stretch, or the video to mark an area." : "Drag on the video to mark an area."}</span></span>;
}
