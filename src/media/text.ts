const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (all, hex?: string, dec?: string, name?: string) => {
  const code = hex ? parseInt(hex, 16) : dec ? Number(dec) : 0;
  return code ? (code <= 0x10ffff ? String.fromCodePoint(code) : "") : ENTITIES[name?.toLowerCase() ?? ""] ?? all;
});
/** Text from outside, made safe to show: no markup, control or invisible characters, bounded length. */
export function clean(value: unknown, max = 120): string {
  const s = decode(String(value ?? "").replace(/<[^>]*>/g, " ")).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s;
}
export const decodeEntities = decode;

const NOISE = new Set("a an the of at in on to for with and or from by my me is it this that some someone something meme memes reaction reactions gif gifs video videos clip clips footage photo photos picture pictures image images stock broll roll b shot template funny".split(" "));
export const words = (s: string): string[] => s.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
/** The words that say what is wanted, without filler such as "stock footage of". */
export const terms = (query: string): string[] => {
  const all = [...new Set(words(query))], useful = all.filter((w) => !NOISE.has(w));
  return useful.length ? useful : all;
};
const stem = (w: string) => { const s = w.replace(/(?:ies|ings?|ers?|ed|es|s|e|y)$/, "").replace(/([^aeiou])\1$/, "$1"); return s.length >= 3 ? s : w; };
/** Share of the terms found in the text. Longer words also match compounds such as "nighttime". */
export function coverage(query: string[], text: string): number {
  const have = [...new Set(words(text).map(stem))];
  const found = query.filter((q) => { const s = stem(q); return have.some((h) => h === s || (s.length >= 4 && h.startsWith(s))); });
  return query.length ? found.length / query.length : 0;
}
