// Flat things made solid: cards and screens, words with depth, and pictures cut out along their edge.
import * as THREE from "three";
import { toCreasedNormals } from "./vendor/utils/BufferGeometryUtils.js";
import { V, clamp, ease, mix } from "./math.js";
import { block } from "./people.js";
import { paint } from "./looks.js";

const lightness = (c) => new THREE.Color(c).getHSL({}).l;
/** Breaks text into lines that fit. Line breaks in the text stay. */
function wrap(g, text, width) {
  return String(text).split(/\n/).flatMap((row) => { const out = []; let line = ""; for (const w of row.split(/\s+/).filter(Boolean)) { const next = line ? `${line} ${w}` : w; if (line && g.measureText(next).width > width) { out.push(line); line = w; } else line = next; } return [...out, line]; });
}
/** Largest size at which the text fits. */
function fitText(g, text, font, width, height, from, lead = 1.18) { for (let s = from; ; s *= .94) { g.font = font(s); const rows = wrap(g, text, width); if (s < 20 || rows.length * s * lead <= height && rows.every((r) => g.measureText(r).width <= width)) return { size: s, rows }; } }
const picture = async (url) => { const i = new Image(); i.src = url; await i.decode(); return i; };

const LOOK = {
  /** A page of words: white or the style's plate. */
  paper: (s) => ({ bg: s.colors.plate ?? "#ffffff", ink: s.colors.onPlate ?? "#15161a", soft: "#7a7f8c", mark: s.colors.accent, edge: "#dfe2ea" }),
  /** A comment or post. */
  comment: (s) => ({ bg: s.colors.surface, ink: s.colors.text, soft: s.colors.muted, mark: s.colors.accent, edge: "#000000" }),
  /** A screen or poster. */
  screen: (s) => ({ bg: s.colors.bg, ink: s.colors.text, soft: s.colors.muted, mark: s.colors.accent, edge: "#17181d" }),
  accent: (s) => ({ bg: s.colors.accent, ink: s.colors.onAccent, soft: s.colors.onAccent, mark: "#ffffff", edge: s.colors.accent }),
  wood: () => ({ bg: "#b98a52", ink: "#2b1a0c", soft: "#4a2f18", mark: "#ffe08a", edge: "#7c5530" }),
};
/**
 * what: { title, text, author, image, kind: paper|comment|screen|accent|wood, width, ratio (width / height), frame }.
 * highlight(phrase, { at, for }) sweeps a marker under words of the text.
 */
export async function card(world, { title = "", text = "", author = "", image, kind = "paper", width = 2, ratio, frame = kind === "screen" ? "bezel" : "edge", align, letters, margin = 0, clear = [0, 0], aside = 0 } = {}) {
  // clear: shares of the height kept free of words at the top and the bottom.
  // aside: share of the width kept free of words on the right, for the buttons an app draws there.
  // letters: height of the text in the world. margin: share of the width kept free on each side.
  const s = world.style, c = LOOK[kind]?.(s); if (!c) throw new Error(`There is no kind of card "${kind}". Available: ${Object.keys(LOOK).join(", ")}.`);
  const heading = (px) => `${s.fonts.heading.weight} ${px}px "${s.fonts.heading.family}", system-ui`, body = (px) => `${Math.max(500, s.fonts.body.weight)} ${px}px "${s.fonts.body.family}", system-ui`;
  const img = image && await picture(image), words = title || text, X = 1280, pad = margin ? margin * X : kind === "screen" && !img ? 96 : 72, set = letters && letters / width * X, scratch = document.createElement("canvas").getContext("2d");
  if (!ratio) { if (img && !words) ratio = clamp(img.naturalWidth / img.naturalHeight, .5, 2.4); else if (kind === "screen") ratio = 16 / 9; else { const t = title ? fitText(scratch, title, heading, X - pad * 2 - aside * X, 420, set ?? 136, 1.08) : { rows: [], size: 0 }, b = text ? fitText(scratch, text, body, X - pad * 2 - aside * X, 900, set ?? (title ? 72 : 104), 1.3) : { rows: [], size: 0 }; ratio = clamp(X / (Math.min(pad, 96) * 1.7 + (author ? 110 : 0) + (img ? X * .5 : 0) + t.rows.length * t.size * 1.08 + (title && text ? 30 : 0) + b.rows.length * b.size * 1.3), .62, 4.2); } }
  const Y = Math.round(X / ratio), canvas = document.createElement("canvas"), g = canvas.getContext("2d"), r = frame === "bezel" ? 26 : 44; canvas.width = X; canvas.height = Y;
  const marks = []; let letter = 0, drawn;
  // Where a phrase is in a row, and how much of it: a line break may split it.
  const part = (rows, n, phrase) => {
    const [before, row, after] = [n - 1, n, n + 1].map((k) => (rows[k] ?? "").toLowerCase()), i = row.indexOf(phrase), all = phrase.split(" ");
    if (i >= 0) return [i, phrase.length];
    for (let k = all.length - 1; k > 0; k--) { const start = all.slice(0, k).join(" "), end = all.slice(k).join(" "); if (row.endsWith(start) && after.startsWith(end)) return [row.length - start.length, start.length]; if (before.endsWith(start) && row.startsWith(end)) return [0, end.length]; }
    return [-1, 0];
  };
  const draw = (t) => {
    const done = marks.map((m) => Math.round(clamp((t - m.at) / m.for) * 100) / 100), key = done.join(); if (key === drawn) return; drawn = key;
    g.clearRect(0, 0, X, Y); g.save(); g.beginPath(); g.roundRect(0, 0, X, Y, r); g.clip(); g.fillStyle = c.bg; g.fillRect(0, 0, X, Y);
    if (kind === "wood") for (let y = 0; y < Y; y += 16) for (let x = 0; x < X; x += 16) { const n = Math.sin(x * 12.99 + y * 78.2) * 43758.5; g.fillStyle = `rgba(60,34,12,${.04 + .1 * (n - Math.floor(n))})`; g.fillRect(x, y, 16 * 3, 16); }
    if (kind === "screen" && !img) { const q = g.createRadialGradient(X * .5, Y * .25, 0, X * .5, Y * .4, X * .75); q.addColorStop(0, "rgba(255,255,255,.13)"); q.addColorStop(1, "rgba(255,255,255,0)"); g.fillStyle = q; g.fillRect(0, 0, X, Y); }
    let top = Math.min(pad, 96) * .85, bottom = Math.min(Y - top, Y * (1 - clear[1])); top = Math.max(top, Y * clear[0]);
    if (img) { const only = !words && !author, w = only ? X : X, h = only ? Y : Math.min(Y * .56, X * img.naturalHeight / img.naturalWidth), k = Math.max(w / img.naturalWidth, h / img.naturalHeight), iw = img.naturalWidth * k, ih = img.naturalHeight * k; g.save(); g.beginPath(); g.rect(0, 0, w, h); g.clip(); g.imageSmoothingQuality = "high"; g.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih); g.restore(); if (!only) top = h + pad * .6; }
    if (author) { g.fillStyle = c.mark; g.beginPath(); g.roundRect(pad, top, 72, 72, 24); g.fill(); g.fillStyle = lightness(c.mark) > .55 ? "#15161a" : "#ffffff"; g.font = heading(42); g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(author.replace(/^@/, "").slice(0, 1).toUpperCase(), pad + 36, top + 39); g.textAlign = "left"; g.fillStyle = c.soft; g.font = body(40); g.fillText(author, pad + 96, top + 39, X - pad * 2 - aside * X - 96); top += 108; }
    const side = align ?? (kind === "comment" || author || (text && !title && kind === "paper" && String(text).length > 40) ? "left" : "center"), x = side === "left" ? pad : X * (1 - aside) / 2; g.textAlign = side; g.textBaseline = "alphabetic";
    const room = bottom - top, T = title ? fitText(g, title, heading, X - pad * 2 - aside * X, text ? room * .56 : room, set ?? (text ? kind === "screen" ? 230 : 150 : 620), 1.08) : { rows: [], size: 0 }, used = T.rows.length * T.size * 1.08 + (title && text ? 26 : 0), B = text ? fitText(g, text, body, X - pad * 2 - aside * X, room - used, set ?? (title ? 74 : 112), 1.3) : { rows: [], size: 0 };
    let y = top + Math.max(0, (room - used - B.rows.length * B.size * 1.3) / 2);
    letter = Math.min(T.size || 999, B.size || 999) / X;
    g.font = heading(T.size); g.fillStyle = c.ink; for (const [n, row] of T.rows.entries()) { y += T.size * 1.08; marker(T.rows, n, T.size, y - T.size * .22); g.fillStyle = c.ink; g.fillText(row, x, y - T.size * .22); }
    if (title && text) y += 26; g.font = body(B.size); for (const [n, row] of B.rows.entries()) { y += B.size * 1.3; marker(B.rows, n, B.size, y - B.size * .38); g.fillStyle = title ? c.soft : c.ink; g.fillText(row, x, y - B.size * .38); }
    function marker(rows, at, size, base) { const row = rows[at]; for (const [n, m] of marks.entries()) { const [i, long] = part(rows, at, m.phrase), k = ease.out(done[n]); if (i < 0 || !k) continue; const left = side === "left" ? pad : X / 2 - g.measureText(row).width / 2, a = left + g.measureText(row.slice(0, i)).width - 10, w = g.measureText(row.slice(i, i + long)).width + 20; g.fillStyle = c.mark; g.globalAlpha = kind === "comment" || kind === "screen" ? .45 : .85; g.beginPath(); g.roundRect(a, base - size * .84, w * k, size * 1.14, 12); g.fill(); g.globalAlpha = 1; } }
    g.restore(); map.needsUpdate = true;
  };
  const map = new THREE.CanvasTexture(canvas); Object.assign(map, { colorSpace: THREE.SRGBColorSpace, anisotropy: 16, minFilter: THREE.LinearMipmapLinearFilter, generateMipmaps: true });
  draw(-1);
  const h = width / ratio, object = new THREE.Group(), deep = .05;
  const glow = kind === "screen" || kind === "comment" ? .92 : .5, face = new THREE.Mesh(new THREE.PlaneGeometry(width, h), new THREE.MeshStandardMaterial({ map, emissiveMap: map, emissive: 0xffffff, emissiveIntensity: glow, color: new THREE.Color().setScalar(1 - glow * .94), roughness: .65, envMapIntensity: .4, transparent: true, alphaTest: .4 }));
  face.position.z = deep / 2 + .003; face.receiveShadow = glow < .9; object.add(face);
  const rim = frame === "bezel" ? .09 : 0, back = new THREE.Mesh(block(width + rim * 2, h + rim * 2, deep, frame === "bezel" ? .035 : .024), paint(c.edge, { rough: .5 })); back.castShadow = back.receiveShadow = true; if (rim) { back.position.z = -.012; for (const [w, q, x, y] of [[width + rim * 2, rim, 0, h / 2 + rim / 2], [width + rim * 2, rim, 0, -h / 2 - rim / 2], [rim, h, -width / 2 - rim / 2, 0], [rim, h, width / 2 + rim / 2, 0]]) { const e = new THREE.Mesh(block(w, q, .1, .02), paint(c.edge, { rough: .42 })); e.position.set(x, y, .02); e.castShadow = true; object.add(e); } } object.add(back);
  return { object, width, height: h, text: [author, title, text].filter(Boolean).join(" "), get letter() { return letter; }, corners: [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => V(x * width / 2, y * h / 2, 0)), update: draw,
    highlight(phrase, { at = 0, for: length = .45 } = {}) { marks.push({ phrase: phrase.toLowerCase().trim(), at, for: length }); drawn = undefined; return this; } };
}

/** Outlines of the solid parts of an alpha grid, by marching squares, with smooth positions between pixels. */
export function outlines(alpha, W, H, iso = .5) {
  const at = (x, y) => x < 0 || y < 0 || x >= W || y >= H ? 0 : alpha[y * W + x], next = new Map(), pts = new Map();
  const cross = (a, b) => clamp((iso - a) / (b - a || 1), 0, 1);
  for (let y = -1; y < H; y++) for (let x = -1; x < W; x++) {
    const a = at(x, y), b = at(x + 1, y), c = at(x + 1, y + 1), d = at(x, y + 1), k = (a > iso) | (b > iso) << 1 | (c > iso) << 2 | (d > iso) << 3; if (!k || k === 15) continue;
    const E = { t: [`h${x},${y}`, x + cross(a, b), y], r: [`v${x + 1},${y}`, x + 1, y + cross(b, c)], b: [`h${x},${y + 1}`, x + cross(d, c), y + 1], l: [`v${x},${y}`, x, y + cross(a, d)] };
    for (const [p, q] of { 1: ["lt"], 2: ["tr"], 3: ["lr"], 4: ["rb"], 5: ["lt", "rb"], 6: ["tb"], 7: ["lb"], 8: ["bl"], 9: ["bt"], 10: ["tr", "bl"], 11: ["br"], 12: ["rl"], 13: ["rt"], 14: ["tl"] }[k]) { next.set(E[p][0], E[q][0]); pts.set(E[p][0], E[p]); pts.set(E[q][0], E[q]); }
  }
  const loops = [];
  while (next.size) { const loop = []; let k = next.keys().next().value; while (next.has(k)) { const p = pts.get(k); loop.push([p[1], p[2]]); const n = next.get(k); next.delete(k); k = n; } if (loop.length > 7) loops.push(loop); }
  return loops;
}
function thin(loop, tolerance) {
  const n = loop.length, far = loop.reduce((m, p, i) => Math.hypot(p[0] - loop[0][0], p[1] - loop[0][1]) > Math.hypot(loop[m][0] - loop[0][0], loop[m][1] - loop[0][1]) ? i : m, 0), keep = new Set([0, far]), ring = [...loop, loop[0]];
  const stack = [[0, far], [far, n]];
  while (stack.length) { const [a, b] = stack.pop(), [ax, ay] = ring[a], [bx, by] = ring[b], l = Math.hypot(bx - ax, by - ay) || 1; let best = tolerance, k = -1; for (let i = a + 1; i < b; i++) { const d = Math.abs((bx - ax) * (ay - ring[i][1]) - (ax - ring[i][0]) * (by - ay)) / l; if (d > best) { best = d; k = i; } } if (k > 0) { keep.add(k); stack.push([a, k], [k, b]); } }
  return [...keep].sort((a, b) => a - b).map((i) => loop[i]);
}
/** Tracing pixels cuts every corner with an edge shorter than a pixel, which a bevel would turn inside out. Such an edge becomes the corner where its neighbours meet. */
function corners(l) {
  l = [...l];
  for (let i = 0; i < l.length && l.length > 4;) {
    const n = l.length, a = l[(i + n - 1) % n], b = l[i], c = l[(i + 1) % n], d = l[(i + 2) % n]; if (Math.hypot(c[0] - b[0], c[1] - b[1]) > 1.6) { i++; continue; }
    const p = [b[0] - a[0], b[1] - a[1]], q = [d[0] - c[0], d[1] - c[1]], turn = p[0] * q[1] - p[1] * q[0], middle = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2]; let at = middle;
    if (Math.abs(turn) > .2 * Math.hypot(...p) * Math.hypot(...q)) { const k = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / turn, x = [a[0] + p[0] * k, a[1] + p[1] * k]; if (Math.hypot(x[0] - middle[0], x[1] - middle[1]) < 3) at = x; }
    l[i] = at; l.splice((i + 1) % n, 1); if (i + 1 >= n) break;
  }
  // Points on a straight line add nothing.
  return l.filter((b, i) => { const a = l[(i + l.length - 1) % l.length], c = l[(i + 1) % l.length], w = Math.hypot(c[0] - a[0], c[1] - a[1]) || 1; return Math.abs((c[0] - a[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (c[1] - a[1])) / w > .08; });
}
const area = (l) => l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
const holds = (l, [x, y]) => l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]; return (p[1] > y) !== (q[1] > y) && x < (q[0] - p[0]) * (y - p[1]) / (q[1] - p[1]) + p[0] ? !s : s; }, false);
/** Solid shapes with their holes, in units, centred on 0. */
export function shapes(alpha, W, H, unit, tolerance) {
  const loops = outlines(alpha, W, H).map((l) => corners(thin(l, tolerance))).filter((l) => l.length > 2 && Math.abs(area(l)) > 6), sign = Math.sign(area(loops.reduce((m, l) => Math.abs(area(l)) > Math.abs(area(m)) ? l : m, loops[0] ?? [[0, 0]]))), outer = loops.filter((l) => Math.sign(area(l)) === sign);
  const pt = ([x, y]) => new THREE.Vector2((x + .5 - W / 2) * unit, (H / 2 - y - .5) * unit), made = outer.map((l) => ({ l, shape: new THREE.Shape(l.map(pt)) }));
  for (const hole of loops) if (Math.sign(area(hole)) !== sign) made.filter((m) => holds(m.l, hole[0])).sort((a, b) => Math.abs(area(a.l)) - Math.abs(area(b.l)))[0]?.shape.holes.push(new THREE.Path(hole.map(pt)));
  return made.map((m) => m.shape);
}
export const solid = (list, depth, bevel) => { const g = new THREE.ExtrudeGeometry(list, { depth, bevelEnabled: bevel > 0, bevelSize: bevel * .7, bevelThickness: bevel, bevelOffset: -bevel * .35, bevelSegments: 3, curveSegments: 1 }); g.translate(0, 0, -depth / 2); const c = toCreasedNormals(g, .62), n = c.attributes.normal, was = g.attributes.normal; for (let i = 0; i < n.count; i++) if (Math.abs(was.getZ(i)) > .999) n.setXYZ(i, 0, 0, Math.sign(was.getZ(i))); c.groups = g.groups; return c; };

/** Words with depth, in any font of the style. Each word is its own object (userData.words), so words can move one by one. */
export async function text3d(world, string, { size = 1, depth = .26, color, side, font = "heading", width = Infinity, line = 1.04, upper = world.style.caption.case === "upper", glow = 0 } = {}) {
  const s = world.style, f = s.fonts[font], px = 220, unit = size / px, group = new THREE.Group(), canvas = document.createElement("canvas"), g = canvas.getContext("2d", { willReadFrequently: true }), face = `${Math.max(700, f.weight)} ${px}px "${f.family}", system-ui`;
  color ??= world.look.sky[0] === "#ffffff" ? s.colors.onPlate ?? "#15161a" : "#ffffff"; side ??= s.colors.accent;
  g.font = face; const text = upper ? String(string).toUpperCase() : String(string), rows = wrap(g, text, width / unit), gap = g.measureText(" ").width, words = [];
  let widest = 0;
  rows.forEach((row, y) => {
    const list = row.split(" ").filter(Boolean), sizes = list.map((w) => { g.font = face; return g.measureText(w).width; }), total = sizes.reduce((a, b) => a + b, 0) + gap * (list.length - 1); let x = -total / 2; widest = Math.max(widest, total);
    list.forEach((w, i) => {
      const W = Math.ceil(sizes[i]) + 24, H = Math.ceil(px * 1.4); canvas.width = W; canvas.height = H; g.font = face; g.textBaseline = "alphabetic"; g.fillStyle = "#fff"; g.fillText(w, 12, px * 1.02);
      const d = g.getImageData(0, 0, W, H).data, alpha = new Float32Array(W * H); for (let k = 0; k < alpha.length; k++) alpha[k] = d[k * 4 + 3] / 255;
      const list = shapes(alpha, W, H, unit, .22); if (!list.length) { x += sizes[i] + gap; return; }
      const m = new THREE.Mesh(solid(list, depth, size * .022), [paint(color, { rough: .5, glow }), paint(side, { rough: .55 })]); m.castShadow = m.receiveShadow = true;
      const holder = new THREE.Group(); holder.add(m); holder.position.set((x + sizes[i] / 2) * unit, ((rows.length - 1) / 2 - y) * size * line, 0); holder.userData.home = holder.position.clone(); group.add(holder); words.push(holder); x += sizes[i] + gap;
    });
  });
  Object.assign(group.userData, { words, width: widest * unit, height: rows.length * size * line, rows: rows.length });
  return group;
}

/** A picture cut out along its transparent edge and given depth. A picture without transparency becomes a rounded tile. */
export async function extrudeImage(world, url, { size = 1.6, depth = .28, side } = {}) {
  const img = await picture(url), k = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight)), W = Math.max(8, Math.round(img.naturalWidth * k)), H = Math.max(8, Math.round(img.naturalHeight * k)), c = document.createElement("canvas"); c.width = W; c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true }); g.imageSmoothingQuality = "high"; g.drawImage(img, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data, alpha = new Float32Array(W * H); let clear = 0; const edge = [0, 0, 0, 0];
  for (let i = 0; i < alpha.length; i++) { alpha[i] = d[i * 4 + 3] / 255; if (alpha[i] < .5) clear++; else { const w = alpha[i]; edge[0] += d[i * 4] * w; edge[1] += d[i * 4 + 1] * w; edge[2] += d[i * 4 + 2] * w; edge[3] += w; } }
  if (clear < W * H * .01) { const r = Math.min(W, H) * .2; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const q = Math.hypot(Math.max(0, r - x - .5, x + .5 - W + r), Math.max(0, r - y - .5, y + .5 - H + r)); alpha[y * W + x] = clamp(r - q + .5); } }
  const unit = size / Math.max(W, H), list = shapes(alpha, W, H, unit, .3);
  if (!list.length) throw new Error("The picture is empty: every pixel is transparent.");
  const geometry = solid(list, depth, size * .012), p = geometry.attributes.position, uv = geometry.attributes.uv; for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / (W * unit) + .5, p.getY(i) / (H * unit) + .5);
  // Colour bleeds outwards so that the bevel does not pick up the empty pixels.
  const full = document.createElement("canvas"); full.width = img.naturalWidth; full.height = img.naturalHeight; const q = full.getContext("2d"), mean = `rgb(${edge.slice(0, 3).map((v) => Math.round(v / Math.max(1, edge[3]))).join()})`; q.fillStyle = mean; q.fillRect(0, 0, full.width, full.height); for (const [x, y] of [[-3, 0], [3, 0], [0, -3], [0, 3], [0, 0]]) q.drawImage(img, x, y);
  const map = new THREE.CanvasTexture(full); Object.assign(map, { colorSpace: THREE.SRGBColorSpace, anisotropy: 16 });
  const m = new THREE.Mesh(geometry, [new THREE.MeshStandardMaterial({ map, color: 0xc4c4c4, roughness: .4, emissiveMap: map, emissive: 0xffffff, emissiveIntensity: .22 }), paint(side ?? `#${new THREE.Color(mean).multiplyScalar(.62).getHexString()}`, { rough: .45 })]); m.castShadow = m.receiveShadow = true;
  const group = new THREE.Group(); group.add(m); return group;
}

/** Words above someone's head that always face the camera. */
export async function speechBubble(world, string, who, { at = 0, until = Infinity, width = 1.5, up = .3, side = 0, letters = .125 } = {}) {
  // Short lines get a small bubble, so letters are the same size in all of them.
  const c = await card(world, { text: string, letters, align: "center", width: Math.min(width, .3 + String(string).length * letters * .56), kind: "paper", frame: "edge" }), g = new THREE.Group(), tail = new THREE.Mesh(new THREE.ConeGeometry(.09, .22, 4), paint(world.style.colors.plate ?? "#ffffff")); tail.rotation.set(0, Math.PI / 4, Math.PI); tail.position.set(-side * .5, -c.height / 2 - .07, 0); g.add(c.object, tail); world.scene.add(g);
  return Object.assign(c, { group: g, update(t) { const k = ease.spring(clamp((t - at) / .45)) * (1 - ease.in(clamp((t - until) / .18))); g.visible = t >= at && k > .001; g.scale.setScalar(Math.max(.001, k)); who.placeAt(t, g.position).add(V(side, who.height * 1.06 + up + c.height / 2, 0)); g.quaternion.copy(world.camera.quaternion); g.rotateZ(mix(.12, 0, k)); } });
}
