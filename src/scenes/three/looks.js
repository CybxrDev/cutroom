// Bodies: Cutroom's own blocky person with clothes and hair, and the box body that Minecraft-format skins fit.
import * as THREE from "three";
import { mergeGeometries } from "./vendor/utils/BufferGeometryUtils.js";
import { block } from "./people.js";
import { faceTexture } from "./face.js";

const G = () => new THREE.Group();
const paints = new Map();
/** Shared materials: same colour and finish, one material. */
export const paint = (color, { rough = .72, metal = 0, glow = 0 } = {}) => { const k = [color, rough, metal, glow].join(); let m = paints.get(k); if (!m) { paints.set(k, m = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal, ...(glow && { emissive: color, emissiveIntensity: glow }) })); m.userData.finish = glow ? k : [rough, metal].join(); } return m; };
const merged = new Map();
/**
 * Joins the painted parts below a group that never move against each other, so that a person is a dozen drawings instead of sixty.
 * keep: groups that do move; each is joined by itself.
 */
export function compact(root, keep = new Set()) {
  const by = new Map(), visit = (o) => { for (const c of [...o.children]) { if (keep.has(c)) { compact(c, keep); continue; } if (c.isMesh && !c.isInstancedMesh && !c.children.length && c.material.userData?.finish && c.castShadow) { const k = c.material.userData.finish; if (!by.has(k)) by.set(k, []); by.get(k).push(c); } else visit(c); } };
  root.updateMatrixWorld(true); visit(root);
  const inv = root.matrixWorld.clone().invert(), m = new THREE.Matrix4();
  for (const [k, list] of by) {
    if (list.length < 2) continue;
    const parts = list.map((x) => { const g = (x.geometry.index ? x.geometry.toNonIndexed() : x.geometry.clone()).applyMatrix4(m.multiplyMatrices(inv, x.matrixWorld)); for (const n of Object.keys(g.attributes)) if (n !== "position" && n !== "normal") g.deleteAttribute(n); const n = g.attributes.position.count, c = new Float32Array(n * 3), { r, g: green, b } = x.material.color; for (let i = 0; i < n; i++) c.set([r, green, b], i * 3); g.setAttribute("color", new THREE.BufferAttribute(c, 3)); g.clearGroups(); return g; });
    let material = merged.get(k); if (!material) { merged.set(k, material = list[0].material.clone()); material.color.set(0xffffff); material.vertexColors = true; material.userData = {}; }
    const mesh = new THREE.Mesh(mergeGeometries(parts), material); mesh.castShadow = mesh.receiveShadow = true; for (const x of list) x.removeFromParent(); root.add(mesh);
  }
  return root;
}
export const part = (parent, [w, h, d], color, [x, y, z] = [0, 0, 0], { r = .03, turn, ...finish } = {}) => { const m = new THREE.Mesh(block(w, h, d, r), color.isMaterial ? color : paint(color, finish)); m.position.set(x, y, z); if (turn) m.rotation.set(...turn); m.castShadow = m.receiveShadow = true; parent.add(m); return m; };
const shade = (c, k) => { const q = new THREE.Color(c); k < 0 ? q.lerp(new THREE.Color("#120c20"), -k) : q.lerp(new THREE.Color("#ffffff"), k); return `#${q.getHexString()}`; };

/** Ready people. Any field can be changed: { name: "kai", shirt: "#ff0000" }. */
export const CAST = {
  kai: { skin: "#f0b78f", hair: "tousled", hairColor: "#3a2a26", outfit: "hoodie", shirt: "#2f6fed", pants: "#2b3350", shoes: "#f4f4f0", iris: "#4a7bd0" },
  mia: { skin: "#c98a62", hair: "bun", hairColor: "#2a1a22", outfit: "jacket", shirt: "#ffb62e", inner: "#ffffff", pants: "#3d4a6b", shoes: "#e2483d", iris: "#6b4a2a", lashes: true },
  rex: { skin: "#8d5a3c", hair: "flat", hairColor: "#17131a", outfit: "tee", shirt: "#22a06b", pants: "#3a3f4a", shoes: "#ffffff", iris: "#4a3020" },
  zoe: { skin: "#ffd3b3", hair: "long", hairColor: "#d8492f", outfit: "overalls", shirt: "#fff1d6", over: "#4b63b8", shoes: "#7a4a2f", iris: "#3e9a68", lashes: true, blush: true },
  boss: { skin: "#eec0a0", hair: "slick", hairColor: "#54555e", outfit: "suit", shirt: "#23262f", inner: "#ffffff", tie: "#d3273e", pants: "#23262f", shoes: "#121317", iris: "#5b6470" },
  dev: { skin: "#f5c8a4", hair: "beanie", hairColor: "#7b4a2a", hat: "#e2483d", outfit: "hoodie", shirt: "#3b3f4c", pants: "#5a6275", shoes: "#d9d9d9", iris: "#59708c", glasses: true },
  guard: { skin: "#d9a27c", hair: "cap", hairColor: "#2a2320", hat: "#1e2a44", outfit: "uniform", shirt: "#33507f", pants: "#1e2a44", shoes: "#15161a", iris: "#46505f" },
  nova: { skin: "#a86f4d", hair: "curls", hairColor: "#3b1f3d", outfit: "lab", shirt: "#f7f7fb", inner: "#7a4bd1", pants: "#37324f", shoes: "#ffffff", iris: "#7a4bd1", lashes: true },
  sam: { skin: "#ffcfa0", hair: "spikes", hairColor: "#f2b632", outfit: "hoodie", shirt: "#e2483d", pants: "#30364a", shoes: "#ffffff", iris: "#3a8f8f" },
  bit: { skin: "#dfe6ee", hair: "antenna", hairColor: "#3ad6c5", outfit: "robot", shirt: "#8fa3b8", pants: "#6b7d92", shoes: "#3f4b5c", iris: "#19b7a6" },
};
export const castName = (i) => Object.keys(CAST)[((i % 10) + 10) % 10];

const HAIR = {
  tousled(h, c, d) { const [w, t, e] = d; part(h, [w + .05, .15, e + .05], c, [0, t - .02, -.005], { r: .06 }); part(h, [w + .05, .36, .16], c, [0, t - .22, -e / 2 + .045], { r: .06 }); for (const [x, y, z, a, s] of [[-.2, .1, .24, .3, .2], [.02, .13, .25, -.1, .24], [.22, .09, .22, -.4, .19], [-.12, .17, 0, .3, .26], [.14, .17, -.06, -.25, .28]]) part(h, [s, .13, .2], c, [x, t + y - .06, z], { r: .05, turn: [.2, a * .5, a] }); for (const x of [-1, 1]) part(h, [.045, .2, .34], c, [x * (w / 2 + .003), t - .12, -.1], { r: .022 }); },
  spikes(h, c, d) { const [w, t, e] = d; part(h, [w + .05, .14, e + .05], c, [0, t - .02, 0], { r: .05 }); part(h, [w + .04, .3, .14], c, [0, t - .2, -e / 2 + .04], { r: .05 }); for (let i = 0; i < 9; i++) part(h, [.15, .26, .15], c, [(i % 3 - 1) * .2, t + .07, (Math.floor(i / 3) - 1) * .19 + .03], { r: .05, turn: [.35 - Math.floor(i / 3) * .35, .6, (1 - i % 3) * .32] }); },
  flat(h, c, d) { const [w, t, e] = d; part(h, [w + .03, .2, e + .03], c, [0, t + .04, 0], { r: .04 }); part(h, [w + .03, .3, .12], c, [0, t - .18, -e / 2 + .04], { r: .04 }); },
  slick(h, c, d) { const [w, t, e] = d; part(h, [w + .04, .13, e + .05], c, [0, t, -.02], { r: .055, turn: [-.1, 0, 0] }); part(h, [w + .04, .34, .14], c, [0, t - .2, -e / 2 + .03], { r: .05 }); part(h, [.2, .12, .22], c, [-.16, t + .05, .17], { r: .05, turn: [-.2, .2, .1] }); for (const x of [-1, 1]) part(h, [.045, .2, .3], c, [x * (w / 2 + .003), t - .12, -.13], { r: .02 }); },
  bun(h, c, d) { const [w, t, e] = d; HAIR.slick(h, c, d); part(h, [.3, .27, .27], c, [0, t + .16, -.16], { r: .11 }); part(h, [.2, .06, .2], "#ff6b9a", [0, t + .06, -.15], { r: .03 }); part(h, [w * .55, .12, .1], c, [.13, t - .06, e / 2], { r: .045, turn: [0, 0, -.18] }); },
  long(h, c, d) { const [w, t, e] = d; part(h, [w + .07, .17, e + .07], c, [0, t - .02, 0], { r: .07 }); part(h, [w + .07, .74, .2], c, [0, t - .38, -e / 2 + .02], { r: .08 }); for (const x of [-1, 1]) part(h, [.1, .56, .26], c, [x * (w / 2 + .015), t - .3, -.02], { r: .045 }); part(h, [w * .5, .13, .1], c, [-.15, t - .08, e / 2 + .01], { r: .045, turn: [0, 0, .12] }); part(h, [w * .5, .13, .1], c, [.17, t - .08, e / 2 + .01], { r: .045, turn: [0, 0, -.14] }); },
  curls(h, c, d) { const [w, t, e] = d; part(h, [w + .02, .16, e + .02], c, [0, t - .03, 0], { r: .06 }); for (let i = 0; i < 26; i++) { const a = i * 2.4, q = i / 26, r = .37 * Math.sqrt(1 - (q * .9) ** 2); part(h, [.22, .2, .22], c, [Math.cos(a) * r, t - .1 + q * .27, Math.sin(a) * r - .03 + (Math.sin(a) > .5 && q < .35 ? -.08 : 0)], { r: .085, turn: [a, a, 0] }); } },
  cap(h, c, d, l) { const [w, t, e] = d; HAIR.short(h, c, d); const k = l.hat ?? "#1e2a44"; part(h, [w + .07, .17, e + .07], k, [0, t + .03, 0], { r: .07 }); part(h, [w - .02, .04, .24], shade(k, -.25), [0, t - .03, e / 2 + .13], { r: .018, turn: [.12, 0, 0] }); part(h, [.16, .11, .03], "#ffd23f", [0, t + .04, e / 2 + .035], { r: .012 }); },
  beanie(h, c, d, l) { const [w, t, e] = d; HAIR.short(h, c, d); const k = l.hat ?? "#e2483d"; part(h, [w + .07, .22, e + .07], k, [0, t + .07, -.01], { r: .1 }); part(h, [w + .1, .11, e + .1], shade(k, -.18), [0, t - .03, -.01], { r: .04 }); part(h, [.14, .13, .14], shade(k, .5), [0, t + .23, -.02], { r: .055 }); },
  short(h, c, d) { const [w, t, e] = d; part(h, [w + .03, .32, .13], c, [0, t - .17, -e / 2 + .045], { r: .04 }); for (const x of [-1, 1]) part(h, [.04, .2, .2], c, [x * (w / 2 + .003), t - .16, -.02], { r: .018 }); },
  antenna(h, c, d) { const [w, t, e] = d; part(h, [.05, .2, .05], "#6b7d92", [0, t + .09, 0], { r: .015 }); part(h, [.13, .13, .13], c, [0, t + .23, 0], { r: .055, glow: 1.2 }); for (const x of [-1, 1]) part(h, [.08, .22, .22], "#6b7d92", [x * (w / 2 + .03), t - .28, 0], { r: .035, metal: .4, rough: .4 }); },
  none() {},
};

const badge = (g, d) => part(g, [.1, .12, .02], "#ffd23f", [.15, .36, d / 2 + .012], { r: .01, metal: .6, rough: .35 });
/** Clothes on the chest (group g, origin at the hips), sleeves and hands. Returns the colour of the lower arm. */
const OUTFITS = {
  hoodie(g, l, [w, h, d], neck) { const c = l.shirt, k = shade(c, -.2); part(g, [w * .78, .16, d * .75], k, [0, h + .015, -.035], { r: .075 }); part(g, [w * .58, .15, .035], k, [0, .14, d / 2 + .008], { r: .016 }); for (const x of [-1, 1]) part(g, [.02, .15, .02], "#ffffff", [x * .07, h - .1, d / 2 + .014], { r: .008 }); part(g, [w + .012, .07, d + .012], k, [0, .035, 0], { r: .03 }); return c; },
  tee(g, l, [w, h, d]) { part(g, [w * .4, .035, d * .7], shade(l.shirt, .35), [0, h, .02], { r: .015 }); part(g, [.24, .2, .012], shade(l.shirt, .55), [0, h * .56, d / 2 + .005], { r: .005 }); return l.skin; },
  jacket(g, l, [w, h, d]) { const c = l.shirt; part(g, [w * .34, h - .02, .02], l.inner ?? "#ffffff", [0, h / 2, d / 2 + .004], { r: .008 }); for (const x of [-1, 1]) { part(g, [w * .34, h + .01, .045], c, [x * w * .325, h / 2, d / 2 + .01], { r: .02 }); part(g, [.13, .17, .04], shade(c, -.16), [x * .125, h - .06, d / 2 + .035], { r: .015, turn: [0, 0, x * .4] }); } part(g, [w * .84, .1, d * .8], shade(c, -.16), [0, h, -.03], { r: .04 }); return c; },
  overalls(g, l, [w, h, d]) { const c = l.over ?? "#4b63b8"; part(g, [w + .014, h * .42, d + .014], c, [0, h * .2, 0], { r: .035 }); part(g, [w * .62, h * .4, .035], c, [0, h * .52, d / 2 + .008], { r: .015 }); for (const x of [-1, 1]) { part(g, [.075, h * .5, .03], c, [x * .19, h * .78, d / 2 + .008], { r: .012 }); part(g, [.05, .05, .02], "#ffd23f", [x * .19, h * .67, d / 2 + .03], { r: .02, metal: .7, rough: .3 }); part(g, [.075, .03, d], c, [x * .19, h + .008, 0], { r: .012 }); part(g, [.075, h * .6, .03], c, [x * .17, h * .7, -d / 2 - .008], { r: .012 }); } part(g, [.2, .13, .02], shade(c, -.2), [0, h * .5, d / 2 + .03], { r: .01 }); return l.skin; },
  suit(g, l, [w, h, d]) { const c = l.shirt; part(g, [w * .32, h * .62, .02], l.inner ?? "#ffffff", [0, h * .7, d / 2 + .003], { r: .008 }); part(g, [.075, h * .5, .02], l.tie ?? "#d3273e", [0, h * .66, d / 2 + .018], { r: .008 }); part(g, [.09, .07, .035], l.tie ?? "#d3273e", [0, h - .05, d / 2 + .02], { r: .012 }); for (const x of [-1, 1]) { part(g, [w * .36, h, .035], c, [x * w * .32, h / 2, d / 2 + .008], { r: .015 }); part(g, [.1, h * .5, .03], shade(c, .12), [x * .13, h * .74, d / 2 + .03], { r: .01, turn: [0, 0, x * .24] }); } part(g, [w * .3, h * .42, .035], c, [0, h * .2, d / 2 + .008], { r: .015 }); part(g, [.03, .03, .02], "#c9ccd6", [0, h * .32, d / 2 + .032], { r: .012 }); return c; },
  uniform(g, l, [w, h, d]) { const c = l.shirt; part(g, [w * .5, .07, d * .8], shade(c, .15), [0, h, 0], { r: .025 }); part(g, [w + .016, .08, d + .016], "#15161a", [0, .06, 0], { r: .02 }); part(g, [.1, .09, .03], "#ffd23f", [0, .06, d / 2 + .015], { r: .012, metal: .6, rough: .35 }); badge(g, d); for (const x of [-1, 1]) { part(g, [.17, .03, .15], shade(c, -.35), [x * .2, h + .006, 0], { r: .012 }); part(g, [.14, .11, .02], shade(c, -.15), [x * .14, h * .62, d / 2 + .006], { r: .008 }); } part(g, [.05, h * .5, .02], "#15161a", [0, h * .72, d / 2 + .01], { r: .008 }); return c; },
  lab(g, l, [w, h, d]) { const c = l.shirt; OUTFITS.jacket(g, { ...l, inner: l.inner }, [w, h, d]); part(g, [w + .02, .22, d + .02], c, [0, -.07, -.004], { r: .03 }); part(g, [.03, .09, .02], "#2f6fed", [.17, h * .66, d / 2 + .04], { r: .008 }); return c; },
  robot(g, l, [w, h, d]) { part(g, [w * .62, h * .46, .03], "#1b2430", [0, h * .55, d / 2 + .005], { r: .02 }); part(g, [w * .4, .035, .02], l.hairColor, [0, h * .62, d / 2 + .022], { r: .01, glow: 1.5 }); part(g, [w * .26, .035, .02], l.hairColor, [-.04, h * .5, d / 2 + .022], { r: .01, glow: 1.5 }); for (const x of [-1, 1]) part(g, [.05, .05, .02], shade(l.shirt, -.4), [x * .22, h * .16, d / 2 + .006], { r: .02 }); return l.shirt; },
};

/** Cutroom's own person: a big soft-cornered head, bent elbows and knees, mitten hands with thumbs, chunky shoes. */
export function dress(p, given) {
  const own = typeof given === "string" ? { name: given } : given, base = CAST[own.name ?? "kai"];
  if (!base) throw new Error(`There is no character "${own.name}". Available: ${Object.keys(CAST).join(", ")}.`);
  const l = { ...base, ...own };
  if (!HAIR[l.hair]) throw new Error(`There is no hair "${l.hair}". Available: ${Object.keys(HAIR).join(", ")}.`);
  if (!OUTFITS[l.outfit]) throw new Error(`There is no outfit "${l.outfit}". Available: ${Object.keys(OUTFITS).join(", ")}.`);
  const metal = l.outfit === "robot" ? { metal: .35, rough: .42 } : {}, w = .56, h = .53, d = .335, legL = .6, armL = .59, aw = .195, lw = .24, head = [.66, .56, .58];
  p.dims = { leg: legL, legW: lw, torsoD: d, arm: armL, shoulderX: w / 2 + aw / 2 + .012, shoulderY: legL + h - .075, neck: h + .035, chin: legL + h + .06, eye: legL + h + .36, headW: head[0], headH: head[1], headD: head[2] };
  const body = G(), hips = G(), spine = G(), hd = G(), b = p.bones = { body, hips, spine, head: hd };
  p.group.add(body); body.add(hips); hips.add(spine); spine.add(hd);
  part(hips, [w * .93, .15, d * .95], l.over ?? l.pants ?? "#333", [0, -.005, 0], { r: .05, ...metal });
  part(spine, [w, h, d], l.shirt, [0, h / 2 + .01, 0], { r: .085, ...metal });
  const lower = OUTFITS[l.outfit](spine, l, [w, h, d]);
  part(hd, [.2, .1, .2], shade(l.skin, -.18), [0, -.01, 0], { r: .04 });
  part(hd, head, l.skin, [0, head[1] / 2 + .005, 0], { r: .125, rough: .6, ...metal });
  for (const x of [-1, 1]) if (l.outfit !== "robot") part(hd, [.05, .12, .1], shade(l.skin, -.07), [x * (head[0] / 2 + .008), .24, -.07], { r: .024 });
  HAIR[l.hair](hd, l.hairColor, [head[0], head[1], head[2]], l);
  if (l.glasses) { for (const x of [-1, 1]) { const q = new THREE.Mesh(new THREE.TorusGeometry(.105, .014, 8, 4 * 6), paint("#1a1b22", { rough: .35 })); q.position.set(x * .137, .305, head[2] / 2 + .035); q.scale.set(1, .95, 1); hd.add(q); part(hd, [.02, .02, .3], "#1a1b22", [x * .325, .31, .17], { r: .006 }); } part(hd, [.07, .018, .018], "#1a1b22", [0, .315, head[2] / 2 + .035], { r: .006 }); }
  const line = new THREE.Color(l.skin).getHSL({}).l < .5 ? "#2a1410" : "#4a2320";
  p.features = { line: l.outfit === "robot" ? "#22303f" : line, hair: shade(l.hairColor, -.12), iris: l.iris ?? "#5b6470", lashes: l.lashes, blush: l.blush, brow: l.lashes ? .036 : .048 };
  p.canvas = faceTexture();
  const face = new THREE.Mesh(new THREE.PlaneGeometry(.56, .56), new THREE.MeshStandardMaterial({ map: p.canvas.texture, transparent: true, roughness: .55, polygonOffset: true, polygonOffsetFactor: -2 }));
  face.position.set(0, .275, head[2] / 2 + .0065); face.receiveShadow = true; hd.add(face);
  for (const s of ["R", "L"]) {
    const k = s === "L" ? 1 : -1, arm = G(), elbow = G(), hand = G(), up = armL * .48, low = armL * .52, sleeve = l.sleeve ?? l.shirt;
    arm.position.set(k * p.dims.shoulderX, 0, 0); elbow.position.y = -up; hand.position.y = -low + .035;
    part(arm, [aw, up + aw * .55, aw * 1.02], sleeve, [0, -up / 2 + .01, 0], { r: .07, ...metal });
    part(elbow, [aw * .93, low - .06, aw * .95], lower, [0, -low / 2 + .055, 0], { r: .06, ...metal });
    if (lower !== l.skin) part(elbow, [aw * 1.02, .055, aw * 1.04], l.outfit === "suit" || l.outfit === "lab" ? l.inner ?? "#ffffff" : shade(lower, -.2), [0, -low + .1, 0], { r: .022 });
    const glove = l.outfit === "robot" ? "#3f4b5c" : l.skin; part(hand, [aw * .92, .17, aw * 1.0], glove, [0, -.03, 0], { r: .062, rough: .6 }); part(hand, [.062, .1, .068], glove, [-k * .085, -.01, .07], { r: .028, turn: [.35, 0, k * .3] });
    elbow.add(hand); arm.add(elbow); spine.add(arm); b[s] = { arm, elbow, hand };
    const n = s.toLowerCase(), leg = G(), knee = G(), foot = G(), a = legL * .49, c = legL * .51, trousers = l.over ?? l.pants;
    leg.position.set(k * .135, 0, 0); knee.position.y = -a; foot.position.y = -c + .09;
    part(leg, [lw, a + .1, lw * 1.08], trousers, [0, -a / 2 + .005, 0], { r: .065, ...metal }); part(knee, [lw * .95, c - .04, lw * 1.02], trousers, [0, -c / 2 + .055, 0], { r: .06, ...metal });
    part(foot, [lw * 1.08, .125, .37], l.shoes, [0, -.022, .055], { r: .05 }); part(foot, [lw * 1.12, .042, .39], shade(l.shoes, new THREE.Color(l.shoes).getHSL({}).l > .8 ? -.25 : .75), [0, -.069, .055], { r: .018 });
    knee.add(foot); leg.add(knee); hips.add(leg); b[n] = { leg, knee, foot };
  }
  compact(body, new Set([hips, spine, hd, ...["R", "L"].flatMap((s) => Object.values(b[s])), ...["l", "r"].flatMap((s) => Object.values(b[s]))]));
  return l;
}

/** One box of a skin: size in skin pixels, its corner on the sheet, and for limbs the rows [from, to) it shows. */
function skinBox(material, [w, h, d], [u, v], P, { grow = 0, from = 0, to = h, sheet = 64, mirror = false } = {}) {
  const n = to - from, g = new THREE.BoxGeometry((w + grow * 2) * P, (n + (from === 0 && to === h ? grow * 2 : 0)) * P, (d + grow * 2) * P), uv = g.attributes.uv, e = .02;
  const rect = [[u + d + w, v + d + from, d, n], [u, v + d + from, d, n], [u + d, v, w, d], [u + d + w, v, w, d], [u + d, v + d + from, w, n], [u + 2 * d + w, v + d + from, w, n]];
  if (mirror) [rect[0], rect[1]] = [rect[1], rect[0]];
  rect.forEach(([x, y, a, b], f) => { for (let i = 0; i < 4; i++) { let q = i % 2, r = i < 2 ? 0 : 1; if (mirror) q = 1 - q; if (f === 3) r = 1 - r; uv.setXY(f * 4 + i, (x + e + q * (a - 2 * e)) / 64, 1 - (y + e + r * (b - 2 * e)) / sheet); } });
  const m = new THREE.Mesh(g, material); m.castShadow = m.receiveShadow = true; return m;
}
/** A Minecraft-format skin (64x64, or the old 64x32) on a box body with the same joints, so every action works. */
export async function skinned(p, url, { slim } = {}) {
  const image = new Image(); image.src = url; await image.decode();
  const old = image.naturalHeight * 2 === image.naturalWidth, sheet = old ? 32 : 64, P = 1.8 / 32, c = new OffscreenCanvas(image.naturalWidth, image.naturalHeight), g = c.getContext("2d", { willReadFrequently: true }), k = image.naturalWidth / 64;
  g.drawImage(image, 0, 0);
  const alpha = (x, y) => g.getImageData(x * k, y * k, 1, 1).data[3], thin = slim ?? (!old && alpha(54, 20) === 0);
  // Early sheets fill the unused hat area with solid colour. A hat with no transparent pixel at all is not a hat.
  const hat = g.getImageData(32 * k, 8 * k, 32 * k, 8 * k).data.some((a, i) => i % 4 === 3 && a < 128);
  const map = new THREE.CanvasTexture(c); Object.assign(map, { colorSpace: THREE.SRGBColorSpace, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter, generateMipmaps: false });
  const base = new THREE.MeshStandardMaterial({ map, roughness: .8 }), over = new THREE.MeshStandardMaterial({ map, roughness: .8, alphaTest: .5, side: THREE.DoubleSide });
  const aw = thin ? 3 : 4, L = 12 * P;
  p.dims = { leg: L, legW: 4 * P, torsoD: 4 * P, arm: L, shoulderX: (4 + aw / 2) * P, shoulderY: L * 2 - 2 * P, neck: L, chin: L * 2 + .06, eye: L * 2 + 4 * P, headW: 8 * P, headH: 8 * P, headD: 8 * P };
  const body = G(), hips = G(), spine = G(), head = G(), b = p.bones = { body, hips, spine, head };
  p.group.add(body); body.add(hips); hips.add(spine); spine.add(head);
  const add = (parent, size, at, y, o) => { const m = skinBox(o?.grow ? over : base, size, at, P, { sheet, ...o }); m.position.y = y * P; parent.add(m); };
  add(spine, [8, 12, 4], [16, 16], 6); if (!old) add(spine, [8, 12, 4], [16, 32], 6, { grow: .28 });
  add(head, [8, 8, 8], [0, 0], 4); if (hat) add(head, [8, 8, 8], [32, 0], 4, { grow: .5 });
  // The lower half reaches up past the joint, so that a bent elbow has no hole. Straight, both halves show the same pixels.
  const limb = (parent, w, at, layer, mirror) => { const top = G(), low = G(), end = G(); low.position.y = -L / 2; end.position.y = -L / 2 + 2 * P; for (const [q, o] of [[at, {}], ...(layer ? [[layer, { grow: .26 }]] : [])]) { add(top, [w, 12, 4], q, -3, { ...o, from: 0, to: 6, mirror }); add(low, [w, 12, 4], q, -2.0, { ...o, from: 4, to: 12, mirror }); } top.add(low); low.add(end); parent.add(top); return [top, low, end]; };
  for (const s of ["R", "L"]) {
    const l = s === "L", side = l ? 1 : -1, m = l && old, [arm, elbow, hand] = limb(spine, aw, l && !old ? [32, 48] : [40, 16], old ? undefined : l ? [48, 48] : [40, 32], m), [leg, knee] = limb(hips, 4, l && !old ? [16, 48] : [0, 16], old ? undefined : l ? [0, 48] : [0, 32], m);
    arm.position.x = side * p.dims.shoulderX; for (const x of arm.children) if (x.isMesh) x.position.y += 2 * P; elbow.position.y += 2 * P; leg.position.x = side * 1.99 * P;
    b[s] = { arm, elbow, hand }; b[s.toLowerCase()] = { leg, knee };
  }
  p.dims.arm = L - 2 * P;
  return {};
}
