import type { Media, Timeline } from "../core/schema.ts";
import { getProject, readJson } from "../core/store.ts";
import { Sidecar } from "./fetch.ts";

export type Credit = { mediaId: string; text: string; license: string; url?: string };
export type Credits = {
  /** Ready to paste into a description. Empty when nothing used needs credit. */
  text: string;
  required: Credit[];
  /** Used, credit welcome but not required. */
  optional: Credit[];
  /** Used without a known permission: the user should decide before publishing. */
  unlicensed: Credit[];
};

/** Credits for downloaded media that this edit really uses. */
export async function credits(projectId: string, t: Timeline): Promise<Credits> {
  const project = await getProject(projectId);
  const used = new Set([
    ...t.main.flatMap((c) => [c.mediaId, ...(c.secondary?.mediaId ? [c.secondary.mediaId] : []), ...[c.repair, c.secondary?.repair].flatMap((r) => (r?.cut?.mediaId ? [r.cut.mediaId] : []))]),
    ...t.overlays.flatMap((o) => (o.type === "media" ? [o.mediaId] : [])), ...t.audio.music.map((m) => m.mediaId), ...t.audio.sfx.map((s) => s.sound),
  ]);
  const out: Credits = { text: "", required: [], optional: [], unlicensed: [] };
  for (const m of project.media.filter((x): x is Media & { attribution: NonNullable<Media["attribution"]> } => used.has(x.id) && !!x.attribution)) {
    const a = m.attribution, side = await readJson(`${m.path}.json`, Sidecar).catch(() => undefined);
    const open = /^(CC|GFDL)/i.test(a.license) && a.creditRequired, link = open ? side?.licenseUrl : undefined;
    const credit: Credit = {
      mediaId: m.id, license: a.license, ...(a.url && { url: a.url }),
      text: side?.credit ?? `"${side?.title ?? m.name}"${a.author ? ` by ${a.author}` : ""}, ${a.source === "giphy" ? "Powered by GIPHY" : a.source}${a.url ? ` (${a.url})` : ""}, ${a.license === "unknown" ? "licence unknown" : a.license}${link ? ` (${link})` : ""}${open ? ", edited" : ""}`,
    };
    (/^(unknown|not licensed)/i.test(a.license) ? out.unlicensed : a.creditRequired ? out.required : out.optional).push(credit);
  }
  out.text = out.required.map((c) => c.text).join("\n");
  return out;
}
