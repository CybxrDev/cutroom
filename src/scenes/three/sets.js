// Places to stand. Each builds itself into a group and returns { radius, screen, marks }: how far its shadows reach,
// where a big card belongs, and good spots for actors. Actors stand around z = 0 and the camera is on the +z side.
import * as THREE from "three";
import { noise, random, rng } from "./math.js";
import { paint, part } from "./looks.js";
import { PROPS } from "./props.js";

const C = (c) => new THREE.Color(c);
/** Backdrop dome: sky from bottom to top, with an optional soft pool of light behind the actors. */
function sky(g, world, [top, low], { stars = 0, pool = 0 } = {}) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(62, 32, 20), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, fog: false, uniforms: { top: { value: C(top) }, low: { value: C(low) }, pool: { value: pool } }, vertexShader: `varying vec3 p; void main(){ p = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`, fragmentShader: `varying vec3 p; uniform vec3 top, low; uniform float pool; void main(){ vec3 d = normalize(p); float h = smoothstep(-.04, .62, d.y); vec3 c = mix(low, top, h); c += low * pool * exp(-dot(d.xy - vec2(0., .12), d.xy - vec2(0., .12)) * 5.); c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5) / 255.; gl_FragColor = vec4(c, 1.); }` }));
  m.renderOrder = -10; m.frustumCulled = false; g.add(m);
  if (stars) { const r = rng(world.seed), p = []; for (let i = 0; i < stars; i++) { const a = r() * 6.283, y = r() * .8 + .06, q = Math.sqrt(1 - y * y); p.push(Math.cos(a) * q * 58, y * 58, Math.sin(a) * q * 58); } const s = new THREE.Points(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(p, 3)), new THREE.PointsMaterial({ color: 0xcfe0ff, size: .22, fog: false })); g.add(s); }
}
/** Slow specks of dust in the light. */
function dust(g, world, n = 70, area = [10, 4, 7], color = 0xffe9c0) {
  const r = rng(world.seed + 3), seeds = Array.from({ length: n }, () => [r(), r(), r(), r()]), a = new Float32Array(n * 3), geo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(a, 3));
  const p = new THREE.Points(geo, new THREE.PointsMaterial({ color, size: .022, transparent: true, opacity: .55, depthWrite: false })); p.frustumCulled = false; g.add(p);
  world.each((t) => { seeds.forEach(([x, y, z, k], i) => { a[i * 3] = (((x + t * .008 * (k - .3)) % 1 + 1) % 1 - .5) * area[0] + .15 * noise(t * .3, i); a[i * 3 + 1] = ((y + t * .012 * (k + .3)) % 1) * area[1]; a[i * 3 + 2] = (z - .5) * area[2]; }); geo.attributes.position.needsUpdate = true; });
}
const ground = (g, size, color, o = {}) => { const m = new THREE.Mesh(new THREE.CircleGeometry(size, 64), new THREE.MeshStandardMaterial({ color, roughness: .85, ...o })); m.rotation.x = -Math.PI / 2; m.receiveShadow = true; g.add(m); return m; };

// ---- Blocks with small drawn textures of our own
const textures = new Map();
function pixels(name, paintAt) { let t = textures.get(name); if (t) return t; const n = 16, c = document.createElement("canvas"); c.width = c.height = n; const g = c.getContext("2d"); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { g.fillStyle = `#${paintAt(x, y).getHexString()}`; g.fillRect(x, y, 1, 1); } t = new THREE.CanvasTexture(c); Object.assign(t, { colorSpace: THREE.SRGBColorSpace, magFilter: THREE.NearestFilter, minFilter: THREE.LinearMipmapLinearFilter, anisotropy: 8 }); textures.set(name, t); return t; }
const speck = (list, seed) => (x, y) => C(list[Math.floor(random(x + y * 16, seed) * list.length)]);
const TILES = {
  grass: speck(["#6fb84c", "#66ad45", "#78c255", "#5fa440", "#70b64f"], 1), dirt: speck(["#8f6644", "#85603f", "#9a704c", "#7b583a"], 2), stone: speck(["#8d929b", "#858a93", "#979ca5", "#7c818a"], 3), sand: speck(["#e2cd97", "#dbc48c", "#ead7a6"], 4), path: speck(["#b7935c", "#ac8953", "#c09c66"], 5), snow: speck(["#f4f8fc", "#e9f0f7", "#ffffff"], 6), dark: speck(["#2b2f3a", "#262a34", "#313643"], 7), leaves: speck(["#4f9a41", "#458c39", "#5aa84a", "#3d7f33"], 8),
  turf: (x, y) => y < 4 + Math.floor(random(x, 9) * 3) ? TILES.grass(x, y) : TILES.dirt(x, y),
  planks: (x, y) => { const r = Math.floor(y / 4), seam = y % 4 === 3 || (x + r * 7) % 16 === 0; return C(["#b1814b", "#a97a45", "#b98952", "#a5753f"][r]).multiplyScalar(seam ? .66 : .94 + .1 * random(x + r * 40, 10)); },
  bark: (x, y) => C("#6e4c2f").multiplyScalar(.78 + .4 * random(x, 11) + .08 * random(x + y * 16, 12)), rings: (x, y) => C(Math.floor(Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5))) % 3 === 1 ? "#a37a4b" : "#bf9560"),
  brick: (x, y) => { const r = Math.floor(y / 4); return y % 4 === 3 || (x + (r % 2) * 4) % 8 === 7 ? C("#c9bfb2") : C("#a4513e").multiplyScalar(.88 + .2 * random(Math.floor((x + (r % 2) * 4) / 8) + r * 5, 13)); },
};
const KINDS = { grass: ["turf", "grass", "dirt"], dirt: ["dirt"], stone: ["stone"], sand: ["sand"], path: ["dirt", "path", "dirt"], snow: ["snow"], dark: ["dark"], leaves: ["leaves"], planks: ["planks"], log: ["bark", "rings"], brick: ["brick"] };
/** Many blocks at once: list of [kind, x, y, z] on a grid of `size`. Blocks nobody can see are left out. */
export function blocks(g, list, size = .5) {
  const has = new Set(list.map(([, x, y, z]) => `${x},${y},${z}`)), by = new Map(), box = new THREE.BoxGeometry(size, size, size), m = new THREE.Matrix4(), tint = new THREE.Color();
  for (const b of list) { const [k, x, y, z] = b; if ([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].every(([i, j, l]) => has.has(`${x + i},${y + j},${z + l}`))) continue; if (!by.has(k)) by.set(k, []); by.get(k).push(b); }
  for (const [k, own] of by) { const [side, top = side, bottom = top] = KINDS[k], mat = (n) => new THREE.MeshStandardMaterial({ map: pixels(n, TILES[n]), roughness: .95 }), s = mat(side), i = new THREE.InstancedMesh(box, [s, s, mat(top), mat(bottom), s, s], own.length); own.forEach(([, x, y, z], n) => { i.setMatrixAt(n, m.makeTranslation(x * size, (y + .5) * size, z * size)); i.setColorAt(n, tint.setScalar(.93 + .1 * random(x * 31 + z * 7 + y, 21))); }); i.castShadow = i.receiveShadow = true; i.computeBoundingSphere(); g.add(i); }
}
const blockTree = (out, x, z, y = 0, h = 4, seed = 1) => { for (let i = 0; i < h; i++) out.push(["log", x, y + i, z]); for (let j = 0; j < 3; j++) { const r = j === 2 ? 1 : 2; for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) { if (Math.abs(a) === r && Math.abs(b) === r && random(a * 5 + b * 9 + j, seed) > .35) continue; if (!a && !b && j < 1) continue; out.push(["leaves", x + a, y + h - 1 + j, z + b]); } } };

export const SETS = {
  /** Nothing at all: the actors stand over the footage, with their shadow. */
  none(g) { const m = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: .28 })); m.rotation.x = -Math.PI / 2; m.receiveShadow = true; g.add(m); return { radius: 5 }; },
  /** Endless coloured backdrop. color: any, otherwise the style's accent. */
  studio(g, world, { color } = {}) {
    const base = C(color ?? world.style.colors.accent), m = new THREE.Mesh(new THREE.SphereGeometry(62, 48, 24), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, uniforms: { a: { value: base.clone().multiplyScalar(.96) }, b: { value: base.clone().multiplyScalar(.42) } }, vertexShader: `varying vec4 q; void main(){ q = projectionMatrix * modelViewMatrix * vec4(position, 1.); gl_Position = q; }`, fragmentShader: `varying vec4 q; uniform vec3 a, b; void main(){ vec2 p = q.xy / q.w; vec3 c = mix(a, b, smoothstep(.1, 1.7, length(p * vec2(.8, .75) - vec2(-.1, .15)))); c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5) / 200.; gl_FragColor = vec4(c, 1.); }` })); m.renderOrder = -10; g.add(m);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(50, 50), new THREE.ShadowMaterial({ opacity: .34, color: base.clone().multiplyScalar(.12) })); floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; g.add(floor);
    return { radius: 5, screen: { at: [0, 1.75, -1.6], width: 3 } };
  },
  /** A small floating world of blocks with a wooden billboard. ground: grass, sand, snow, stone. */
  island(g, world, { ground: top = "grass", board = true, trees = true, wide = 9 } = {}) {
    sky(g, world, world.look.sky, { stars: world.look.sun[1] < 4 && C(world.look.sky[0]).getHSL({}).l < .25 ? 160 : 0, pool: .6 });
    const list = [], deep = 7, s = .5;
    for (let x = -wide - 1; x <= wide + 1; x++) for (let z = -deep - 2; z <= deep; z++) { const e = Math.hypot(x / (wide + .6), (z + .8) / (deep + .6)) + .09 * (random(x * 13 + z, world.seed) - .5); if (e > 1) continue; const way = Math.abs(z - 1 + Math.round(Math.sin(x * .7))) < 2 && random(x + z * 31, 5) > .14; list.push([way && top === "grass" ? "path" : top, x, -1, z]); const down = Math.round((1 - e) * 5 + random(x * 3 + z * 17, 6) * 1.6); for (let y = 0; y < down; y++) list.push([y < 2 ? top === "grass" ? "dirt" : top : "stone", x, -2 - y, z]); }
    if (trees) { blockTree(list, -wide + 2, -4, 0, 4, 1); blockTree(list, wide - 2, -5, 0, 5, 2); }
    let screen = { at: [0, 2.15, -2.6], width: 3.7 };
    if (board) { for (const x of [-5, 5]) for (let y = 0; y < 8; y++) list.push(["log", x, y, -6]); for (let x = -4; x <= 4; x++) for (let y = 1; y < 7; y++) list.push(["planks", x, y, -6]); for (let x = -5; x <= 5; x++) list.push(["planks", x, 8, -6]); screen = { at: [0, 2.05, -2.69], width: 3.9 }; }
    blocks(g, list, s);
    const r = rng(world.seed + 9); for (let i = 0; i < 26; i++) { const x = (r() - .5) * wide * .86, z = (r() - .62) * deep * .8; if (Math.abs(z - .5) < .9) continue; const h = .1 + r() * .1; if (r() > .6) { part(g, [.025, h, .025], "#4c8f3a", [x, h / 2, z], { r: 0 }); part(g, [.09, .07, .09], ["#ffd23f", "#ff7aa8", "#ffffff"][i % 3], [x, h + .03, z], { r: .015 }); } else for (let k = 0; k < 4; k++) part(g, [.03, h * (.7 + r() * .7), .03], "#5fa440", [x + (r() - .5) * .14, h * .5, z + (r() - .5) * .14], { r: 0, turn: [(r() - .5) * .5, 0, (r() - .5) * .5] }); }
    dust(g, world);
    return { radius: 6.5, screen, marks: [[0, 0, .4], [-1.3, 0, .5], [1.3, 0, .5], [-2.4, 0, .1], [2.4, 0, .1]] };
  },
  /** A bedroom office: desk, shelf, window. */
  room(g, world, { wall = "#7d8fb5", floor = "#b48658" } = {}) {
    const night = world.look.sun[1] < 2.6; sky(g, world, world.look.sky);
    for (let i = -12; i < 12; i++) part(g, [.98, .1, 15], C(floor).offsetHSL(0, 0, (random(i, 3) - .5) * .05).getStyle(), [i + .5, -.05, 4.4], { r: .012, rough: .55 });
    const back = -2.5; for (const k of [-1, 1]) part(g, [10.3, 6.2, .2], wall, [.4 + k * 6.25, 3.1, back], { r: .01 }); part(g, [4.3, 1.15, .2], wall, [.4, .575, back], { r: .01 }); part(g, [4.3, 3, .2], wall, [.4, 4.7, back], { r: .01 }); part(g, [24, .16, .06], "#f4f1ea", [0, .08, back + .13], { r: .015 });
    // Window
    part(g, [2.3, .1, .26], "#f4f1ea", [.4, 1.18, back + .02], { r: .02 }); part(g, [2.3, .1, .22], "#f4f1ea", [.4, 3.17, back], { r: .02 }); for (const x of [-.75, .4, 1.55]) part(g, [.08, 2, .2], "#f4f1ea", [x, 2.17, back], { r: .02 }); for (const x of [-1, 1]) part(g, [.62, 2.5, .12], "#e8735a", [.4 + x * 1.5, 2.15, back + .2], { r: .06 });
    for (let i = 0; i < 7; i++) part(g, [1.2, 2 + random(i, 4) * 3, 1], C(night ? "#1c2544" : "#8fb3d9").offsetHSL(0, 0, random(i, 5) * .06).getStyle(), [-3.5 + i * 1.35, .6, -12 - random(i, 6) * 3], { r: .02 });
    // Shelf with things
    for (const y of [1.55, 2.3]) part(g, [1.7, .06, .34], "#8a5b34", [-2.9, y, back + .28], { r: .012 }); const cs = ["#e2483d", "#ffb62e", "#2f6fed", "#22a06b", "#7a4bd1", "#f4f4f0"]; for (let i = 0; i < 9; i++) part(g, [.09, .3 + random(i, 7) * .12, .22], cs[i % 6], [-3.6 + i * .105, 1.76, back + .28], { r: .01, turn: i === 8 ? [0, 0, -.22] : undefined }); for (const [n, x, y, s] of [["trophy", -2.4, 1.58, .42], ["rocket", -3.4, 2.33, .42], ["plant", -2.5, 2.33, .7]]) { const p = PROPS[n](world); p.position.set(x, y, back + .28); p.scale.setScalar(s); g.add(p); }
    const rug = new THREE.Mesh(new THREE.CylinderGeometry(1.75, 1.75, .02, 56), paint("#e9d9c0", { rough: 1 })), inner = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.4, .022, 56), paint("#d8705a", { rough: 1 })); rug.position.set(0, .01, .5); inner.position.set(0, .011, .5); rug.receiveShadow = inner.receiveShadow = true; g.add(rug, inner);
    const plant = PROPS.plant(world); plant.position.set(2.7, 0, -1.8); plant.scale.setScalar(1.9); g.add(plant);
    for (let i = 0; i < 9; i++) { const m = new THREE.Mesh(new THREE.SphereGeometry(.035, 12, 8), paint("#ffd98a", { glow: 2.6 })); m.position.set(2.65 + i * .45 - .2, 3.2 - Math.sin(i / 8 * Math.PI) * .28, back + .15); g.add(m); }
    dust(g, world, 40, [7, 3.4, 4]);
    return { radius: 5.5, screen: { at: [2.2, 1.95, -1.6], width: 2 }, marks: [[0, 0, .5], [-1, 0, .5], [1, 0, .5], [2, 0, 0], [-2, 0, 0]] };
  },
  /** A classroom with a green board. */
  classroom(g, world) {
    const back = -2.6; for (let i = -12; i < 12; i++) part(g, [.98, .1, 15], C("#c99a63").offsetHSL(0, 0, (random(i, 8) - .5) * .05).getStyle(), [i + .5, -.05, 4.8], { r: .012, rough: .5 });
    part(g, [24, 6.4, .2], "#efe6d3", [0, 3.2, back], { r: .01 }); part(g, [24, 1, .06], "#b9c7a2", [0, .5, back + .12], { r: .01 }); part(g, [24, .08, .1], "#8a6238", [0, 1.02, back + .14], { r: .02 });
    part(g, [5.4, 2.2, .1], "#8a5b34", [0, 2.35, back + .15], { r: .03 }); part(g, [5.16, 1.96, .06], "#2d6a4f", [0, 2.35, back + .185], { r: .01, rough: .95 }); part(g, [5.2, .06, .18], "#8a5b34", [0, 1.3, back + .26], { r: .02 }); for (const [x, c] of [[-1.2, "#ffffff"], [-.95, "#ffe08a"], [1.4, "#ff9aa8"]]) part(g, [.16, .035, .035], c, [x, 1.35, back + .27], { r: .012 });
    round(g, 3.9, 3.3, back); for (const x of [-2.6, 2.6]) { const d = PROPS.desk(world, { width: 1.4 }); d.position.set(x, 0, -.9); g.add(d); const b = PROPS.book(world, { color: x < 0 ? "#e2483d" : "#4b63b8" }); b.position.set(x, .775, -.8); b.rotation.y = .3; g.add(b); }
    dust(g, world, 40, [8, 3.5, 4]);
    return { radius: 5.5, screen: { at: [0, 2.35, back + .28], width: 3.4 }, marks: [[0, 0, .4], [-1.1, 0, .4], [1.1, 0, .4]] };
    function round(q, x, y, z) { const f = new THREE.Mesh(new THREE.CylinderGeometry(.36, .36, .08, 40), paint("#2b2e38")), c = new THREE.Mesh(new THREE.CylinderGeometry(.32, .32, .09, 40), paint("#ffffff", { glow: .2 })); for (const m of [f, c]) { m.rotation.x = Math.PI / 2; m.position.set(x, y, z + .15); q.add(m); } part(q, [.03, .2, .02], "#15161a", [x, y + .08, z + .21], { r: .006 }); part(q, [.14, .03, .02], "#15161a", [x + .06, y, z + .21], { r: .006 }); }
  },
  /** A flat roof over a city. */
  rooftop(g, world) {
    sky(g, world, world.look.sky, { stars: C(world.look.sky[0]).getHSL({}).l < .2 ? 260 : 0, pool: .25 }); const night = C(world.look.sky[0]).getHSL({}).l < .25, wall = night ? "#4a5274" : "#d8cfc4";
    part(g, [26, .4, 16], night ? "#39415f" : "#b9b4ae", [0, -.2, 3.1], { r: .02, rough: .9 }); for (let x = -12; x <= 12; x += 2) part(g, [.02, .012, 16], night ? "#2c3350" : "#a29c95", [x, .004, 3.1], { r: 0 }); for (let z = -4; z <= 10; z += 2) part(g, [26, .012, .02], night ? "#2c3350" : "#a29c95", [0, .004, z], { r: 0 });
    part(g, [26, .62, .3], wall, [0, .31, -4.5], { r: .03 }); part(g, [26, .1, .42], C(wall).multiplyScalar(1.1).getStyle(), [0, .66, -4.5], { r: .03 });
    for (const x of [-4.6, 4.9]) { part(g, [1.5, 1, 1.2], "#9aa3b5", [x, .5, -2.9], { r: .05, metal: .25, rough: .5 }); for (let i = 0; i < 5; i++) part(g, [1.2, .07, .03], "#6b7488", [x, .25 + i * .14, -2.29], { r: .01 }); }
    part(g, [.1, 2.6, .1], "#6b7488", [3.1, 1.3, -3.9], { r: .02 }); for (const y of [1.7, 2.1, 2.5]) part(g, [.9 - (y - 1.7) * .5, .05, .05], "#6b7488", [3.1, y, -3.9], { r: .015 });
    const r = rng(world.seed + 1), window_ = C(night ? "#ffd98a" : "#bfe0f5"), m = new THREE.Matrix4(), wins = [];
    for (let i = 0; i < 34; i++) { const z = -11 - r() * 24, x = (r() - .5) * (22 - z * 1.3), w = 2 + r() * 2.4, h = 2 + r() * 7 - z * .12, tone = C(night ? "#1d2750" : "#9fb4cf").offsetHSL((r() - .5) * .05, 0, (r() - .5) * .08); part(g, [w, h + 8, w], tone.getStyle(), [x, h / 2 - 4, z], { r: .03 }); for (let a = 0; a < 4; a++) for (let b = 0; b < 8; b++) if (r() > (night ? .45 : .25) && h - .6 - b * .75 > -2) wins.push(m.clone().makeTranslation(x + (a - 1.5) * w * .22, h - .6 - b * .75, z + w / 2 + .02)); }
    const lit = new THREE.InstancedMesh(new THREE.PlaneGeometry(.28, .4), new THREE.MeshStandardMaterial({ color: window_, emissive: window_, emissiveIntensity: night ? 1.3 : .25 }), wins.length); wins.forEach((q, i) => lit.setMatrixAt(i, q)); lit.frustumCulled = false; g.add(lit);
    if (!night) for (let i = 0; i < 4; i++) { const c = PROPS.cloud(world, { seed: i + 1 }); c.position.set(-16 + i * 11, 12 + i % 2 * 3, -34); c.scale.setScalar(2.2); g.add(c); }
    dust(g, world, 40);
    return { radius: 6.5, screen: { at: [0, 2.3, -3.2], width: 3.6 }, marks: [[0, 0, .5], [-1.2, 0, .5], [1.2, 0, .5], [-2.6, 0, -.6], [2.6, 0, -.6]] };
  },
  /** A dark hall of glowing machines, for anything about data. */
  machines(g, world) {
    sky(g, world, ["#05070d", "#0b1424"], { pool: 1.2 }); ground(g, 26, "#1c2436", { metalness: .1, roughness: .55 }); for (let i = -9; i <= 9; i++) { part(g, [.012, .01, 18], "#3f6fb0", [i * 1.2, .004, -3], { r: 0, glow: .5 }); part(g, [22, .01, .012], "#3f6fb0", [0, .004, -3 + i], { r: 0, glow: .5 }); }
    for (let i = 0; i < 12; i++) { const s = PROPS.server(world, { seed: i + 1 }), l = i % 2 ? 1 : -1, row = Math.floor(i / 2); s.position.set(l * (world.tall ? 2.35 + row * .1 : 3.7 - row * .12), 0, -.4 - row * 1.05); s.rotation.y = -l * .85; s.scale.setScalar(1.3); g.add(s); } for (let i = 0; i < 7; i++) { const s = PROPS.server(world, { seed: i + 40 }); s.position.set((i - 3) * 1.08, 0, -6.4); s.scale.setScalar(1.35); g.add(s); }
    dust(g, world, 60, [9, 4, 7], 0x9fd0ff);
    return { radius: 6.5, screen: { at: [0, 2.3, -3.2], width: 3.4 }, marks: [[0, 0, .5], [-1, 0, .5], [1, 0, .5]] };
  },
  /** An empty floor with a fine grid, in the colours of the style. */
  grid(g, world) {
    const bg = C(world.style.colors.bg), up = bg.clone().lerp(C(world.style.colors.surface), .6).multiplyScalar(2.6); sky(g, world, [`#${bg.getHexString()}`, `#${up.getHexString()}`], { pool: .9 }); ground(g, 40, up.clone().multiplyScalar(.9)); const line = `#${up.clone().lerp(C(world.style.colors.text), .28).getHexString()}`;
    for (let i = -14; i <= 14; i++) { part(g, [.014, .008, 28], line, [i, .002, -4], { r: 0 }); part(g, [28, .008, .014], line, [0, .002, i - 4], { r: 0 }); }
    dust(g, world, 40); return { fog: new THREE.FogExp2(up.clone().lerp(bg, .3), .075), radius: 6, screen: { at: [0, 2, -2], width: 3.6 }, marks: [[0, 0, .4], [-1.2, 0, .4], [1.2, 0, .4]] };
  },
};
