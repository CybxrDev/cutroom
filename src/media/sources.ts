import { z } from "zod";
import { getJson } from "./net.ts";
import { MEME_TAGS } from "./memes.ts";
import { clean, coverage, terms } from "./text.ts";
import type { Item, Orientation, SourceName, StockKind, Variant } from "./types.ts";

export type SourceQuery = { query: string; kind: StockKind; orientation?: Orientation; minDuration?: number; signal?: AbortSignal };
export type Source = {
  kinds: StockKind[]; env?: string;
  /** Whether answers may be kept on disk for a day. Pixabay requires it; GIPHY forbids it. */
  cache: boolean;
  search: (q: SourceQuery, key: string) => Promise<{ items: Item[]; warning?: string }>;
};

const n = z.coerce.number();
/** Keeps the entries that parse, so one odd record does not lose the rest. */
const each = <S extends z.ZodType>(schema: S, list: unknown[], make: (x: z.infer<S>) => Item | undefined) =>
  list.flatMap((x) => { const p = schema.safeParse(x), item = p.success ? make(p.data) : undefined; return item?.variants.length ? [item] : []; });
const https = (u: string) => (u.startsWith("//") ? `https:${u}` : u.replace(/^http:/, "https:"));
const biggest = (v: Variant[]) => v.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a), { url: "", width: 0, height: 0 });
const params = (o: Record<string, string | number | undefined>) => new URLSearchParams(Object.entries(o).filter((e) => e[1] !== undefined).map(([k, v]) => [k, String(v)])).toString();

const SHARE_ALIKE = "Share-alike: a video using it may have to be shared under the same licence.";

/** The widths Wikimedia keeps ready, of those large enough to use. Made from its address for the 500 pixel one. */
const STEPS = [1280, 1920, 3840];
const readyMade = (thumb: string, width: number, height: number): Variant[] => thumb.includes("/500px-") ? STEPS.filter((w) => w < width).map((w) => ({ url: thumb.replace("/500px-", `/${w}px-`), width: w, height: Math.round((w * height) / width) })) : [];

/* ---------- Openverse: openly licensed images. Anonymous use allows few searches a day, so one request each. ---------- */
const OpenverseItem = z.object({
  id: z.string(), title: z.string().nullish(), foreign_landing_url: z.string(), url: z.string(), thumbnail: z.string(), creator: z.string().nullish(),
  license: z.string(), license_version: z.string().nullish(), license_url: z.string().nullish(), width: n.nullish(), height: n.nullish(),
  tags: z.array(z.object({ name: z.string() })).nullish(), mature: z.boolean().nullish(), filetype: z.string().nullish(),
});
const licenceOf = (x: z.infer<typeof OpenverseItem> | z.infer<typeof OpenverseSound>) => {
  const free = x.license === "cc0" || x.license === "pdm";
  return { license: x.license === "cc0" ? "CC0 1.0" : free ? "Public domain" : `CC ${x.license.toUpperCase()} ${x.license_version ?? ""}`.trim(), ...(x.license_url && { licenseUrl: x.license_url }), creditRequired: !free };
};
const warnLeft = (headers: Record<string, unknown>) => {
  const left = Number(headers["x-ratelimit-available-anon_search"] ?? NaN);
  return left <= 3 && { warning: `Openverse allows ${left} more new searches today from this connection. Repeated searches are answered from the cache.` };
};
/** Openverse's own thumbnail service answers 424 for files hosted by Wikimedia, so those use Wikimedia's thumbnail. */
const openversePreview = (x: { url: string; thumbnail: string }, width: number) => {
  const m = /^(https:\/\/upload\.wikimedia\.org\/wikipedia\/commons)\/(\w\/\w\w)\/([^/?]+\.(?:jpe?g|png|webp))$/i.exec(x.url);
  return m && width > 500 ? `${m[1]}/thumb/${m[2]}/${m[3]}/500px-${m[3]}` : x.thumbnail;
};
async function openverse(q: SourceQuery) {
  const { data, headers } = await getJson(`https://api.openverse.org/v1/images/?${params({
    q: terms(q.query).join(" "), page_size: 20, license_type: "commercial,modification", extension: "jpg,png,webp",
    aspect_ratio: q.orientation && { portrait: "tall", landscape: "wide", square: "square" }[q.orientation],
  })}`, { signal: q.signal });
  const items = each(OpenverseItem, z.object({ results: z.array(z.unknown()) }).parse(data).results, (x) => {
    if (x.mature || !x.width || !x.height || x.filetype === "svg") return undefined;
    const thumbs = /^https:\/\/upload\.wikimedia\.org\//.test(x.url) ? openversePreview(x, x.width) : "";
    return {
      source: "openverse", id: x.id, kind: "image", title: clean(x.title) || "Untitled", ...(x.creator && { author: clean(x.creator, 80) }), previewUrl: openversePreview(x, x.width), pageUrl: x.foreign_landing_url,
      width: x.width, height: x.height, ...licenceOf(x), ...(x.license === "by-sa" && { notes: [SHARE_ALIKE] }),
      variants: [{ url: x.url, width: x.width, height: x.height }, ...readyMade(thumbs, x.width, x.height)], tags: (x.tags ?? []).map((t) => t.name).join(" "),
    };
  });
  return { items, ...warnLeft(headers) };
}

const OpenverseSound = OpenverseItem.omit({ thumbnail: true, width: true, height: true }).extend({ duration: n.nullish(), genres: z.array(z.string()).nullish(), category: z.string().nullish(), filesize: n.nullish() });
/** Licences that allow use in a video that earns money, and cutting it. Openverse is asked for these only; this is the second lock. */
const USABLE = new Set(["cc0", "pdm", "by", "by-sa"]);
const SOUND_WORDS = new Set("music song songs track tracks tune background sound sounds effect effects sfx audio free".split(" "));
/** Music and sound effects, through the same service: Jamendo, Freesound, Wikimedia and others. */
async function openverseSound(q: SourceQuery) {
  const all = terms(q.query), said = all.filter((w) => !SOUND_WORDS.has(w));
  const { data, headers } = await getJson(`https://api.openverse.org/v1/audio/?${params({
    q: (said.length ? said : all).join(" "), page_size: 20, license_type: "commercial,modification", category: q.kind === "music" ? "music" : "sound_effect",
  })}`, { signal: q.signal });
  const items = each(OpenverseSound, z.object({ results: z.array(z.unknown()) }).parse(data).results, (x) => {
    if (x.mature || !USABLE.has(x.license) || !x.duration) return undefined;
    const tags = [...new Set([...(x.genres ?? []), ...(x.tags ?? []).map((t) => t.name)])];
    return {
      source: "openverse", id: x.id, kind: q.kind, title: clean(x.title) || "Untitled", ...(x.creator && { author: clean(x.creator, 80) }), previewUrl: "", pageUrl: x.foreign_landing_url,
      width: 0, height: 0, duration: x.duration / 1000, ...licenceOf(x), notes: [...(tags.length ? [clean(tags.slice(0, 8).join(", "), 90)] : []), ...(x.license === "by-sa" ? [SHARE_ALIKE] : [])],
      variants: [{ url: x.url, width: 0, height: 0, ...(x.filesize && { bytes: x.filesize }) }], tags: tags.join(" "),
    };
  });
  return { items, ...warnLeft(headers) };
}

/* ---------- Wikimedia Commons ---------- */
const Meta = z.record(z.string(), z.object({ value: z.unknown() }));
const CommonsInfo = z.object({
  url: z.string(), descriptionurl: z.string(), width: n, height: n, size: n, mime: z.string(), duration: n.optional(), thumburl: z.string().optional(), extmetadata: Meta.optional(),
  derivatives: z.array(z.object({ src: z.string(), type: z.string(), width: n, height: n, transcodekey: z.string().optional() })).optional(),
});
const CommonsPage = z.object({ title: z.string(), imageinfo: z.array(CommonsInfo).optional(), videoinfo: z.array(CommonsInfo).optional() });
async function wikimedia(q: SourceQuery) {
  const video = q.kind === "video";
  const filter = video ? "filetype:video" : q.kind === "gif" ? "filemime:image/gif" : "filetype:bitmap -filemime:gif fileres:>1000";
  const found = z.object({ pages: z.array(z.object({ title: z.string() })) }).parse((await getJson(
    `https://commons.wikimedia.org/w/rest.php/v1/search/page?${params({ q: `${filter} ${terms(q.query).join(" ")}`, limit: 50 })}`, { signal: q.signal })).data).pages;
  const titles = found.map((p) => p.title).filter((t) => t.startsWith("File:") && !t.includes("|"));
  if (!titles.length) return { items: [] };
  const prop = video ? { prop: "videoinfo", viurlwidth: 500, viprop: "derivatives|url|size|mime|extmetadata" } : { prop: "imageinfo", iiurlwidth: 500, iiprop: "url|size|mime|extmetadata" };
  const { data } = await getJson(`https://commons.wikimedia.org/w/api.php?${params({ action: "query", format: "json", formatversion: 2, ...prop, titles: titles.join("|") })}`, { signal: q.signal });
  const pages = z.object({ query: z.object({ pages: z.array(z.unknown()) }) }).parse(data).query.pages;
  const order = new Map(titles.map((t, i) => [t, i])), rank = (p: unknown) => order.get((p as { title: string }).title) ?? 99;
  return { items: each(CommonsPage, pages.sort((a, b) => rank(a) - rank(b)), (p) => {
    const i = (p.videoinfo ?? p.imageinfo)?.[0];
    if (!i?.width || !i.height) return undefined;
    const meta = (k: string, max?: number) => clean(i.extmetadata?.[k]?.value, max);
    const license = meta("LicenseShortName", 60);
    if (!license) return undefined;
    const thumb = i.thumburl ?? "", original = { url: i.url, width: i.width, height: i.height, bytes: i.size };
    const web = /^image\/(jpeg|png|webp|gif)$/.test(i.mime);
    const variants: Variant[] = video
      ? [original, ...(i.derivatives ?? []).filter((d) => d.width && d.src !== i.url && !/mpeg4\.mov|mjpeg/.test(d.transcodekey ?? "")).map((d) => ({ url: d.src, width: d.width, height: d.height }))]
      : [...(web ? [original] : []), ...(q.kind === "gif" ? [] : readyMade(thumb, i.width, i.height))];
    const pd = /^(cc0|public domain|pd\b|no restrictions)/i.test(license), notes = [
      ...(/\bSA\b/i.test(license) ? [SHARE_ALIKE] : []),
      ...(meta("Restrictions").includes("trademark") ? ["Shows a trademark."] : []), ...(meta("Restrictions").includes("personality") ? ["Shows a recognisable person; do not imply they endorse anything."] : []),
    ];
    const assessed = meta("Assessments");
    return {
      source: "wikimedia", id: p.title.slice(5), kind: q.kind, title: clean(p.title.slice(5).replace(/\.\w{3,4}$/, "").replaceAll("_", " ")), ...(meta("Artist") && { author: meta("Artist", 80) }),
      previewUrl: thumb || i.url, pageUrl: i.descriptionurl, width: i.width, height: i.height, ...(video && { duration: i.duration ?? 0 }),
      license, ...(i.extmetadata?.LicenseUrl && { licenseUrl: https(meta("LicenseUrl", 300)) }), creditRequired: !pd && meta("AttributionRequired") !== "false", ...(notes.length && { notes }),
      variants, tags: `${meta("ImageDescription", 400)} ${meta("Categories", 600).replaceAll("|", " ")}`, quality: /featured/.test(assessed) ? 1 : /quality|valued/.test(assessed) ? 0.7 : 0,
    };
  }) };
}

/* ---------- Imgflip: its 100 most used templates; the full search is paid ---------- */
const Meme = z.object({ id: z.string(), name: z.string(), url: z.string(), width: n, height: n });
async function imgflip(q: SourceQuery) {
  const { data } = await getJson("https://api.imgflip.com/get_memes", { signal: q.signal });
  const wanted = terms(q.query);
  const items = each(Meme, z.object({ data: z.object({ memes: z.array(z.unknown()) }) }).parse(data).data.memes, (m) => ({
    source: "imgflip", id: m.id, kind: "meme", title: clean(m.name), previewUrl: m.url, pageUrl: `https://imgflip.com/memetemplate/${encodeURIComponent(m.id)}`, width: m.width, height: m.height,
    license: "Not licensed (popular meme template)", creditRequired: false, notes: ["Rights stay with the original owner. Memes are widely reused, but nobody has granted permission; avoid them in paid advertising."],
    variants: [{ url: m.url, width: m.width, height: m.height }], tags: MEME_TAGS[m.name] ?? "",
  }));
  const match = (i: Item) => { const all = coverage(wanted, `${i.title} ${i.tags}`); return all && all + coverage(wanted, `${i.title} ${i.tags.split(" ").slice(0, 2).join(" ")}`); };
  return { items: items.map((i) => [i, match(i)] as const).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]).map((x) => x[0]) };
}

/* ---------- Sources that need a key ---------- */
const PEXELS = { license: "Pexels License", licenseUrl: "https://www.pexels.com/license/", creditRequired: false };
const PexelsPhoto = z.object({ id: n, width: n, height: n, url: z.string(), photographer: z.string(), alt: z.string().nullish(), src: z.object({ original: z.string(), medium: z.string() }) });
const PexelsVideo = z.object({
  id: n, width: n, height: n, url: z.string(), image: z.string(), duration: n, user: z.object({ name: z.string() }),
  video_files: z.array(z.object({ quality: z.string().nullish(), file_type: z.string(), width: n.nullish(), height: n.nullish(), link: z.string() })),
});
async function pexels(q: SourceQuery, key: string) {
  const video = q.kind === "video";
  const { data } = await getJson(`https://api.pexels.com/v1/${video ? "videos/" : ""}search?${params({ query: terms(q.query).join(" "), orientation: q.orientation, per_page: 40 })}`, { headers: { authorization: key }, signal: q.signal });
  if (!video) return { items: each(PexelsPhoto, z.object({ photos: z.array(z.unknown()) }).parse(data).photos, (p) => {
    // The image host resizes on request, which avoids downloading 20MB camera files.
    const sized = [1920, 3840].filter((w) => w < p.width).map((w) => ({ url: `${p.src.original}?auto=compress&cs=tinysrgb&w=${w}`, width: w, height: Math.round((w * p.height) / p.width) }));
    return { source: "pexels", id: String(p.id), kind: "image", title: clean(p.alt) || "Untitled", author: clean(p.photographer, 80), previewUrl: p.src.medium, pageUrl: p.url, width: p.width, height: p.height, ...PEXELS,
      variants: [{ url: p.src.original, width: p.width, height: p.height }, ...sized], tags: p.url.split("/").at(-2)?.replaceAll("-", " ") ?? "" };
  }) };
  return { items: each(PexelsVideo, z.object({ videos: z.array(z.unknown()) }).parse(data).videos, (v) => {
    const variants = v.video_files.filter((f) => f.width && f.height && f.file_type === "video/mp4" && f.quality !== "hls").map((f) => ({ url: f.link, width: f.width!, height: f.height! }));
    const title = v.url.split("/").filter(Boolean).at(-1)?.replace(/-?\d+$/, "").replaceAll("-", " ") ?? "", top = biggest(variants);
    return { source: "pexels", id: `v${v.id}`, kind: "video", title: clean(title) || "Untitled", author: clean(v.user.name, 80), previewUrl: v.image, pageUrl: v.url, width: top.width, height: top.height, duration: v.duration, ...PEXELS, variants, tags: "" };
  }) };
}

const PIXABAY = { license: "Pixabay Content License", licenseUrl: "https://pixabay.com/service/license-summary/", creditRequired: false };
const PixabayImage = z.object({ id: n, pageURL: z.string(), tags: z.string(), webformatURL: z.string(), largeImageURL: z.string(), imageWidth: n, imageHeight: n, user: z.string() });
const Rendition = z.object({ url: z.string(), width: n, height: n, size: n, thumbnail: z.string().optional() });
const PixabayVideo = z.object({ id: n, pageURL: z.string(), tags: z.string(), duration: n, user: z.string(), videos: z.record(z.string(), Rendition) });
async function pixabay(q: SourceQuery, key: string) {
  const video = q.kind === "video";
  const { data } = await getJson(`https://pixabay.com/api/${video ? "videos/" : ""}?${params({
    key, q: terms(q.query).join(" ").slice(0, 100), per_page: video ? 60 : 40, safesearch: "true",
    ...(!video && { image_type: "photo", orientation: q.orientation && { portrait: "vertical", landscape: "horizontal", square: "all" }[q.orientation] }),
  })}`, { signal: q.signal });
  const hits = z.object({ hits: z.array(z.unknown()) }).parse(data).hits;
  if (!video) return { items: each(PixabayImage, hits, (p) => {
    const scale = Math.min(1, 1280 / Math.max(p.imageWidth, p.imageHeight)), large = { url: p.largeImageURL, width: Math.round(p.imageWidth * scale), height: Math.round(p.imageHeight * scale) };
    return { source: "pixabay", id: String(p.id), kind: "image", title: clean(p.tags) || "Untitled", author: clean(p.user, 80), previewUrl: p.webformatURL, pageUrl: p.pageURL, width: large.width, height: large.height, ...PIXABAY, variants: [large], tags: p.tags };
  }) };
  return { items: each(PixabayVideo, hits, (v) => {
    const files = Object.values(v.videos).filter((f) => f.url && f.width && f.height), top = biggest(files);
    return { source: "pixabay", id: `v${v.id}`, kind: "video", title: clean(v.tags) || "Untitled", author: clean(v.user, 80), previewUrl: files.find((f) => f.thumbnail)?.thumbnail ?? "", pageUrl: v.pageURL, width: top.width, height: top.height, duration: v.duration, ...PIXABAY,
      variants: files.map((f) => ({ url: f.url, width: f.width, height: f.height, bytes: f.size })), tags: v.tags };
  }) };
}

const Gif = z.object({
  id: z.string(), title: z.string().nullish(), alt_text: z.string().nullish(), url: z.string(), username: z.string().nullish(),
  images: z.object({ original: z.object({ width: n, height: n, url: z.string(), mp4: z.string().optional() }), fixed_width_still: z.object({ url: z.string() }).optional(), original_still: z.object({ url: z.string() }).optional() }),
});
async function giphy(q: SourceQuery, key: string) {
  const { data } = await getJson(`https://api.giphy.com/v1/gifs/search?${params({ api_key: key, q: q.query.slice(0, 50), limit: 25, rating: "pg" })}`, { signal: q.signal });
  return { warning: 'GIPHY results must be shown with the words "Powered by GIPHY".', items: each(Gif, z.object({ data: z.array(z.unknown()) }).parse(data).data, (g) => {
    const o = g.images.original;
    return { source: "giphy", id: g.id, kind: q.kind, title: clean(g.title) || "Untitled", ...(g.username && { author: clean(g.username, 80) }), previewUrl: (g.images.fixed_width_still ?? g.images.original_still)?.url ?? o.url, pageUrl: g.url, width: o.width, height: o.height,
      license: "GIPHY terms of service", licenseUrl: "https://support.giphy.com/hc/en-us/articles/360020027752-GIPHY-User-Terms-of-Service", creditRequired: true, notes: ["Rights stay with whoever made it. GIPHY's API rules do not allow keeping copies."],
      variants: [{ url: o.mp4 ?? o.url, width: o.width, height: o.height }], tags: clean(g.alt_text, 300) };
  }) };
}

export const SOURCES: Record<SourceName, Source> = {
  pexels: { kinds: ["image", "video"], env: "PEXELS_API_KEY", cache: true, search: pexels },
  pixabay: { kinds: ["image", "video"], env: "PIXABAY_API_KEY", cache: true, search: pixabay },
  giphy: { kinds: ["gif", "meme"], env: "GIPHY_API_KEY", cache: false, search: giphy },
  wikimedia: { kinds: ["image", "video", "gif"], cache: true, search: wikimedia },
  openverse: { kinds: ["image", "music", "sound"], cache: true, search: (q) => q.kind === "image" ? openverse(q) : openverseSound(q) },
  imgflip: { kinds: ["meme"], cache: true, search: imgflip },
};
