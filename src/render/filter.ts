/**
 * The last gate before ffmpeg. Some filters write files or read others (metadata, movie, sendcmd), so text that reaches a
 * graph unchecked is as good as a shell. Every graph goes through safeFilter, whatever was checked before.
 */
const ALLOWED = new Set([
  "null", "split", "scale", "crop", "pad", "fps", "setpts", "settb", "setsar", "setparams", "format", "trim", "tpad", "loop", "reverse", "color", "geq", "gblur", "eq",
  "zscale", "tonemap", "lut3d", "chromakey", "despill", "perspective", "overlay", "vstack", "hstack", "alphamerge", "xfade", "fade",
  "anull", "asplit", "aresample", "aformat", "atrim", "asetpts", "adelay", "apad", "afade", "volume", "amix", "amerge", "amultiply", "pan", "rubberband", "highpass", "bandpass",
  "afftdn", "sidechaincompress", "alimiter", "ebur128",
]);
export function safeFilter(graph: string): string {
  // Outside quotes and [labels], commas and semicolons only ever separate filters.
  const bare = graph.replace(/'[^']*'/g, "").replace(/\[[\w:]+\]/g, "");
  if (/['\\\[\]]/.test(bare)) throw new Error("Internal error: malformed filter graph.");
  for (const step of bare.split(/[,;]/)) {
    const name = step.trim().split("=")[0]!;
    if (!ALLOWED.has(name)) throw new Error(`Internal error: the filter "${name.replace(/[^\w-]/g, "").slice(0, 20)}" is not allowed.`);
  }
  // A colour table is a file, so its name must be one that Cutroom writes, in the folder ffmpeg runs in.
  for (const [, value] of graph.matchAll(/lut3d(?:@\w+)?=?([^,;[]*)/g)) if (!/^[0-9a-f]{16}\.cube:interp=tetrahedral$/.test(value!)) throw new Error("Internal error: unexpected colour table.");
  if (/\b(NaN|Infinity|undefined|null(?=[:)=]))\b/.test(graph) || /(^|[:'=])(file|filename)=/.test(graph)) throw new Error("Internal error: a value in the filter graph is not a number.");
  return graph;
}
/** A finite number, checked at run time: types say nothing about what came from a file. */
export function num(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("Internal error: expected a number in the filter graph.");
  return v;
}
