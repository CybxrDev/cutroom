// The 3D world for scenes: picture quality, light, camera and motion. Runs in the scene page; import it as "stage".
// Everything is a function of time: calls while mounting only write down what happens when, and draw(t) works out the state at t.
import * as THREE from "three";
import { Person, solveLimb } from "./people.js";
import { SETS } from "./sets.js";
import { PROPS } from "./props.js";
import { compact } from "./looks.js";
import { card as makeCard, text3d, extrudeImage, speechBubble } from "./flat.js";
import { ModelActor, loadModel } from "./models.js";
import { V, clamp, ease, mix, noise, rng, smooth } from "./math.js";

export { THREE, V, clamp, ease, mix, noise, rng, smooth, solveLimb };

const FULL = `varying vec2 v; void main(){ v = uv; gl_Position = vec4(position.xy, 0., 1.); }`;
const pass = (fragmentShader, uniforms, o = {}) => new THREE.ShaderMaterial({ vertexShader: FULL, fragmentShader, uniforms, depthTest: false, depthWrite: false, ...o });

/** Soft darkening where surfaces meet: this is what makes objects sit on the floor. */
const OCCLUSION = `varying vec2 v; uniform sampler2D depth; uniform mat4 inv, proj; uniform vec2 px; uniform float radius, turnBy; uniform int steps;
vec3 at(vec2 p){ vec4 c = inv * vec4(vec3(p, texture2D(depth, p).r) * 2. - 1., 1.); return c.xyz / c.w; }
void main(){
  float raw = texture2D(depth, v).r; if (raw >= .99999) { gl_FragColor = vec4(1.); return; }
  vec3 p = at(v), l = p - at(v - vec2(px.x, 0.)), r = at(v + vec2(px.x, 0.)) - p, d = p - at(v - vec2(0., px.y)), u = at(v + vec2(0., px.y)) - p;
  vec3 n = normalize(cross(abs(l.z) < abs(r.z) ? l : r, abs(d.z) < abs(u.z) ? d : u));
  vec2 cell = mod(floor(gl_FragCoord.xy), 4.); float turn = fract((cell.x + cell.y * 4.) / 16. + turnBy), sum = 0., count = float(steps);
  // Far floors seen at a flat angle have too little depth detail and would show bands.
  float bias = .12 - p.z * .012;
  vec2 size = radius * vec2(proj[0][0], proj[1][1]) / -p.z * .5;
  for (int i = 0; i < steps; i++) {
    float f = (float(i) + .5 + turn * .9) / count, a = (float(i) * 2.399963 + turn * 6.2831853);
    vec3 s = at(v + vec2(cos(a), sin(a)) * size * f) - p; float q = dot(s, s);
    sum += max(0., dot(n, s) * inversesqrt(q + 1e-5) - bias) * smoothstep(radius * radius * 1.6, 0., q);
  }
  gl_FragColor = vec4(mix(clamp(1. - sum / count * 2.6, 0., 1.), 1., smoothstep(11., 22., -p.z)));
}`;
/** One moment of the shutter: picture times occlusion, added to the frame. */
const ADD = `varying vec2 v; uniform sampler2D pic, occ, depth; uniform vec2 px; uniform float weight, strength; uniform mat4 inv; uniform int taps;
float z(float d){ return 1. / (inv[2][3] * (d * 2. - 1.) + inv[3][3]); }
void main(){
  vec4 c = texture2D(pic, v); float here = z(texture2D(depth, v).r), sum = 0., n = 1e-4;
  for (int y = 0; y < taps; y++) for (int x = 0; x < taps; x++) {
    vec2 p = v + (vec2(float(x), float(y)) - float(taps - 1) * .5) * px; float w = 1. / (1. + 40. * abs(z(texture2D(depth, p).r) - here) / here); w *= w;
    sum += texture2D(occ, p).r * w; n += w;
  }
  float o = mix(1., sum / n, strength);
  gl_FragColor = vec4(c.rgb * mix(vec3(o), vec3(1.), .12 * (1. - o)), c.a) * weight;
}`;
const BRIGHT = `varying vec2 v; uniform sampler2D pic; uniform float threshold; void main(){ vec4 c = min(texture2D(pic, v), vec4(8.)); float l = max(c.r, max(c.g, c.b)); gl_FragColor = vec4(c.rgb * smoothstep(threshold, threshold + .6, l), 1.); }`;
/** Background blur, glow, tone, vignette, washes. */
const FINISH = `varying vec2 v; uniform sampler2D pic, depth, glow; uniform mat4 inv; uniform vec2 aspect, smear; uniform vec4 wash; uniform float focus, blur, exposure, bloom, vignette, solid;
float z(float d){ return 1. / (inv[2][3] * (d * 2. - 1.) + inv[3][3]); }
float far(vec2 p){ float d = z(texture2D(depth, p).r); return clamp((d - focus) / (focus * 1.6 + 2.), 0., 1.); }
vec3 tone(vec3 c){ float x = min(c.r, min(c.g, c.b)), o = x < .08 ? x - 6.25 * x * x : .04; c -= o; float p = max(c.r, max(c.g, c.b)); if (p < .76) return c; float n = 1. - .0576 / (p - .52); c *= n / p; return mix(vec3(n), c, 1. / (.15 * (p - n) + 1.)); }
void main(){
  vec4 c = vec4(0.);
  if (dot(smear, smear) > 1e-7) { for (int i = 0; i < 9; i++) c += texture2D(pic, v + smear * (float(i) / 8. - .5)) / 9.; }
  else {
    float r = far(v) * blur; c = texture2D(pic, v);
    if (r > .02) { float n = 1.; for (int i = 0; i < 40; i++) { float f = sqrt((float(i) + .5) / 40.), a = float(i) * 2.399963; vec2 p = v + vec2(cos(a), sin(a)) * f * r * .016 * aspect; float w = smoothstep(0., .3, far(p) * blur + .02 - r * .25) + .001; c += texture2D(pic, p) * w; n += w; } c /= n; }
  }
  float a = max(c.a, 1e-4); vec3 k = c.rgb / a, g = vec3(0.);
  vec2 texel = 1. / vec2(textureSize(glow, 0));
  for (int i = 0; i < 4; i++) { vec2 e = texel * exp2(float(i) + 1.); for (int j = 0; j < 9; j++) { float q = float(j) * 2.399963; g += textureLod(glow, v + vec2(cos(q), sin(q)) * sqrt(float(j) / 9.) * e * 1.5, float(i) + 1.).rgb * .0278; } }
  k = tone((k + g * bloom) * exposure);
  vec2 q = (v - .5) * 1.25; k *= 1. - vignette * smoothstep(.25, 1.05, dot(q, q) * 1.7);
  k = mix(k, wash.rgb, wash.a);
  k = mix(12.92 * k, 1.055 * pow(max(k, 0.), vec3(1. / 2.4)) - .055, step(.0031308, k));
  a = mix(max(c.a, wash.a * 0.), 1., solid);
  gl_FragColor = vec4(k * a, a);
}`;

/** Light and air. sun: direction the main light comes from. The colours are what the sky, floor bounce and edges take. */
const LOOKS = {
  day: { sky: ["#3f8fe0", "#cfeaff"], ground: "#8b9a7a", sun: ["#fff0d6", 3.3, [-.62, 1, .7]], rim: ["#bfe0ff", 1.6], fill: 1.15, exposure: 1, fog: .010, vignette: .18 },
  warm: { sky: ["#7f9fd6", "#ffe3c4"], ground: "#8f7a72", sun: ["#ffe2bd", 3.2, [-.8, .85, .8]], rim: ["#ffb27d", 2], fill: 1.05, exposure: 1, fog: .014, vignette: .28 },
  // The key light is warm even at night: blue light on brown skin only makes it grey. The rim and the sky carry the blue.
  night: { sky: ["#070b1c", "#1f2c57"], ground: "#1a2340", sun: ["#ffeedd", 3.9, [.6, 1, .8]], rim: ["#5f8cff", 3.4], fill: 1.2, exposure: 1.1, fog: .016, vignette: .35 },
  stage: { sky: ["#07080c", "#10131b"], ground: "#2a2c33", sun: ["#fff1da", 3.9, [-.5, 1.15, .75]], rim: ["#7fa8ff", 2.6], fill: .75, exposure: 1.18, fog: .008, vignette: .3 },
  studio: { sky: ["#ffffff", "#ffffff"], ground: "#ffffff", sun: ["#fff6ea", 2.6, [-.6, 1, .8]], rim: ["#ffffff", 1.6], fill: 1.25, exposure: 1, fog: 0, vignette: .22 },
  neon: { sky: ["#0a0618", "#2b1050"], ground: "#241040", sun: ["#ffd9f5", 2.4, [-.6, .9, .7]], rim: ["#22e0ff", 5], fill: .7, exposure: 1.05, fog: .014, vignette: .35 },
};

/** Sizes of shot: which part of a person fills the picture, as heights from the floor, and how much air is left around it. */
/** Height of the chin, as a share of the whole body. */
const CHIN = .56;
const SIZES = { close: { from: .53, to: 1.08, air: 1.16, side: .21 }, medium: { from: .36, to: 1.08, air: 1.1, side: .27 }, full: { from: -.02, to: 1.08, air: 1.08, side: .33 }, wide: { from: -.05, to: 1.1, air: 1.75, side: .4 } };

export async function stage(input, o = {}) {
  await document.fonts.ready;
  const { format, style, duration } = input, W = format.width, H = format.height, tall = H > W * 1.05, look = { ...LOOKS[o.look ?? "day"], ...o.light }, base = look;
  const clear = o.set === "none";
  if (!clear) document.body.style.background = "#000";
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%";
  document.body.prepend(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, preserveDrawingBuffer: true, powerPreference: "high-performance" });
  const ratio = devicePixelRatio, w = Math.round(W * ratio), h = Math.round(H * ratio);
  renderer.setPixelRatio(ratio); renderer.setSize(W, H, false);
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap; renderer.shadowMap.autoUpdate = false;
  renderer.setClearColor(0, 0); renderer.autoClear = true;

  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(30, W / H, .12, 160);
  const color = (c) => new THREE.Color(c);
  // ---- Light
  const sun = new THREE.DirectionalLight(look.sun[0], look.sun[1]), rim = new THREE.DirectionalLight(look.rim[0], look.rim[1]);
  sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.bias = -.0004; sun.shadow.normalBias = .02; sun.shadow.radius = 5;
  const hemi = new THREE.HemisphereLight(color(look.sky[1]).lerp(color("#ffffff"), .5), look.ground, look.fill);
  scene.add(sun, sun.target, rim, rim.target, hemi);
  const lightFor = (center, radius, face = 0) => {
    const look = lookNow ?? base, d = V(...look.sun[2]).normalize().applyAxisAngle(V(0, 1, 0), face), c = sun.shadow.camera;
    sun.target.position.copy(center); sun.position.copy(center).addScaledVector(d, 30);
    if (c.right !== radius) { Object.assign(c, { left: -radius, right: radius, top: radius, bottom: -radius, near: 1, far: 70 }); c.updateProjectionMatrix(); }
    rim.target.position.copy(center); rim.position.copy(center).add(V(-look.sun[2][0] * 14, 9, -13).applyAxisAngle(V(0, 1, 0), face));
  };
  // Reflections of a soft box and the sky, so that surfaces have shape without a mirror look.
  const maker = new THREE.PMREMGenerator(renderer), rooms = new Map();
  const reflections = (look) => {
    if (rooms.has(look)) return rooms.get(look);
    const room = new THREE.Scene(), add = (c, i, s, p) => { const m = new THREE.Mesh(new THREE.BoxGeometry(...s), new THREE.MeshBasicMaterial({ color: color(c).multiplyScalar(i), side: THREE.DoubleSide })); m.position.set(...p); room.add(m); };
    add(look.sky[1], .55, [20, 20, 20], [0, 6, 0]); add(look.ground, .5, [20, .1, 20], [0, -3.9, 0]); add(look.sun[0], 7, [5, 4, .1], [-5, 6, 7]); add(look.rim[0], 3, [2, 7, .1], [8, 4, -5]);
    const texture = maker.fromScene(room, .05).texture; rooms.set(look, texture); return texture;
  };
  let lookNow;
  /** Each place may have its own light. It changes inside the cut or whip that leads there. */
  const useLook = (look, fog) => {
    if (lookNow === look) return; lookNow = look;
    sun.color.set(look.sun[0]); sun.intensity = look.sun[1]; rim.color.set(look.rim[0]); rim.intensity = look.rim[1]; hemi.color.set(look.sky[1]).lerp(color("#ffffff"), .5); hemi.groundColor.set(look.ground); hemi.intensity = look.fill;
    scene.environment = reflections(look); scene.environmentIntensity = .6; finish.uniforms.exposure.value = look.exposure; finish.uniforms.vignette.value = clear ? 0 : look.vignette;
    scene.fog = clear ? null : fog ?? (look.fog ? new THREE.FogExp2(color(look.sky[1]), look.fog) : null);
  };

  // ---- Picture
  const target = (a, b, x = {}) => new THREE.WebGLRenderTarget(a, b, { type: THREE.HalfFloatType, depthBuffer: false, ...x });
  const depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  const pic = target(w, h, { samples: 4, depthBuffer: true, depthTexture }), occ = target(Math.ceil(w / 2), Math.ceil(h / 2), { type: THREE.UnsignedByteType }), sum = target(w, h);
  // For the moments of a blurred frame: many of them together smooth edges, so each can be simple.
  const thinDepth = new THREE.DepthTexture(w, h, THREE.UnsignedIntType), thinPic = target(w, h, { depthBuffer: true, depthTexture: thinDepth });
  const glow = target(Math.ceil(w / 4), Math.ceil(h / 4), { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  const U = (x) => Object.fromEntries(Object.entries(x).map(([k, value]) => [k, { value }])), inv = camera.projectionMatrixInverse;
  const half = new THREE.Vector2(1 / occ.width, 1 / occ.height);
  const occlude = pass(OCCLUSION, U({ depth: depthTexture, inv, proj: camera.projectionMatrix, px: half, radius: .42, steps: 14, turnBy: 0 }));
  const add = pass(ADD, U({ pic: pic.texture, occ: occ.texture, depth: depthTexture, px: half, inv, weight: 1, taps: 4, strength: clear ? .7 : .95 }), { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor, transparent: true });
  const bright = pass(BRIGHT, U({ pic: sum.texture, threshold: .95 }));
  const finish = pass(FINISH, U({ pic: sum.texture, depth: depthTexture, glow: glow.texture, inv, aspect: new THREE.Vector2(H / Math.max(W, H), W / Math.max(W, H)), smear: new THREE.Vector2(), wash: new THREE.Vector4(), focus: 5, blur: o.blur ?? (clear ? 0 : 1), exposure: look.exposure, bloom: .35, vignette: clear ? 0 : look.vignette, solid: clear ? 0 : 1 }), { blending: THREE.NoBlending });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)), flat = new THREE.Scene(), eye = new THREE.Camera();
  quad.frustumCulled = false; flat.add(quad);
  const run = (material, to, wipe = true) => { quad.material = material; renderer.setRenderTarget(to); renderer.autoClear = wipe; renderer.render(flat, eye); renderer.autoClear = true; };

  // ---- World
  const people = [], cards = [], ticks = [], late = [], flashes = [], places = [];
  const world = { THREE, scene, camera, input, style, format, look, tall, duration, people, cards, seed: o.seed ?? 7, ticks };
  const lines = input.speech ?? [];
  /** Extra motion: fn(t) runs before every drawn moment. It must depend only on t. */
  world.each = (fn) => { ticks.push(fn); };

  /** A place in the world. The first one is at the origin; give others a position far enough away, such as [40, 0, 0]. */
  world.set = (name, { at = [0, 0, 0], face = 0, look: own, ...rest } = {}) => {
    if (!SETS[name]) throw new Error(`There is no set "${name}". Available: ${Object.keys(SETS).join(", ")}.`);
    const group = new THREE.Group(); group.position.set(...at); group.rotation.y = face; scene.add(group);
    if (own && !LOOKS[own]) throw new Error(`There is no light "${own}". Available: ${Object.keys(LOOKS).join(", ")}.`);
    world.look = own ? LOOKS[own] : look;
    const place = { name, group, center: V(...at), face, radius: 9, look: world.look, ...SETS[name](group, world, rest) };
    compact(group);
    group.updateMatrixWorld(true);
    /** A point of this place in world coordinates. */
    place.point = (...p) => group.localToWorld(V(...p));
    places.push(place);
    return place;
  };
  const put = (object, { at = [0, 0, 0], face = 0, size = 1, tilt = 0, place = places.at(-1), parent } = {}) => {
    const g = new THREE.Group(); g.add(object); g.position.set(...at); g.rotation.set(tilt, face, 0, "YXZ"); g.scale.setScalar(size);
    (parent ?? place?.group ?? scene).add(g); g.updateWorldMatrix(true, false);
    return g;
  };
  /** Something from props.js. Returns the group, which each() may move. */
  world.prop = (name, where = {}) => {
    if (!PROPS[name]) throw new Error(`There is no prop "${name}". Available: ${Object.keys(PROPS).join(", ")}.`);
    return put(compact(PROPS[name](world, where)), where);
  };
  /** An actor. See people.js for looks and actions. */
  world.person = async (look = {}, where = {}) => {
    const p = new (look.modelFile ? ModelActor : Person)(world, look, { place: places.at(-1), ...where });
    await p.load(); people.push(p);
    return p;
  };
  world.model = async (url, where = {}) => { const m = await loadModel(url, world, where), g = put(m.object, where); ticks.push((t) => m.update(t)); return Object.assign(m, { group: g }); };
  /** A flat sheet in the world: text, a screenshot, a comment, a title. */
  world.card = async (what, where = {}) => {
    const c = await makeCard(world, what), g = put(c.object, where);
    Object.assign(c, { group: g, enter: where.enter, t0: where.from ?? 0, t1: where.until ?? Infinity, base: g.position.clone(), size: where.size ?? 1 });
    cards.push(c); ticks.push((t) => c.update(t));
    if (c.enter || where.from !== undefined || where.until !== undefined) ticks.push((t) => arrive(g, c, t));
    return c;
  };
  world.text = async (string, options = {}, where = {}) => put(await text3d(world, string, options), where);
  world.extrude = async (url, options = {}, where = {}) => put(await extrudeImage(world, url, options), where);
  world.bubble = async (string, who, options) => { const b = await speechBubble(world, string, who, options); late.push((t) => b.update(t)); return b; };
  const arrive = (g, c, t) => {
    const u = t - c.t0, out = c.t1 - t, k = ease.spring(clamp(u / .55)), gone = ease.in(clamp(1 - out / .22));
    g.visible = u >= 0 && out > 0;
    const s = c.size * Math.max(.001, (c.enter === "pop" ? mix(.2, 1, k) : 1) * (1 - gone)); g.scale.setScalar(s);
    g.position.copy(c.base);
    if (c.enter === "drop") g.position.y += mix(3.2, 0, ease.bounce(clamp(u / .7)));
    if (c.enter === "rise") g.position.y += mix(-2.6, 0, k);
    if (c.enter === "slide") g.position.x += mix(5, 0, k);
    if (c.enter === "pop" || c.enter === "slide") g.rotation.z = (1 - k) * -.3;
  };
  /** Colour over the whole picture: white for a flash, any colour for a wash behind a key word. */
  world.flash = ({ at = 0, color: c = "#ffffff", for: length = .25, strength = .9 } = {}) => { flashes.push({ at, length, strength, c: color(c) }); };

  // ---- Camera
  const pose = () => ({ target: V(), yaw: 0, pitch: 0, dist: 5, fov: 30, roll: 0, shift: [0, 0], focus: 5 });
  const box = new THREE.Box3(), point = V();
  // Where the subject may sit: clear of platform buttons, and of captions when they are shown.
  const s = format.safe, cap = input.captions ?? (o.captions === false ? null : tall ? { x: .06, y: .66, w: .88, h: .13 } : { x: .1, y: .8, w: .8, h: .13 });
  const region = { l: s.left / W + .02, r: 1 - Math.max(s.right, s.left) / W - .02, t: s.top / H, b: 1 - s.bottom / H };
  if (cap) { if (cap.y > .5) region.b = Math.min(region.b, cap.y - .01); else if (cap.y + cap.h < .45) region.t = Math.max(region.t, cap.y + cap.h + .01); }
  world.region = region;
  const above = cap && cap.y + cap.h < .45, tops = new WeakMap();
  /**
   * How high a person reaches during a shot, in shares of their height: a jump, or hands over the head. It is measured once for the whole
   * shot, so that captions above stay clear without the camera moving for it. The camera waits at one place meanwhile, because eyes
   * follow it, and a frame must not depend on the frame drawn before.
   */
  const topOf = (who, x) => {
    const known = tops.get(x) ?? new Map(); tops.set(x, known);
    if (known.has(who)) return known.get(who);
    const i = shots.indexOf(x), from = Math.max(0, x.at), end = Math.min(duration, (shots[i + 1]?.at ?? duration) + .3), n = Math.max(2, Math.ceil((end - from) * 15)), was = camera.position.clone(); let top = 0;
    camera.position.set(0, 1.5, 7);
    for (let k = 0; k <= n; k++) {
      const u = from + (end - from) * k / n; who.update(u);
      const [, right, left] = who.tracked(), feet = who.placeAt(u).y, h = who.height;
      // Hair stands above the head's box, and fingers above the wrist.
      top = Math.max(top, (Math.max(...who.headBox().map((p) => p.y)) - feet) / h + .08, (Math.max(right.y, left.y) - feet) / h + .06);
    }
    camera.position.copy(was); known.set(who, top);
    return top;
  };
  /** The camera for one shot at time t: far enough away that the subject fills the clear part of the picture. */
  const frameShot = (x, t) => {
    const c = pose(), on = [x.on ?? people[0] ?? places[0]?.center ?? V()].flat(), size = SIZES[x.size] ?? SIZES.medium;
    c.fov = x.fov ?? (x.size === "fill" ? 26 : tall ? 34 : 26); c.yaw = (x.yaw ?? 0) * Math.PI / 180; c.pitch = (x.pitch ?? 6) * Math.PI / 180; c.roll = (x.roll ?? 0) * Math.PI / 180;
    const first = on[0], place = first?.place ?? first?.home;
    box.makeEmpty(); let raised = false;
    for (const it of on) {
      if (it instanceof Person) { const top = above ? Math.max(size.to, topOf(it, x)) : size.to; raised ||= top > size.to + .03; const p = it.placeAt(Math.max(0, t - .12), point), k = it.height, side = on.length > 1 ? Math.min(size.side, .24) : size.side; box.expandByPoint(V(p.x - side * k, p.y + size.from * k, p.z)); box.expandByPoint(V(p.x + side * k, p.y + top * k, p.z)); }
      else if (it.isVector3) { const r = x.radius ?? 1; box.expandByPoint(V(it.x - r, it.y - r, it.z)); box.expandByPoint(V(it.x + r, it.y + r, it.z)); }
      else if (Array.isArray(it.corners)) { it.group.updateWorldMatrix(true, false); for (const k of it.corners) box.expandByPoint(it.group.localToWorld(k.clone())); }
      else { it.updateWorldMatrix?.(true, true); box.expandByObject(it.group ?? it); }
    }
    if (place?.face) c.yaw += place.face;
    if (first?.group && first.corners) c.yaw += first.group.getWorldDirection(point) && Math.atan2(point.x, point.z) - (place?.face ?? 0);
    box.getCenter(c.target); box.getSize(point);
    // The width as seen from the side the camera is on.
    const across = Math.abs(point.x * Math.cos(c.yaw)) + Math.abs(point.z * Math.sin(c.yaw)), high = point.y, k = 2 * Math.tan(c.fov * Math.PI / 360), a = W / H;
    if (x.size === "fill") { c.dist = Math.min(high / k, across / (k * a)) * (x.zoom ?? .985); c.shift = [0, 0]; }
    else {
      const r = x.size === "wide" ? { l: .04, r: .96, t: Math.min(region.t, .1), b: Math.max(region.b, .8) } : { ...region, b: x.size === "full" ? Math.max(region.b, tall ? .86 : .77) : region.b }, air = raised ? size.air : x.air ?? size.air;
      if (x.edge !== undefined) { r.l = x.edge; r.r = 1 - x.edge; }
      c.dist = Math.max(high * air / (k * (r.b - r.t)), across * air / (k * a * (r.r - r.l))) + Math.abs(point.z) * .5;
      // In a tall picture only the face has to stay clear of buttons and captions. Shoulders may run to the edges and the body out of
      // the bottom, or everybody would be small.
      if (tall && x.size !== "wide" && on.every((it) => it instanceof Person)) { r.l = .03; r.r = .97; if (x.size !== "full") { r.b = Math.max(r.b, x.size === "close" ? .8 : .94); if (cap && cap.y > .5) r.b = Math.min(r.b, r.t + (cap.y - .015 - r.t) * (size.to - size.from) / (size.to - CHIN)); } c.dist = Math.max(high * air / (k * (r.b - r.t)), across * (on.length > 1 ? .94 : .8) / (k * a * (r.r - r.l))) + Math.abs(point.z) * .5; }
      const p = x.place ?? [(r.l + r.r) / 2, (r.t + r.b) / 2];
      c.shift = [(p[0] - .5) * 2, (.5 - p[1]) * 2];
      c.dist *= x.zoom ?? 1;
    }
    c.focus = c.dist + .3 + Math.abs(point.z) * .5;
    return c;
  };
  const blend = (a, b, k) => {
    const c = pose(); c.target.lerpVectors(a.target, b.target, k);
    let d = (b.yaw - a.yaw) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2;
    c.yaw = a.yaw + d * k; c.pitch = mix(a.pitch, b.pitch, k); c.dist = Math.exp(mix(Math.log(a.dist), Math.log(b.dist), k)); c.focus = Math.max(.1, mix(a.focus, b.focus, k));
    c.fov = mix(a.fov, b.fov, k); c.roll = mix(a.roll, b.roll, k); c.shift = [mix(a.shift[0], b.shift[0], k), mix(a.shift[1], b.shift[1], k)];
    return c;
  };
  /** Seconds after which a picture that has not changed gets another view by itself. A shot with `steady: true` is left alone. */
  const LONGEST = 1.9;
  let shots = [{ at: 0 }];
  /** The shot that is on at time t. */
  world.shotAt = (t) => shots.findLast((x) => x.at <= t) ?? shots[0];
  /**
   * The camera script. Each shot: { at, on, size: close|medium|full|wide|fill, yaw, pitch, move: cut|ease|whip|pull, for, drift: push|pull|orbit|none, place: [x, y], edge }.
   * `on` is a person, card, object or a list of them. "fill" makes a card fill the whole picture, to start inside it.
   * `edge` lets a card reach that close to both sides, past the space kept for an app's buttons; keep its words clear of them with the card's `aside`.
   */
  world.shots = (list) => {
    const given = list.map((x) => ({ move: "cut", ...x })).sort((a, b) => a.at - b.at);
    shots = given.flatMap((x, i) => {
      const from = Math.max(0, x.at) + (x.move === "pull" ? x.for ?? LENGTH.pull : 0), end = Math.min(duration, given[i + 1]?.at ?? duration), n = Math.ceil((end - from) / LONGEST - .15), step = (end - from) / n;
      if (n < 2 || x.steady || x.size === "fill") return [x];
      // The same moment from another side: closer on the one who matters, then back.
      const all = [x.on ?? people[0]].flat(), who = all[0] instanceof Person ? all[0] : undefined, near = { ...x, on: who ?? x.on, size: x.seated ? "medium" : { wide: "full", full: "medium", medium: "close", close: "medium" }[x.size ?? "medium"], ...(!x.seated && !tall && (x.size ?? "medium") === "medium" && { zoom: 1.28 }), ...(x.seated && { zoom: x.size === "medium" ? (tall ? 1 : .8) : 1.1 }), yaw: (x.yaw ?? 0) * -.55 + ((x.yaw ?? 0) ? 0 : 14), ...(x.place && { place: [1 - x.place[0], x.place[1]] }), ...(who ? who !== x.on && { radius: undefined, air: undefined } : { zoom: (x.zoom ?? 1) * (x.edge === undefined ? .74 : 1), yaw: -(x.yaw ?? 0) - 22, pitch: (x.pitch ?? 6) + 9 }) };
      return Array.from({ length: n }, (_, k) => k ? { ...(k % 2 ? near : { ...x, yaw: (x.yaw ?? 0) * .7 }), at: from + k * step, move: "cut", for: undefined } : x);
    });
  };
  /** A shot for somebody who has fallen on their back at time `at`: the camera rises and looks down at the face. */
  world.over = (who, at, more = {}) => {
    const p = who.placeAt(at, V()), a = who.face + (who.place?.face ?? 0), h = who.height, back = h * .62;
    return { at: at + .72, on: V(p.x - Math.sin(a) * back, p.y + .15, p.z - Math.cos(a) * back), radius: h * .4, size: "medium", yaw: 28, pitch: 46, move: "ease", for: .55, ...more };
  };
  const LENGTH = { cut: 0, ease: .9, whip: .5, pull: 1.6 };
  const held = (i, t) => {
    const x = shots[i], end = shots[i + 1]?.at ?? duration, c = frameShot(x, t), u = clamp((t - x.at) / Math.max(1, end - x.at), 0, 1.4), amount = x.amount ?? 1;
    if (x.size === "fill") { c.dist *= 1 - .045 * u; return c; }
    const drift = x.drift ?? "push";
    // A push ends on the framing asked for, so that it never pushes a face under the captions.
    if (drift === "push") c.dist *= 1 + .075 * (1 - Math.min(1, u)) * amount; else if (drift === "pull") c.dist *= 1 + .12 * u * amount;
    if (drift === "orbit") c.yaw += (u - .5) * .42 * amount; else if (drift !== "none") c.yaw += (u - .5) * .05 * amount;
    if (drift !== "none") { c.yaw += noise(t * .35, 1) * .008; c.pitch += noise(t * .3, 2) * .006; c.roll += noise(t * .25, 3) * .004; }
    return c;
  };
  const cameraAt = (t) => {
    let i = 0; while (shots[i + 1] && t >= shots[i + 1].at) i++;
    const x = shots[i], length = x.for ?? LENGTH[x.move], u = length ? (t - x.at) / length : 1, now = held(i, t);
    // A whip is a pan so fast that the cut inside it cannot be seen. It starts before its time and lands after it.
    const next = shots[i + 1], turn = (k, side) => { const c = side.c; c.yaw += k * side.d; c.shift = [c.shift[0], c.shift[1]]; return c; };
    if (next?.move === "whip") { const n = next.for ?? LENGTH.whip, k = clamp(1 - (next.at - t) / (n * .4)); if (k > 0) { now.pan = -(next.way ?? 1) * k * k * k * .95; } }
    if (i && x.move === "whip" && u < 1) { const k = clamp((t - x.at) / (length * .6 + .12)); now.pan = (x.way ?? 1) * (Math.pow(1 - k, 3.2) * .95 - Math.sin(k * Math.PI) * (1 - k) * .05); }
    else if (i && u < 1) return blend(held(i - 1, t), now, x.move === "pull" ? ease.pull(clamp(u)) : ease.inOut(clamp(u)));
    return now;
  };
  const right = V(), up = V(), back = V();
  const aim = (t) => {
    const c = cameraAt(t), k = Math.tan(c.fov * Math.PI / 360) * c.dist;
    back.set(Math.sin(c.yaw) * Math.cos(c.pitch), Math.sin(c.pitch), Math.cos(c.yaw) * Math.cos(c.pitch)); right.set(Math.cos(c.yaw), 0, -Math.sin(c.yaw)); up.crossVectors(back, right);
    const move = right.clone().multiplyScalar(-c.shift[0] * k * camera.aspect).addScaledVector(up, -c.shift[1] * k);
    camera.position.copy(c.target).addScaledVector(back, c.dist).add(move);
    camera.position.y = Math.max(o.lowest ?? .12, camera.position.y);
    camera.up.set(0, 1, 0); camera.lookAt(c.target.clone().add(move));
    if (c.pan) camera.rotateOnWorldAxis(V(0, 1, 0), c.pan);
    camera.rotateZ(c.roll);
    if (camera.fov !== c.fov) { camera.fov = c.fov; camera.updateProjectionMatrix(); }
    camera.updateMatrixWorld(); inv.copy(camera.projectionMatrix).invert();
    finish.uniforms.focus.value = c.focus;
    return c;
  };
  world.cameraAt = cameraAt;

  // ---- Time
  const pose3d = (t) => { for (const f of ticks) f(t); const c = aim(t); for (const p of people) p.update(t); for (const f of late) f(t); return c; };
  const tracked = (c) => {
    const out = []; for (const p of people) for (const q of p.tracked()) out.push(q.project(camera));
    // Still points at the subject and beside it, for the camera's own movement.
    for (const k of [-1, 0, 1]) out.push(c.still[k + 1].clone().project(camera));
    return out;
  };
  const shutter = .5 / format.fps;
  const lit = V();
  world.draw = (t) => {
    const a = pose3d(Math.max(0, t - shutter / 2)); const ref = V().copy(a.target), side = right.clone();
    const still = [-1, 0, 1].map((k) => ref.clone().addScaledVector(side, k * a.dist * .2));
    const p0 = tracked({ still }), b = pose3d(t + shutter / 2), p1 = tracked({ still });
    let reach = 0; const cam = new THREE.Vector2();
    p0.forEach((p, i) => { const q = p1[i]; if (p.z > 1 || q.z > 1 || Math.max(Math.abs(p.x), Math.abs(p.y)) > 1.6) return; const d = Math.hypot((q.x - p.x) * w / 2, (q.y - p.y) * h / 2); reach = Math.max(reach, d); });
    const mid = p0.length - 2; if (Math.abs(p0[mid].z) < 1 && Math.abs(p1[mid].z) < 1) cam.set((p1[mid].x - p0[mid].x) / 2, (p1[mid].y - p0[mid].y) / 2);
    const most = 16, n = reach < 2.5 ? 1 : Math.min(most, Math.max(5, Math.ceil(reach / (3.5 * Math.max(ratio, .5))))), left = Math.hypot(cam.x * w, cam.y * h) / n;
    finish.uniforms.smear.value.copy(cam).multiplyScalar(left > 2 ? 1 / n : 0);
    renderer.setRenderTarget(sum); renderer.clear();
    add.uniforms.weight.value = 1 / n;
    const blurred = n > 1, to = blurred ? thinPic : pic, from = blurred ? thinDepth : depthTexture;
    add.uniforms.pic.value = to.texture; for (const m of [add, occlude, finish]) m.uniforms.depth.value = from; occlude.uniforms.steps.value = blurred ? 5 : 14; add.uniforms.taps.value = blurred ? 2 : 4;
    for (let i = 0; i < n; i++) {
      const c = pose3d(n === 1 ? t : Math.max(0, t + shutter * ((i + .5) / n - .5)));
      if (!i) {
        const near = places.reduce((m, p) => !m || p.center.distanceTo(c.target) < m.center.distanceTo(c.target) ? p : m, undefined);
        useLook(near?.look ?? look, near?.fog); lit.copy(near?.center ?? V()); lightFor(lit, near?.radius ?? 7, near?.face ?? 0);
        for (const p of places) p.group.visible = places.length < 2 || p === near || p.center.distanceTo(camera.position) < 60;
        renderer.shadowMap.needsUpdate = true;
      }
      // A different part of the pixel each time.
      if (blurred) camera.setViewOffset(w, h, (i * .618034 + .5) % 1 - .5, (i * .381966 * 1.7 + .5) % 1 - .5, w, h);
      occlude.uniforms.turnBy.value = i * .618034 % 1;
      renderer.setRenderTarget(to); renderer.clear(); renderer.render(scene, camera);
      if (blurred) camera.clearViewOffset();
      run(occlude, occ); run(add, sum, false);
    }
    run(bright, glow);
    const wash = finish.uniforms.wash.value.set(0, 0, 0, 0);
    for (const f of flashes) { const u = (t - f.at) / f.length; if (u >= 0 && u < 1) { const k = f.strength * Math.pow(1 - u, 1.6); wash.set(f.c.r, f.c.g, f.c.b, Math.max(k, wash.w)); } }
    run(finish, null);
  };
  /** Who talks when: matches lines of a script to the words heard while the scene is up, or spreads them out when there is no speech. */
  world.lines = (list) => {
    const plain = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""), words = list.flatMap((l, i) => String(l.text ?? "").split(/\s+/).filter(Boolean).map((text) => ({ text, line: i })));
    let j = 0;
    const heard = lines.length > 0;
    for (const x of words) { for (let k = j; k < Math.min(lines.length, j + 6); k++) if (plain(lines[k].text) === plain(x.text)) { x.start = lines[k].start; x.end = lines[k].end; j = k + 1; break; } }
    if (!words.some((x) => x.start !== undefined)) { const each = Math.min(.36, Math.max(.12, (duration - .7) / Math.max(1, words.length + list.length))); let t = .35; words.forEach((x, i) => { if (i && words[i - 1].line !== x.line) t += each; x.start = t; x.end = t + each * .86; t += each; }); }
    // Words the transcript wrote differently sit between their neighbours.
    words.forEach((x, i) => { if (x.start !== undefined) return; const a = words.slice(0, i).findLast((y) => y.end !== undefined), b = words.slice(i).find((y) => y.start !== undefined); x.start = a ? a.end : Math.max(0, (b?.start ?? .4) - .3); x.end = Math.max(x.start + .12, Math.min(x.start + .3, b?.start ?? duration)); });
    return list.map((l, i) => { const own = words.filter((x) => x.line === i); return { ...l, heard, words: own, start: own[0]?.start ?? 0, end: own.at(-1)?.end ?? 0 }; });
  };
  world.speech = lines;
  /** 0 to 1 with a little overshoot, u seconds after something appears. */
  world.pop = (u, length = .5) => ease.spring(clamp(u / length));
  /** For checks: what is on screen at t, in fractions of the picture. */
  world.report = (t) => {
    pose3d(t);
    const at = (p) => { const q = p.clone().project(camera); return { x: (q.x + 1) / 2, y: (1 - q.y) / 2, z: q.z }; };
    const rect = (ps) => { const q = ps.map(at); return { l: Math.min(...q.map((p) => p.x)), r: Math.max(...q.map((p) => p.x)), t: Math.min(...q.map((p) => p.y)), b: Math.max(...q.map((p) => p.y)), behind: q.some((p) => p.z > 1) }; };
    return { heads: people.filter((p) => !p.extra).map((p) => rect(p.headBox())), cards: cards.filter((c) => c.group.visible && c.text).map((c) => { const r = rect(c.corners.map((k) => c.group.localToWorld(k.clone()))); return { ...r, text: c.text, letter: c.letter * (r.r - r.l) }; }) };
  };
  Object.defineProperty(window, "stageReport", { value: world.report, configurable: true });
  if (o.set !== undefined) world.set(o.set, { ...o.setOptions });
  useLook(look); lightFor(V(), 7);
  return world;
}
