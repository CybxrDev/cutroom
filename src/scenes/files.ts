import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { REPO, home } from "../core/paths.ts";
import type { Media } from "../core/schema.ts";
import { inside } from "./library.ts";
import type { SceneInfo } from "./library.ts";

/** Folders for models, the user's first. A model is named by its file name, so a project cannot point anywhere else. */
export const modelDirs = () => [join(home(), "library", "models"), join(REPO, "library", "models")];
export async function listModels(): Promise<string[]> {
  const all = await Promise.all(modelDirs().map((d) => readdir(d).catch(() => [] as string[])));
  return [...new Set(all.flat().filter((f) => /\.(glb|gltf)$/i.test(f) && !f.startsWith(".")))].sort();
}

export const LIMITS = { bytes: 60e6, json: 12e6, triangles: 400_000, meshes: 1500, nodes: 4000, depth: 120, textures: 32, side: 4096, texturePixels: 70e6, animations: 200, channels: 20_000, skinBytes: 2e6, skinSide: 1024 };
/** Extensions the page can draw without fetching a decoder. */
const EXTENSIONS = /^(KHR_materials_\w+|KHR_texture_transform|KHR_mesh_quantization|EXT_texture_webp|KHR_lights_punctual|EXT_materials_bump)$/;

/** Extensions that GLTFLoader follows wherever it finds them, required or not, and that are not checked here. Instancing draws one mesh any number of times, so a small file
 * can hold millions of triangles; Draco data stands for geometry that nothing here has counted; AVIF names another picture. It passes over all others it cannot read. */
const ACTIVE: Record<string, string> = { EXT_mesh_gpu_instancing: "without instancing, as ordinary objects", KHR_draco_mesh_compression: "without compression", EXT_texture_avif: "with PNG, JPEG or WebP textures" };

/** Width and height of a PNG, JPEG or WebP from its first bytes, without decoding it. */
export function pictureSize(b: Buffer): { type: "png" | "jpeg" | "webp"; width: number; height: number } | undefined {
  if (b.length > 24 && b.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n" && b.toString("latin1", 12, 16) === "IHDR") return { type: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return { type: "webp", width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    if (kind === "VP8 ") return { type: "webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") { const n = b.readUInt32LE(21); return { type: "webp", width: (n & 0x3fff) + 1, height: (n >>> 14 & 0x3fff) + 1 }; }
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return undefined;
    const m = b[i + 1]!; if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: "jpeg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return undefined;
}

const int = z.number().int().min(0).max(4e9), list = <T extends z.ZodType>(t: T) => z.array(t).max(200_000).default([]);
const Gltf = z.object({
  asset: z.object({ version: z.string() }), extensionsRequired: list(z.string()), extensionsUsed: list(z.string()), scene: int.optional(),
  buffers: list(z.object({ byteLength: int, uri: z.string().optional() })), bufferViews: list(z.object({ buffer: int, byteOffset: int.default(0), byteLength: int, byteStride: int.optional() })),
  accessors: list(z.object({ bufferView: int.optional(), byteOffset: int.default(0), count: int, componentType: int, type: z.string(), sparse: z.unknown().optional() })),
  images: list(z.object({ uri: z.string().optional(), bufferView: int.optional(), mimeType: z.string().optional() })), textures: list(z.unknown()),
  meshes: list(z.object({ primitives: z.array(z.object({ attributes: z.record(z.string(), int), indices: int.optional(), mode: int.optional(), targets: z.array(z.unknown()).max(200).optional() })).max(2000) })),
  nodes: list(z.object({ mesh: int.optional(), children: z.array(int).max(5000).optional() })), scenes: list(z.object({ nodes: z.array(int).max(5000).optional() })),
  animations: list(z.object({ channels: z.array(z.unknown()).max(LIMITS.channels) })),
});
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }, PARTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

/** Checks a glTF 2.0 file before a page sees it: whole, self-contained and of a sensible size. Throws what is wrong and what to do. */
export function checkModel(file: Buffer, name: string): { triangles: number; animations: number } {
  const no = (why: string): never => { throw new Error(`The model "${name}" cannot be used: ${why}`); }, binary = file.toString("latin1", 0, 4) === "glTF";
  if (file.length > LIMITS.bytes) no(`it is larger than ${LIMITS.bytes / 1e6} MB. Reduce its textures or triangles.`);
  let text: Buffer = file, bin: Buffer | undefined;
  if (binary) {
    if (file.length < 20 || file.readUInt32LE(4) !== 2 || file.readUInt32LE(8) !== file.length) no("the file is damaged or not glTF 2.0. Export it again as glTF Binary (.glb).");
    const n = file.readUInt32LE(12); if (file.readUInt32LE(16) !== 0x4e4f534a || 20 + n > file.length) no("the file is damaged. Export it again.");
    text = file.subarray(20, 20 + n);
    if (20 + n + 8 <= file.length) { const m = file.readUInt32LE(20 + n); if (file.readUInt32LE(24 + n) !== 0x004e4942 || 28 + n + m > file.length) no("the file is damaged. Export it again."); bin = file.subarray(28 + n, 28 + n + m); }
  }
  if (text.length > (binary ? LIMITS.json : LIMITS.bytes)) no("its description is too large.");
  let raw: unknown; try { raw = JSON.parse(text.toString("utf8")); } catch { no("it is not a glTF file. Use .glb, or .gltf with everything embedded."); }
  const parsed = Gltf.safeParse(raw); if (!parsed.success) no("it does not follow the glTF 2.0 format. Export it again as glTF Binary (.glb).");
  const g = parsed.data!, outside = "it points to other files. Export it as one file: glTF Binary (.glb), for example from Blender.";
  if (!g.asset.version.startsWith("2.")) no("only glTF 2.0 works.");
  const active = (x: string) => { const instead = ACTIVE[x]; if (instead && Object.hasOwn(ACTIVE, x)) no(`it uses the extension ${x}. Export it ${instead}.`); };
  [...g.extensionsRequired, ...g.extensionsUsed].forEach(active);
  for (const x of g.extensionsRequired) if (!EXTENSIONS.test(x)) no(`it needs the extension ${JSON.stringify(x.slice(0, 40))}. Export it without compression.`);
  // Everything in the file that is called uri or extensions, wherever an extension may have put it.
  let seen = 0;
  const search = (v: unknown, deep = 0) => { if (deep > 60 || ++seen > 3e6) no("its description is too deep."); if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (/uri$/i.test(k) && !(typeof x === "string" && /^data:(application\/(octet-stream|gltf-buffer)|image\/(png|jpeg|webp));base64,/.test(x))) no(outside); if (k === "extensions" && x && typeof x === "object") Object.keys(x).forEach(active); if (typeof x === "object") search(x, deep + 1); } };
  search(raw);
  const embedded = (uri: string) => Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
  const buffers = g.buffers.map((b, i) => { const own = b.uri ? embedded(b.uri) : i === 0 ? bin : undefined; if (!own || own.length < b.byteLength) no(b.uri || i === 0 && binary ? "its data is cut short. Export it again." : outside); return own!; });
  const views = g.bufferViews.map((v) => { const b = buffers[v.buffer]; if (!b || v.byteOffset + v.byteLength > g.buffers[v.buffer]!.byteLength) no("its data is cut short. Export it again."); return b!.subarray(v.byteOffset, v.byteOffset + v.byteLength); });
  let elements = 0;
  for (const a of g.accessors) {
    const size = (BYTES[a.componentType] ?? no("it uses an unknown number format.")) * (PARTS[a.type] ?? no("it uses an unknown data type.")); elements += a.count;
    if (a.bufferView === undefined) { if (a.count > 2e6) no("it is too detailed."); continue; }
    const view = views[a.bufferView], step = g.bufferViews[a.bufferView]?.byteStride || size;
    if (!view || a.count && a.byteOffset + step * (a.count - 1) + size > view.length) no("its data is cut short. Export it again.");
  }
  if (elements > 12e6) no("it is too detailed. Reduce its triangles.");
  if (g.images.length > LIMITS.textures) no(`it has ${g.images.length} textures. At most ${LIMITS.textures} work.`);
  let pixels = 0;
  for (const i of g.images) {
    const size = pictureSize(i.uri ? embedded(i.uri) : views[i.bufferView ?? -1] ?? Buffer.alloc(0)); if (!size) no("one of its textures is not a PNG, JPEG or WebP picture.");
    if (size!.width > LIMITS.side || size!.height > LIMITS.side || !size!.width || !size!.height) no(`one of its textures is ${size!.width}x${size!.height}. At most ${LIMITS.side} on a side works.`); pixels += size!.width * size!.height;
  }
  if (pixels > LIMITS.texturePixels) no("its textures are too large together. Use 2048 or less on a side.");
  if (g.nodes.length > LIMITS.nodes) no(`it has ${g.nodes.length} objects. Join them, at most ${LIMITS.nodes} work.`);
  if (g.animations.length > LIMITS.animations || g.animations.reduce((n, a) => n + a.channels.length, 0) > LIMITS.channels) no("it has too many animations.");
  // The tree must be a tree: a node inside itself would never finish loading.
  const parents = new Set<number>(); let triangles = 0, meshes = 0;
  for (const n of g.nodes) for (const c of n.children ?? []) { if (parents.has(c) || !g.nodes[c]) no("its objects are nested in a circle."); parents.add(c); }
  const reached = new Set<number>();
  const visit = (i: number, deep: number) => { const n = g.nodes[i]; if (!n || reached.has(i) || deep > LIMITS.depth) no("its objects are nested in a circle or too deeply."); reached.add(i); if (n!.mesh !== undefined) for (const p of g.meshes[n!.mesh]?.primitives ?? no("it is damaged. Export it again.")) { meshes++; const count = g.accessors[p.indices ?? p.attributes.POSITION ?? -1]?.count ?? 0; triangles += (p.mode ?? 4) === 4 ? count / 3 : count; } for (const c of n!.children ?? []) visit(c, deep + 1); };
  for (const s of g.scenes) { reached.clear(); for (const r of s.nodes ?? []) visit(r, 0); }
  if (meshes > LIMITS.meshes) no(`it has ${meshes} separate meshes. Join them, at most ${LIMITS.meshes} work.`);
  if (triangles > LIMITS.triangles) no(`it has ${Math.round(triangles).toLocaleString("en")} triangles. Reduce it to ${LIMITS.triangles.toLocaleString("en")} or fewer.`);
  if (!triangles) no("it contains nothing to draw.");
  return { triangles: Math.round(triangles), animations: g.animations.length };
}
/** A Minecraft-format skin: 64x64 or the old 64x32, or a sharper multiple of either. */
export function checkSkin(file: Buffer, name: string) {
  const s = file.length <= LIMITS.skinBytes ? pictureSize(file) : undefined;
  if (s?.type !== "png" || !s.width || s.width % 64 || s.width > LIMITS.skinSide || s.height !== s.width && s.height * 2 !== s.width) throw new Error(`"${name}" is not a skin. A skin is a PNG of 64x64 pixels (or 64x32), as games and skin editors save it.${s ? ` This is ${s.type.toUpperCase()}, ${s.width}x${s.height}.` : ""}`);
}
/** Reads an ordinary file of limited size. */
async function read(path: string, limit: number, name: string): Promise<Buffer> {
  const info = await lstat(path); if (!info.isFile() || info.size > limit) throw new Error(`"${name}" is not a file, or is larger than ${limit / 1e6} MB.`);
  const f = await open(path); try { return await f.readFile(); } finally { await f.close(); }
}

export type SceneFiles = { images: Record<string, string>; key: string };
/** Turns props that name files into addresses inside the page. Images and skins are imported media, models are files in the models folder. */
export async function sceneFiles(scene: SceneInfo, props: Record<string, unknown>, media: (id: string) => Media): Promise<SceneFiles> {
  const images: Record<string, string> = {}, keys: string[] = [];
  const add = async (id: string, path: string) => { images[id] = path; const s = await lstat(path).catch(() => undefined); keys.push(`${path} ${s?.size} ${s?.mtimeMs}`); return `/media/${id}`; };
  for (const [key, spec] of Object.entries(scene.props)) {
    const value = props[key]; if (typeof value !== "string" || !value) continue;
    if (spec.type === "image" || spec.type === "skin") {
      const m = media(value);
      if (m.kind !== "image") throw new Error(`Prop "${key}" of scene "${scene.id}" needs an image, but "${value}" is ${m.kind}.`);
      if (spec.type === "skin") checkSkin(await read(m.path, LIMITS.bytes, value), value);
      props[key] = await add(value, m.path);
    } else if (spec.type === "model") {
      const name = /^[\w][\w .()-]{0,120}\.(glb|gltf)$/i.test(value) ? value : undefined, dir = name && modelDirs().find((d) => existsSync(join(d, name))), path = dir && await inside(dir, name!);
      if (!path) throw new Error(`Prop "${key}" of scene "${scene.id}" needs the name of a .glb file in ${modelDirs()[0]}. ${(await listModels()).length ? `There are: ${(await listModels()).slice(0, 20).join(", ")}.` : "That folder has none yet."}`);
      checkModel(await read(path, LIMITS.bytes, name!), name!);
      // Names that differ only in replaced characters must not share an address.
      const plain = name!.replace(/[^\w.-]/g, "_");
      props[key] = await add(`model-${plain === name ? "" : `${createHash("sha256").update(name!).digest("hex").slice(0, 16)}-`}${plain}`, path);
    }
  }
  return { images, key: keys.join("|") };
}
