// Blocky people: their build, looks, actions, eyes and speech. An actor's state is worked out from the time alone.
import * as THREE from "three";
import { RoundedBoxGeometry } from "./vendor/geometries/RoundedBoxGeometry.js";
import { V, clamp, ease, mix, noise, random, smooth } from "./math.js";
import { drawFace, FEELINGS } from "./face.js";
import { compact, dress, skinned } from "./looks.js";
import { PROPS } from "./props.js";

const { PI, sin, cos, abs, max, min, atan2, acos, hypot, floor } = Math;
const boxes = new Map();
export const block = (w, h, d, r = .03, s = 3) => { const k = [w, h, d, r, s].map((n) => n.toFixed(4)).join(); let g = boxes.get(k); if (!g) boxes.set(k, g = r ? new RoundedBoxGeometry(w, h, d, s, Math.min(r, w / 2.01, h / 2.01, d / 2.01)) : new THREE.BoxGeometry(w, h, d)); return g; };

/**
 * Arm angles that bring the hand to `d`, seen from the shoulder: x away from the body, y up, z forward. `twist` swings the elbow.
 * a and b are the lengths of the upper and lower arm.
 */
export function solveLimb(d, a, b, twist = 0) {
  const r = clamp(hypot(d.x, d.y, d.z), abs(a - b) + .02, a + b - .002), bend = acos(clamp((r * r - a * a - b * b) / (2 * a * b), -1, 1));
  const k = r / Math.max(1e-6, hypot(d.x, d.y, d.z)), hy = -(a + b * cos(bend)), hz = b * sin(bend), x1 = -sin(twist) * hz, z1 = cos(twist) * hz, R = hypot(x1, hy);
  let o = -atan2(hy, x1) - acos(clamp(d.x * k / R, -1, 1));
  const y2 = x1 * sin(o) + hy * cos(o); let f = atan2(d.z, -d.y) - atan2(z1, -y2);
  if (f > PI) f -= 2 * PI; if (f < -PI) f += 2 * PI;
  return { f, o, t: twist, b: bend };
}
const leg = (z, down, L) => { const a = L * .49, b = L * .51, r = clamp(hypot(z, down), .1, L * .9995), k = acos(clamp((r * r - a * a - b * b) / (2 * a * b), -1, 1)); return { f: atan2(z, down) + atan2(b * sin(k), a + b * cos(k)), b: k }; };
const arm = (side, a) => ({ [`${side}f`]: a.f, [`${side}o`]: a.o, [`${side}t`]: a.t ?? 0, [`${side}b`]: a.b });
const R = (f, o, b, t = 0) => arm("R", { f, o, b, t }), L = (f, o, b, t = 0) => arm("L", { f, o, b, t });

/**
 * What an actor can do. Each is fn(u, c): u seconds since it began, c.len its length, c.o the options, c.p the person.
 * It returns only the joints it uses, so a wave can happen during a walk. Angles in radians: f forward, o out, t twist inward, b bend;
 * R and L arms, r and l legs. lean, bend: hips and chest forward. y: hips up. hop: whole body up. pitch: whole body tips about the feet.
 */
export const ACTIONS = {
  wave: (u) => ({ ...R(.3, 1.9 + .06 * sin(u * 11), 1.25 + .4 * sin(u * 11), -Math.PI / 2), side: .07, roll: .1 }),
  point: (u, c) => {
    const to = c.p.toBody(c.p.spot(c.o.target ?? "ahead", c.t), c.t), s = to.x > 0 ? "L" : "R", d = c.p.dims, from = V(s === "L" ? d.shoulderX : -d.shoulderX, d.shoulderY, 0), v = to.clone().sub(from).normalize().multiplyScalar(d.arm * .97);
    const poke = .05 * Math.exp(-((u - .32) ** 2) / .004); if (s === "R") v.x *= -1;
    return { ...arm(s, solveLimb(v, d.arm * .48, d.arm * .52, .2)), turn: clamp(atan2(to.x, to.z), -.5, .5) * .4, bend: .06 + poke, ...(s === "R" ? { Lo: .2, Lb: .4 } : { Ro: .2, Rb: .4 }) };
  },
  /** An open hand towards something beside the actor. */
  present: (u, c) => { const s = c.o.side ?? (c.o.target ? c.p.toBody(c.p.spot(c.o.target, c.t), c.t).x > 0 ? "L" : "R" : "L"), a = { f: .55, o: 1.12, b: .42, t: -.7 }; return { ...arm(s, a), side: s === "L" ? -.07 : .07, bend: .03, y: -.01 }; },
  think: (u, c) => { const d = c.p.dims, tap = .012 * max(0, sin(u * 5)); return { ...arm("R", solveLimb(V(-(d.shoulderX - .05), d.chin - d.shoulderY + tap, d.headD * .5 + .05), d.arm * .48, d.arm * .52, .35)), ...arm("L", solveLimb(V(-(d.shoulderX + .07), -.34, .22), d.arm * .48, d.arm * .52, .3)), nod: -.12 + .05 * sin(u * 1.3), roll: .13, twist: .08, bend: .05 }; },
  shrug: (u) => { const k = smooth(u / .25); return { ...R(.35, .5 * k, 1.55, -1.15), ...L(.35, .5 * k, 1.55, -1.15), up: .05 * k, roll: .16, nod: -.04, bend: -.05 }; },
  facepalm: (u, c) => { const d = c.p.dims; return { ...arm("R", solveLimb(V(-(d.shoulderX - .02), d.chin - d.shoulderY + .2, d.headD * .5 + .06), d.arm * .48, d.arm * .52, .25)), nod: .42 + .02 * sin(u * 9), bend: .16, Lo: .14, Lb: .1 }; },
  celebrate: (u, c) => {
    const T = .62, k = (u / T) % 1, up = k < .7 ? sin(k / .7 * PI) : 0, land = k >= .7 ? sin((k - .7) / .3 * PI) : 0, pump = .22 * sin(u / T * 4 * PI);
    return { hop: .3 * up * (c.o.energy ?? 1), sq: 1 - .09 * land + .04 * up, ...R(.15, 2.72 + pump * .5, .35 + pump, .6), ...L(.15, 2.72 - pump * .5, .35 - pump, .6), ...tuck(up * .55 + land * .5, c.p), nod: -.2 * up, side: .06 * sin(u / T * PI) };
  },
  jump: (u, c) => {
    const w = .2, T = .5, k = (u - w) / T, up = k > 0 && k < 1 ? 4 * k * (1 - k) : 0, low = k <= 0 ? smooth(u / w) : k >= 1 ? smooth((k - 1) / .12) * Math.exp(-(k - 1) * 5) * cos((k - 1) * 7) : 0, h = c.o.height ?? .55;
    return { hop: h * up, sq: 1 + .07 * up - .1 * low, ...tuck(low * .9 + up * .6, c.p), bend: .3 * low, ...R(-.6 * low + 1.2 * up, .3 + 1.3 * up, .3), ...L(-.6 * low + 1.2 * up, .3 + 1.3 * up, .3) };
  },
  /** Tips over backwards, lands with a bounce and stays down. */
  fall: (u, c) => { const k = clamp(u / .62), fwd = c.o.forward ? 1 : -1, g = k * k * k, b = u > .62 ? Math.exp(-(u - .62) * 7) * abs(sin((u - .62) * 13)) * .12 : 0, flail = sin(u * 22) * (1 - k) * .5; return { pitch: fwd * (PI / 2 * g - b), hop: c.p.dims.torsoD * .5 * g, slide: fwd * -.2 * g, ...R(.4 + 1.1 * g + flail, 1.1 * k + .3 * g, .3), ...L(.4 + 1.1 * g - flail, 1.1 * k + .3 * g, .3), lf: .55 * (1 - g) + .12, lb: .45, rf: .1 + .3 * g, rb: .2, nod: -.3 * (1 - g) }; },
  type: (u, c) => { const d = c.p.dims, h = c.o.height ?? .02, hand = (s) => { const k = u * 9 + (s === "L" ? 1.7 : 0), hit = max(0, sin(k)) * (noise(u * 2.2, s === "L" ? 4 : 5) > -.55 ? 1 : 0); return arm(s, solveLimb(V(-.1 + .05 * noise(u * 5, s === "L" ? 8 : 9), -.27 + h + .035 * hit, .37), d.arm * .48, d.arm * .52, -.12)); }; return { ...hand("L"), ...hand("R"), bend: .13 + .02 * noise(u * 1.5, 3), nod: .06 }; },
  sit: (u, c) => { const d = c.p.dims, h = c.o.height ?? .46; return { y: h + d.legW * .5 - d.leg, slide: -.02, lf: 1.5, rf: 1.5, lb: 1.42, rb: 1.42, lo: .08, ro: .08, Ro: .14, Lo: .14, Rf: .42, Lf: .42, Rb: .72, Lb: .72 }; },
  hold: (u, c) => arm(c.o.side ?? "R", { f: .5, o: .1, b: 1.5, t: .25 }),
  /** Both hands lift something above the head. */
  lift: () => ({ ...R(.25, 2.75, .25, .4), ...L(.25, 2.75, .25, .4), bend: -.04 }),
  clap: (u) => { const k = .5 + .5 * cos(u * 17); return { ...R(.95, .02 + .16 * k, 1.25, .62 - .4 * k), ...L(.95, .02 + .16 * k, 1.25, .62 - .4 * k), bend: .04 }; },
  nod: (u) => ({ nod: .06 + .24 * max(0, sin(u * 9)) }),
  shake: (u) => ({ look: .42 * sin(u * 9.5) * Math.exp(-u * .35), nod: .06 }),
  slump: (u) => ({ bend: .34, nod: .5, y: -.015 + .01 * sin(u * 1.4), ...R(.25, .04, .12), ...L(.25, .04, .12) }),
  scared: (u) => { const q = sin(u * 43) * .02; return { ...R(1.1, .42, 2 + q, .5), ...L(1.1, .42, 2 - q, .5), bend: -.14, lean: -.05, nod: .05 + q, y: -.05, lf: .25, lb: .4, rf: .2, rb: .4, side: q }; },
  dance: (u) => { const b = u * 2 * PI / 1.0, k = sin(b), j = abs(sin(b)); return { y: -.07 * j, side: .13 * k, twist: .3 * k, tilt: -.06 * k, ...R(.5 + .5 * k, .5, 1.6, .3), ...L(.5 - .5 * k, .5, 1.6, .3), lf: .32 * j, lb: .6 * j, rf: .32 * j, rb: .6 * j, roll: -.14 * k }; },
  /** Hands that go with speech. The words decide when. */
  talk: (u, c) => c.p.gestures(c.t, c.o.words, c.o.energy ?? 1),
};
const tuck = (k, p) => { const y = -p.dims.leg * .16 * k, l = leg(.04 * k, p.dims.leg + y, p.dims.leg); return { y, lf: l.f, lb: l.b, rf: l.f, rb: l.b }; };
const HANDS = [{ ...R(.75, .32, 1.45, -.45) }, { ...R(.62, .42, 1.35, -.7), ...L(.62, .42, 1.35, -.7) }, { ...L(.8, .3, 1.4, -.4) }, { ...R(.95, .5, 1.95, .15) }, { ...R(.45, .3, 1.1, .3), ...L(.7, .4, 1.5, -.5) }, { ...R(.7, .2, 1.3, .55), ...L(.7, .2, 1.3, .55) }];
/** How much later each part follows the hips: this overlap is what stops limbs from looking stiff. */
const LAG = { nod: .07, look: .05, roll: .09, bend: .03, side: .03, turn: .03, Rf: .05, Lf: .05, Ro: .05, Lo: .05, Rt: .06, Lt: .06, Rb: .1, Lb: .1 };
const LAGS = [...new Set([0, ...Object.values(LAG)])];
const REST = { x: 0, y: 0, z: 0, up: 0, slide: 0, hop: 0, sq: 1, pitch: 0, lean: 0, tilt: 0, twist: 0, bend: 0, side: 0, turn: 0, nod: 0, look: 0, roll: 0, ...R(.02, .1, .16), ...L(.02, .1, .16), lf: 0, lo: .03, lb: 0, rf: 0, ro: .03, rb: 0 };
const JOINTS = Object.keys(REST);
/** The face that goes with an action, unless feel() says otherwise. */
const MOOD = { celebrate: "happy", wave: "happy", think: "thinking", fall: "shocked", facepalm: "annoyed", slump: "sad", shrug: "unsure", scared: "scared", dance: "happy", clap: "happy" };
const WALK = { cycle: 1.12, duty: .6, lift: .11, arm: .5, bend: .3, lean: .05, bob: 0 }, RUN = { cycle: 2.15, duty: .36, lift: .3, arm: 1.05, bend: 1.55, lean: .24, bob: .07 };

let made = 0;
export class Person {
  /**
   * look: a name from CAST or { skin colour, hair, hairColor, outfit, shirt, pants, shoes, ... } (see looks.js), or { skinFile } for a Minecraft-format skin.
   * where: { at: [x, y, z], face: radians, 0 looks at the camera, size, extra } extra actors are background and are not checked for framing.
   */
  constructor(world, look, { at = [0, 0, 0], face = 0, size = 1, place, extra = false } = {}) {
    Object.assign(this, { world, place, extra, size, seed: ++made * 17 + world.seed, base: V(...at), face, acts: [], moves: [], turns: [], looks: [], feelings: [], spoken: [], held: [] });
    this.given = look; this.height = 1.8 * size;
    this.group = new THREE.Group(); (place?.group ?? world.scene).add(this.group); this.group.updateWorldMatrix(true, false);
  }
  async load() {
    this.look_ = typeof this.given === "object" && this.given.skinFile ? await skinned(this, this.given.skinFile, this.given) : dress(this, this.given);
    this.shadow = new THREE.Mesh(new THREE.PlaneGeometry(1.25, 1.05), new THREE.MeshBasicMaterial({ map: blob(), transparent: true, depthWrite: false, opacity: .5, color: 0 })); this.shadow.rotation.x = -PI / 2; this.shadow.position.y = .012; this.shadow.renderOrder = 1;
    this.group.add(this.shadow);
  }

  // ---- The script. Times are seconds from the start of the scene.
  /** One of ACTIONS, or your own fn(u, c). It blends in and out over what the actor does otherwise. */
  act(what, { at = 0, for: length = Infinity, in: a = .34, out = .32, ...o } = {}) {
    const fn = typeof what === "function" ? what : ACTIONS[what];
    if (!fn) throw new Error(`There is no action "${what}". Available: ${[...Object.keys(ACTIONS), "walk", "run"].join(", ")}.`);
    this.acts.push({ fn, name: what, at, end: at + length, in: what === "fall" ? .08 : a, out, o, len: length });
    if (MOOD[what]) this.feelings.push({ at, end: at + length, name: MOOD[what], soft: true });
    this.acts.sort((x, y) => x.at - y.at);
    return this;
  }
  /** Walks to [x, y, z] in its place. Feet stay where they step. Then it turns to `face`. */
  walk(to, { at = 0, for: length, run = false, face = 0 } = {}) {
    const last = this.moves.at(-1), from = last ? last.to : this.base.clone(), end = V(...to), dist = from.distanceTo(end), gait = run ? RUN : WALK;
    length ??= dist / ((run ? 4.4 : 1.75) * this.size);
    this.moves.push({ at, end: at + length, len: length, from, to: end, dist, gait, way: atan2(end.x - from.x, end.z - from.z) });
    this.turns.push({ at: at - .08, for: .3, yaw: this.moves.at(-1).way }, { at: at + length - .12, for: .5, yaw: face });
    return this;
  }
  run(to, o) { return this.walk(to, { ...o, run: true }); }
  /** Turns the body to an angle, or towards a person, object or point. */
  turn(to, { at = 0, for: length = .5 } = {}) { this.turns.push({ at, for: length, yaw: typeof to === "number" ? to : undefined, to }); this.turns.sort((a, b) => a.at - b.at); return this; }
  /** Where the eyes and head go: "camera", "ahead", a person, a card, an object or a point. Eyes move first, the head follows. */
  look(target, { at = 0 } = {}) { this.looks.push({ at, target }); this.looks.sort((a, b) => a.at - b.at); return this; }
  feel(name, { at = 0, for: length = Infinity } = {}) { if (!FEELINGS[name]) throw new Error(`There is no feeling "${name}". Available: ${Object.keys(FEELINGS).join(", ")}.`); this.feelings.push({ at, end: at + length, name }); return this; }
  /** Speaks words [{ text, start, end }]: mouth, head and hands follow them. */
  say(words, { gestures = true, energy = 1 } = {}) {
    if (!words?.length) return this;
    const list = words.map((w) => ({ ...w, beats: max(1, (w.text.toLowerCase().replace(/e\b/, "").match(/[aeiouy]+/g) ?? [1]).length) }));
    // Hands move on the words that carry weight, not on all of them.
    let last = -9; for (const w of list) { w.beat = w.start - last > .85 && w.text.length > 3 || w.start - last > 1.7; if (w.beat) last = w.start; }
    list[0].beat = true;
    this.spoken.push(...list);
    if (gestures) this.act("talk", { at: max(0, list[0].start - .15), for: list.at(-1).end - list[0].start + .5, words: list, energy });
    return this;
  }
  /** Puts a prop in a hand. */
  hold(name, { side = "R", at = 0, until = Infinity, size = 1, pose = true } = {}) {
    const g = new THREE.Group(), it = typeof name === "string" ? PROPS[name] && compact(PROPS[name](this.world, {})) : name;
    if (!it) throw new Error(`There is no prop "${name}". Available: ${Object.keys(PROPS).join(", ")}.`);
    g.add(it); g.rotation.x = PI / 2; g.scale.setScalar(size); g.position.set(0, -.05, .06); this.bones[side].hand.add(g); this.held.push({ g, at, until });
    if (pose) this.act("hold", { at, for: until - at, side });
    return g;
  }

  // ---- Where things are
  spot(target, t) {
    if (target === "camera") return this.world.camera.position.clone();
    if (target === "ahead" || target === undefined) return this.group.parent.localToWorld(this.where(t).add(V(sin(this.yawAt(t)) * 6, 1.4 * this.size, cos(this.yawAt(t)) * 6)));
    if (target instanceof Person) return target.placeAt(t).add(V(0, target.height * .8, 0));
    if (Array.isArray(target)) return this.group.parent.localToWorld(V(...target));
    if (target.isVector3) return target.clone();
    const g = target.group ?? target; g.updateWorldMatrix(true, false); return g.getWorldPosition(V());
  }
  where(t) {
    let p = this.base; for (const m of this.moves) { if (t < m.at) break; p = m.from.clone().lerp(m.to, travel((t - m.at) / m.len)); }
    return p.clone();
  }
  placeAt(t, out = V()) { return this.group.parent.localToWorld(out.copy(this.where(t))); }
  yawAt(t) {
    let y = this.face;
    for (const e of this.turns) { if (t < e.at) break; let to = e.yaw; if (to === undefined) { const q = this.group.parent.worldToLocal(this.spot(e.to, t)), p = this.where(t); to = atan2(q.x - p.x, q.z - p.z); } let d = (to - y) % (2 * PI); if (d > PI) d -= 2 * PI; if (d < -PI) d += 2 * PI; y += d * ease.spring(clamp((t - e.at) / e.for)); }
    return y;
  }
  /** A world point as the body sees it: x to its left, y up from its feet, z ahead. */
  toBody(p, t) { return this.group.parent.worldToLocal(p.clone()).sub(this.where(t)).applyAxisAngle(V(0, 1, 0), -this.yawAt(t)).divideScalar(this.size); }

  // ---- The state at t
  gestures(t, words, energy) {
    const beats = words.filter((w) => w.beat); let out = {}, i = -1; while (beats[i + 1] && beats[i + 1].start - .16 <= t) i++;
    const pose = (k) => { const h = HANDS[floor(random(k, this.seed) * HANDS.length)]; return { ...R(.12, .12, .3), ...L(.12, .12, .3), ...h }; };
    const now = pose(max(0, i)), b = beats[max(0, i)], u = (t - b.start + .16) / .34, k = i < 0 ? 0 : ease.spring(clamp(u)), was = i > 0 ? pose(i - 1) : { ...R(.02, .1, .2), ...L(.02, .1, .2) };
    for (const j in now) out[j] = mix(was[j], now[j], k);
    const hit = Math.exp(-((t - b.start - .03) ** 2) / .006) * energy;
    out.Rf -= .16 * hit; out.Lf -= .16 * hit; out.Rb += .1 * hit; out.nod = .1 * hit; out.bend = .035 * hit + .02;
    out.turn = .07 * (random(i, this.seed + 3) - .5) * 2 * k; out.roll = .07 * (random(i, this.seed + 5) - .5) * 2 * k; out.y = -.008 * hit;
    return out;
  }
  poseAt(t) {
    const s = this.seed, breath = sin(t * 2.1 + s), sway = noise(t * .33, s), p = { ...REST };
    p.y = -.006 + .004 * breath; p.bend = .012 * breath; p.side = .022 * sway; p.x = .012 * sway; p.nod = .03 * noise(t * .5, s + 1); p.roll = .03 * noise(t * .4, s + 2); p.Ro += .02 * breath; p.Lo += .02 * breath; p.up = .006 * breath;
    const hips = leg(0, this.dims.leg + p.y, this.dims.leg); p.lf = p.rf = hips.f; p.lb = p.rb = hips.b;
    const mixIn = (q, w) => { for (const j in q) if (p[j] !== undefined) p[j] = mix(p[j], q[j], w); };
    for (const m of this.moves) { if (t < m.at || t > m.end + .2) continue; mixIn(this.stride(m, min(t, m.end)), smooth((t - m.at) / .16) * smooth((m.end + .2 - t) / .28)); }
    for (const a of this.acts) {
      if (t < a.at || t > a.end + a.out) continue;
      const w = min(ease.spring(clamp((t - a.at) / a.in)), t > a.end ? 1 - ease.inOut(clamp((t - a.end) / a.out)) : 9);
      if (w > 0) mixIn(a.fn(t - a.at, { t, p: this, len: a.len, o: a.o }), w);
    }
    return p;
  }
  /** One moment of a walk. Each foot is held still on the ground while the body passes over it, then swings forward. */
  stride(m, t) {
    const g = m.gait, size = this.size, C = g.cycle * this.dims.leg / .62, phase = m.dist / size * travel((t - m.at) / m.len) / C, Lg = this.dims.leg, half = C * g.duty / 2, out = {}, feet = [];
    for (const side of [0, 1]) { const k = (((phase + side * .5) % 1) + 1) % 1, stance = k < g.duty, q = (k - g.duty) / (1 - g.duty); feet.push(stance ? { z: half * (1 - 2 * k / g.duty), lift: 0 } : { z: mix(-half, half, smooth(q)), lift: g.lift * sin(PI * q) ** 1.2 + (g === RUN ? .16 * (1 - q) * sin(PI * q) : 0), swing: true }); }
    const reach = min(...feet.filter((f) => !f.swing).map((f) => Math.sqrt(max(.01, (Lg * .992) ** 2 - f.z ** 2))), Lg * .985), y = reach - Lg - (g === RUN ? .03 : 0), fly = g.bob * abs(sin(phase * 2 * PI + .6));
    feet.forEach((f, i) => { const k = leg(f.z, max(.2, Lg + y + (feet.every((x) => x.swing) ? 0 : 0) - f.lift), Lg), n = i ? "r" : "l"; out[`${n}f`] = k.f; out[`${n}b`] = k.b; });
    const w = cos(phase * 2 * PI);
    return { ...out, y, hop: fly, lean: g.lean, twist: .13 * w, turn: -.2 * w, tilt: .035 * sin(phase * 2 * PI), Rf: g.arm * w + (g === RUN ? .1 : 0), Lf: -g.arm * w + (g === RUN ? .1 : 0), Ro: .1, Lo: .1, Rb: g.bend + (g === RUN ? 0 : .22 * max(0, w)), Lb: g.bend + (g === RUN ? 0 : .22 * max(0, -w)), nod: -g.lean * .7 };
  }
  /** Turn and tilt of the head towards its target. `lead` below 0 looks at an earlier moment. */
  gaze(t, quick) {
    if (!this.looks.length) this.looks.push({ at: 0, target: "camera" });
    const eye = this.dims.eye, at = (x) => { const p = this.toBody(this.spot(x.target, t), t); const flat = hypot(p.x, p.z); return { yaw: atan2(p.x, p.z), pitch: -atan2(p.y - eye, max(.3, flat)) }; };
    let g; for (const x of this.looks) { if (g && t < x.at) break; const to = at(x), k = !g ? 1 : ease.inOut(clamp((t - x.at) / quick)); g = g ? { yaw: mix(g.yaw, to.yaw, k), pitch: mix(g.pitch, to.pitch, k) } : to; }
    return g;
  }
  mouthAt(t) {
    for (const w of this.spoken) { if (t < w.start - .03 || t > w.end + .06) continue; const u = clamp((t - w.start) / max(.05, w.end - w.start)), k = abs(sin(PI * u * w.beats)); return { open: (.28 + .72 * k) * smooth((w.end + .06 - t) / .08), round: /o|u|w/i.test(w.text[floor(u * (w.text.length - .01))] ?? "") ? 1 : 0 }; }
    return { open: 0, round: 0 };
  }
  feelingAt(t) {
    let now = FEELINGS.neutral, k = 1, was = now; const list = this.feelings.filter((f) => t >= f.at && t < f.end), f = list.filter((x) => !x.soft).at(-1) ?? list.at(-1);
    if (f) { now = FEELINGS[f.name]; k = smooth((t - f.at) / .16); const e = this.feelings.filter((x) => x !== f && x.at < f.at && x.end >= f.at).at(-1); was = e ? FEELINGS[e.name] : FEELINGS.neutral; }
    return Object.fromEntries(Object.keys(now).map((n) => [n, typeof now[n] === "number" ? mix(was[n], now[n], k) : k > .5 ? now[n] : was[n]]));
  }
  update(t) {
    const poses = new Map(LAGS.map((l) => [l, this.poseAt(max(0, t - l))])), p = {}; for (const j of JOINTS) p[j] = poses.get(LAG[j] ?? 0)[j];
    const { bones: b, dims: d } = this, pos = this.where(t), yaw = this.yawAt(t);
    this.group.position.copy(pos); this.group.rotation.y = yaw; this.group.scale.setScalar(this.size);
    const body = b.body; body.position.set(0, p.hop, p.slide); body.rotation.x = p.pitch; body.scale.set(1 / Math.sqrt(p.sq), p.sq, 1 / Math.sqrt(p.sq));
    b.hips.position.set(p.x, d.leg + p.y, p.z); b.hips.rotation.set(p.lean, p.twist, p.tilt, "YXZ");
    // The chest turns with the head when the head has far to go.
    const down = p.pitch ? 1 - clamp(abs(p.pitch) / .6) : 1, head = this.gaze(max(0, t - .06), .34), eyes = this.gaze(t, .1), own = clamp(head.yaw, -1.35, 1.35) * down, chest = clamp(own * .28, -.5, .5), neck = clamp(own - chest - p.twist - p.turn, -.85, .85), tip = clamp(head.pitch, -.42, .5) * down;
    b.spine.rotation.set(p.bend + tip * .1, p.turn + chest, p.side - p.tilt, "YXZ"); b.spine.scale.y = 1 + .006 * sin(t * 2.1 + this.seed);
    b.head.rotation.set(tip * .85 + p.nod - p.bend * .5, neck + p.look, p.roll, "YXZ"); b.head.position.y = d.neck + p.up * .3;
    for (const s of ["R", "L"]) {
      const k = s === "L" ? 1 : -1, a = b[s]; a.arm.position.y = d.shoulderY - d.leg + p.up; a.arm.rotation.set(-p[`${s}f`], -k * p[`${s}t`], k * p[`${s}o`], "XZY"); a.elbow.rotation.x = -p[`${s}b`];
      const n = s.toLowerCase(), l = b[n]; l.leg.rotation.set(-p[`${n}f`] - p.lean, 0, k * p[`${n}o`] - p.tilt, "XZY"); l.knee.rotation.x = p[`${n}b`]; if (l.foot) l.foot.rotation.x = clamp(p[`${n}f`] - p[`${n}b`], -.9, .7) * .75;
    }
    for (const h of this.held) h.g.visible = t >= h.at && t < h.until;
    this.shadow.material.opacity = .5 * clamp(1 - p.hop * 1.6) * (abs(p.pitch) > .4 ? .3 : 1); this.shadow.scale.setScalar(1 + p.hop * .5);
    if (this.canvas) {
      const f = this.feelingAt(t), m = this.mouthAt(t), blink = this.blink(t);
      drawFace(this, f, { x: clamp((eyes.yaw - chest - neck - p.twist - p.turn) * 1.35, -1, 1) * down, y: clamp((eyes.pitch - tip * .9) * 1.6 + p.nod * -.5, -1, 1) }, blink, m);
    } else if (b.jaw) b.jaw(this.mouthAt(t).open);
    this.now = p;
  }
  blink(t) { const s = this.seed, T = 2.7, i = floor(t / T), at = i * T + .3 + random(i, s) * 1.9, near = (a) => clamp(1 - abs(t - a) / .075); return max(near(at), random(i, s + 9) > .75 ? near(at + .24) : 0); }
  /** Points whose speed on screen decides how much motion blur a frame needs. */
  tracked() { const out = []; this.group.updateMatrixWorld(true); for (const o of [this.bones.head, this.bones.R.hand, this.bones.L.hand, this.bones.hips]) out.push(o.getWorldPosition(V())); return out; }
  headBox() { const { headW: w, headH: h, headD: e } = this.dims, out = []; this.group.updateMatrixWorld(true); for (const x of [-1, 1]) for (const y of [0, 1]) for (const z of [-1, 1]) out.push(this.bones.head.localToWorld(V(x * w / 2, y * h, z * e / 2))); return out; }
}
/** Share of the way covered: speeds up at the start and slows at the end. */
const travel = (u) => { u = clamp(u); const a = .14, top = 1 / (1 - a); return u < a ? top * u * u / (2 * a) : u > 1 - a ? 1 - top * (1 - u) ** 2 / (2 * a) : top * (u - a / 2); };

let soft;
/** A soft dark spot that keeps feet on the floor. */
export const blob = () => { if (soft) return soft; const c = new OffscreenCanvas(128, 128), g = c.getContext("2d"), r = g.createRadialGradient(64, 64, 4, 64, 64, 62); r.addColorStop(0, "rgba(255,255,255,1)"); r.addColorStop(.45, "rgba(255,255,255,.55)"); r.addColorStop(1, "rgba(255,255,255,0)"); g.fillStyle = r; g.fillRect(0, 0, 128, 128); soft = new THREE.CanvasTexture(c); return soft; };
