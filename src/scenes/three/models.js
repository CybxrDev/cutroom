// glTF models: scenery and objects, and characters with their own animations or a known skeleton.
import * as THREE from "three";
import { GLTFLoader } from "./vendor/loaders/GLTFLoader.js";
import { V, smooth } from "./math.js";
import { Person, blob } from "./people.js";

async function read(url) {
  const body = await (await fetch(url)).arrayBuffer(), gltf = await new GLTFLoader().parseAsync(body, "");
  gltf.scene.traverse((o) => { if (o.isLight || o.isCamera) o.visible = false; if (o.isMesh) { o.castShadow = o.receiveShadow = true; o.frustumCulled = false; for (const m of [o.material].flat()) if (m.map) m.map.anisotropy = 8; } });
  return gltf;
}
/** Bounds of what is drawn, with bones in their present pose. */
function bounds(root) { const b = new THREE.Box3(), p = V(); root.updateMatrixWorld(true); root.traverse((o) => { if (!o.isMesh || !o.visible) return; const a = o.geometry.attributes.position, step = Math.max(1, Math.floor(a.count / 4000)); for (let i = 0; i < a.count; i += step) { o.getVertexPosition(i, p); b.expandByPoint(p.applyMatrix4(o.matrixWorld)); } }); return b; }
/** Puts the model on the floor, centred, at a given height. */
function stand(root, height) { const b = bounds(root), size = b.getSize(V()), k = height / Math.max(1e-6, size.y), g = new THREE.Group(), c = b.getCenter(V()); root.position.sub(V(c.x, b.min.y, c.z)); g.add(root); g.scale.setScalar(k); return { g, size: size.multiplyScalar(k), k }; }

/** Clips laid over time, with crossfades. */
class Clips {
  constructor(gltf) { this.mixer = new THREE.AnimationMixer(gltf.scene); this.list = gltf.animations; this.plan = []; this.names = this.list.map((c) => c.name); }
  find(name) { const n = name.toLowerCase(); return this.list.find((c) => c.name.toLowerCase() === n) ?? this.list.find((c) => c.name.toLowerCase().split(/[^a-z]+/).includes(n)) ?? this.list.find((c) => c.name.toLowerCase().includes(n)); }
  add(clip, at, end, o = {}) { const a = this.mixer.clipAction(clip.clone()); a.play(); a.timeScale = 0; this.plan.push({ a, at, end, length: clip.duration, speed: o.speed ?? 1, once: o.once, fade: .22, base: o.base }); }
  /** Sets the pose at t and returns how much of it comes from clips. */
  set(t) {
    let rest = 1, all = 0; const w = this.plan.map(() => 0);
    for (let i = this.plan.length - 1; i >= 0; i--) { const p = this.plan[i], k = p.base ? 1 : smooth((t - p.at) / p.fade) * smooth((p.end + p.fade - t) / p.fade); w[i] = rest * k; rest *= 1 - k; }
    this.plan.forEach((p, i) => { const u = Math.max(0, t - Math.max(0, p.at)) * p.speed; p.a.time = p.once ? Math.min(u, p.length - 1e-4) : u % Math.max(1e-3, p.length); p.a.setEffectiveWeight(w[i]); p.a.enabled = true; all += w[i]; });
    if (this.plan.length) this.mixer.update(0); return all;
  }
}

export async function loadModel(url, world, { height = 1.5, play } = {}) {
  const gltf = await read(url), { g, size } = stand(gltf.scene, height), clips = new Clips(gltf), clip = play ? clips.find(play) : clips.list[0];
  if (play && !clip) throw new Error(`The model has no animation "${play}". It has: ${clips.names.join(", ") || "none"}.`);
  if (clip) clips.add(clip, 0, Infinity, { base: true });
  return { object: g, size, animations: clips.names, update: (t) => { clips.set(t); } };
}

/** Names of the same joint in Roblox (R15), Mixamo, Blender and similar skeletons, compared without case and punctuation. */
const side = (l, n) => { const s = l ? "l" : "r", S = l ? "left" : "right"; return n.flatMap((x) => [`${S}${x}`, `${x}${s}`, `${s}${x}`, `${x}${S}`]); };
const JOINTS = { hips: ["hips", "pelvis", "lowertorso", "hip"], spine: ["upperchest", "uppertorso", "spine2", "spine02", "chest", "spine1", "spine01", "torso", "spine"], head: ["head"],
  L: { arm: side(1, ["upperarm", "arm"]), elbow: side(1, ["lowerarm", "forearm"]) }, R: { arm: side(0, ["upperarm", "arm"]), elbow: side(0, ["lowerarm", "forearm"]) },
  l: { leg: side(1, ["upperleg", "upleg", "thigh"]), knee: side(1, ["lowerleg", "shin", "calf", "leg"]) }, r: { leg: side(0, ["upperleg", "upleg", "thigh"]), knee: side(0, ["lowerleg", "shin", "calf", "leg"]) } };

/** A character from a file. An action with a clip of that name plays it. Others move a known skeleton; without one the whole body moves. */
export class ModelActor extends Person {
  async load() {
    const gltf = await read(this.given.modelFile), { g, size, k } = stand(gltf.scene, this.given.height ?? 1.8), H = this.given.height ?? 1.8;
    this.height = H * this.size; this.clips = new Clips(gltf);
    const named = new Map(); gltf.scene.traverse((o) => { const n = o.name.toLowerCase().replace(/^mixamorig\d*/, "").replace(/[^a-z0-9]/g, ""); if (n && !named.has(n)) named.set(n, o); });
    const pick = (names) => names.map((n) => named.get(n)).find(Boolean), G = () => new THREE.Group(), body = G(), hips = G(), spine = G(), head = G(); this.bones = { body, hips, spine, head };
    this.group.add(body); body.add(g, hips); hips.add(spine); spine.add(head); this.group.updateMatrixWorld(true);
    const inv = body.matrixWorld.clone().invert(), at = (o) => o.getWorldPosition(V()).applyMatrix4(inv), joint = {}; for (const n of ["hips", "spine", "head"]) joint[n] = pick(JOINTS[n]);
    for (const s of ["L", "R", "l", "r"]) for (const [n, names] of Object.entries(JOINTS[s])) joint[`${s}.${n}`] = pick(names);
    const whole = ["hips", "head", "L.arm", "R.arm", "l.leg", "r.leg", "l.knee", "r.knee"].every((n) => joint[n]);
    const legs = whole ? Math.max(.1, at(joint["l.leg"]).y) : H * .4, shoulder = whole ? at(joint["L.arm"]) : V(size.x * .35, H * .72, 0), neck = joint.head ? at(joint.head).y : H * .75;
    this.dims = { leg: legs, legW: H * .1, torsoD: H * .16, arm: H * .33, shoulderX: Math.abs(shoulder.x), shoulderY: shoulder.y, neck: neck - legs, chin: neck + H * .03, eye: neck + H * .1, headW: H * .22, headH: Math.max(.1, H - neck), headD: H * .22 };
    for (const s of ["R", "L"]) { const n = s.toLowerCase(), arm = G(), elbow = G(), hand = G(), leg = G(), knee = G(), q = s === "L" ? 1 : -1; elbow.position.y = -this.dims.arm * .48; hand.position.y = -this.dims.arm * .5; arm.position.x = q * this.dims.shoulderX; arm.add(elbow); elbow.add(hand); spine.add(arm); knee.position.y = -legs * .49; leg.position.x = q * H * .06; leg.add(knee); hips.add(leg); this.bones[s] = { arm, elbow, hand }; this.bones[n] = { leg, knee }; }
    this.links = [];
    if (whole) {
      const root = body.getWorldQuaternion(new THREE.Quaternion()).invert(), down = V(0, -1, 0), next = { "L.arm": "L.elbow", "R.arm": "R.elbow", "l.leg": "l.knee", "r.leg": "r.knee" }, way = {};
      for (const [n, o] of Object.entries(joint)) {
        if (!o) continue; const [a, b] = n.split("."), rig = b ? this.bones[a][b] : this.bones[a], rest = root.clone().multiply(o.getWorldQuaternion(new THREE.Quaternion())); let turn = new THREE.Quaternion();
        // The file may rest with its arms out; ours hang down.
        if (b) { const child = joint[next[n]] ?? o.children.find((c) => c.isBone || c.isObject3D && !c.isMesh); let d = child ? at(child).sub(at(o)).normalize() : undefined; if (!d || d.lengthSq() < .5) d = way[a]?.clone() ?? down.clone(); way[a] ??= d.clone(); turn = new THREE.Quaternion().setFromUnitVectors(d, down); }
        this.links.push({ o, rig, fixed: turn.multiply(rest), hips: n === "hips", home: o.position.clone() });
      }
      this.k = k;
    }
    const idle = this.clips.find("idle") ?? this.clips.find("stand") ?? (this.clips.list.length === 1 ? this.clips.list[0] : undefined); if (idle) this.clips.add(idle, 0, Infinity, { base: true });
    blobFor(this);
  }
  act(what, o = {}) { const clip = typeof what === "string" && this.clips?.find(what); if (!clip) return super.act(what, o); this.clips.add(clip, o.at ?? 0, (o.at ?? 0) + (o.for ?? Infinity), { once: /fall|die|death|jump/i.test(what) }); return this; }
  walk(to, o = {}) { super.walk(to, o); const m = this.moves.at(-1), clip = this.clips.find(o.run ? "run" : "walk") ?? this.clips.find("walk"); if (clip) this.clips.add(clip, m.at, m.end - .1); return this; }
  update(t) {
    super.update(t); const own = this.clips.set(t), p = this.now, acting = this.acts.reduce((k, a) => Math.max(k, smooth((t - a.at) / .2) * smooth((a.end + a.out - t) / .3)), 0), k = 1 - own * (1 - acting);
    const { body } = this.bones; this.group.updateMatrixWorld(true);
    if (!this.links.length) { body.rotation.set(p.pitch + p.bend * .5 * k, p.twist * k, (p.side + p.roll * .4) * k); const m = this.mouthAt(t).open; body.scale.y *= 1 + .02 * m; body.position.y += p.hop ? 0 : .01 * m; return; }
    const q = new THREE.Quaternion(), w = new THREE.Quaternion();
    for (const l of this.links) { if (k < .001) break; l.o.parent.updateWorldMatrix(true, false); l.o.parent.getWorldQuaternion(w).invert(); l.rig.getWorldQuaternion(q).multiply(l.fixed).premultiply(w); if (own) l.o.quaternion.slerp(q, k); else l.o.quaternion.copy(q); if (l.hips) { const s = l.o.parent.getWorldScale(V()).y / this.size; const drop = V(p.x, p.y, 0).divideScalar(s).applyQuaternion(w.multiply(body.getWorldQuaternion(new THREE.Quaternion()))); if (own) l.o.position.lerp(l.home.clone().add(drop), k); else l.o.position.copy(l.home).add(drop); } l.o.updateMatrixWorld(true); }
  }
}
const blobFor = (p) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(1.25, 1.05), new THREE.MeshBasicMaterial({ map: blob(), color: 0, transparent: true, depthWrite: false })); m.rotation.x = -Math.PI / 2; m.position.y = .012; p.shadow = m; p.group.add(m); };
