/** Finds clips whose framing makes the face too large. */
import { faceTrack } from "../analyze/index.ts";
import type { FaceTrack } from "../analyze/types.ts";
import type { Project, Timeline } from "../core/schema.ts";
import { clipSpans, outputToSource } from "../core/time.ts";
import { clipView } from "../render/video.ts";
import { plural } from "./text.ts";

/** Share of the frame's width that a face, ear to ear, may take before it looks pressed against the lens. */
const TOO_WIDE = 0.5;
type Look = (projectId: string, mediaId: string, range: { start: number; end: number; signal?: AbortSignal }) => Promise<FaceTrack>;

/** At output times, for clips that lose their sides to fill the frame. Detection is cached, so after drawing frames this is quick. */
export async function largeFaces(project: Project, t: Timeline, times: number[], signal?: AbortSignal, look: Look = faceTrack): Promise<string | undefined> {
  const spans = clipSpans(t), found = new Map<string, number>(), video = new Map(project.media.map((m) => [m.id, { video: m.kind !== "audio" }]));
  for (const x of times) {
    const span = spans.find((s) => x >= s.start && x < s.end), view = span && clipView(video, span.clip), m = project.media.find((y) => y.id === view?.id);
    if (!span || !view || view.layout.type !== "fill" || m?.kind !== "video" || !m.width || !m.height || ["gameplay", "screen"].includes(m.role)) continue;
    const shown = m.height * t.format.width / t.format.height / m.width;
    if (shown > 0.9) continue;
    const at = view.from + outputToSource(span, x) - span.clip.in, track = await look(project.id, m.id, { start: Math.max(0, at - 0.5), end: at + 0.5, ...(signal && { signal }) }).catch(() => undefined);
    const face = track?.samples.toSorted((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0], z = span.clip.zoom, id = span.clip.id.replace(/_\d+$/, "");
    if (face) found.set(id, Math.max(found.get(id) ?? 0, face.w / shown * (z ? Math.max(z.from, z.to) : 1)));
  }
  const large = [...found].filter(([, share]) => share > TOO_WIDE);
  if (!large.length) return undefined;
  const ids = large.map(([id]) => id);
  return `The face takes up to ${Math.min(100, Math.round(Math.max(...large.map(([, s]) => s)) * 100))}% of the frame's width in ${plural(ids.length, "clip")} (${ids.join(", ")}), which looks too close. Usually better: {"op":"change","ids":${JSON.stringify(ids)},"set":{"layout":"medium"}}. Frame other clips of the same shot alike.`;
}
