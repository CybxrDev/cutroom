/** A small glTF character made here for tests: a skinned body that rests with its arms out, and optionally its own animations. */
type Vec = [number, number, number];
/** Joint: name, parent, position from the parent, and a box around it: size and centre from the joint. */
const JOINTS: [string, number, Vec, Vec, Vec, number][] = [
  ["Hips", -1, [0, .9, 0], [.42, .2, .26], [0, 0, 0], 0], ["Spine", 0, [0, .1, 0], [.5, .5, .28], [0, .25, 0], 1], ["Head", 1, [0, .56, 0], [.42, .42, .42], [0, .22, 0], 2],
  ["LeftUpperArm", 1, [.27, .44, 0], [.3, .15, .15], [.15, 0, 0], 1], ["LeftLowerArm", 3, [.3, 0, 0], [.32, .13, .13], [.16, 0, 0], 2], ["RightUpperArm", 1, [-.27, .44, 0], [.3, .15, .15], [-.15, 0, 0], 1], ["RightLowerArm", 5, [-.3, 0, 0], [.32, .13, .13], [-.16, 0, 0], 2],
  ["LeftUpperLeg", 0, [.12, -.06, 0], [.19, .42, .2], [0, -.21, 0], 3], ["LeftLowerLeg", 7, [0, -.42, 0], [.18, .42, .19], [0, -.21, 0], 3], ["RightUpperLeg", 0, [-.12, -.06, 0], [.19, .42, .2], [0, -.21, 0], 3], ["RightLowerLeg", 9, [0, -.42, 0], [.18, .42, .19], [0, -.21, 0], 3],
];
const COLORS: Vec[] = [[.12, .12, .3], [.95, .35, .1], [.95, .75, .55], [.12, .12, .3]];
const FACES: [Vec, Vec, Vec][] = [[[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], [[0, 1, 0], [0, 0, 1], [1, 0, 0]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]], [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [0, 1, 0], [1, 0, 0]]];
const turn = (axis: Vec, a: number) => [...axis.map((v) => v * Math.sin(a / 2)), Math.cos(a / 2)];

/** change edits the description before it is packed, for files that must be refused. */
export function characterGlb(o: { animated?: boolean; change?: (json: any) => void } = {}): Buffer {
  const world: Vec[] = []; for (const [i, [, parent, at]] of JOINTS.entries()) { const p = world[parent] ?? [0, 0, 0]; world[i] = [p[0] + at[0], p[1] + at[1], p[2] + at[2]]; }
  const position: number[] = [], normal: number[] = [], color: number[] = [], joints: number[] = [], weights: number[] = [], indices: number[] = [];
  for (const [i, [, , , size, centre, paint]] of JOINTS.entries()) for (const [n, u, v] of FACES) {
    const first = position.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) { for (const k of [0, 1, 2] as const) position.push(world[i]![k] + centre[k] + size[k] / 2 * (n[k] + a * u[k] + b * v[k])); normal.push(...n); color.push(...COLORS[paint]!, 1); joints.push(i, 0, 0, 0); weights.push(1, 0, 0, 0); }
    indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
  }
  const chunks: Buffer[] = [], bufferViews: object[] = [], accessors: object[] = []; let size = 0;
  const add = (values: number[], type: string, parts: number, componentType: 5126 | 5123, extra = {}) => { const body = Buffer.from((componentType === 5126 ? new Float32Array(values) : new Uint16Array(values)).buffer), padded = Buffer.concat([body, Buffer.alloc(-body.length & 3)]); bufferViews.push({ buffer: 0, byteOffset: size, byteLength: body.length }); chunks.push(padded); size += padded.length; accessors.push({ bufferView: bufferViews.length - 1, componentType, count: values.length / parts, type, ...extra }); return accessors.length - 1; };
  const range = (k: number, f: typeof Math.min) => f(...position.filter((_, i) => i % 3 === k));
  const attributes = { POSITION: add(position, "VEC3", 3, 5126, { min: [0, 1, 2].map((k) => range(k, Math.min)), max: [0, 1, 2].map((k) => range(k, Math.max)) }), NORMAL: add(normal, "VEC3", 3, 5126), COLOR_0: add(color, "VEC4", 4, 5126), JOINTS_0: add(joints, "VEC4", 4, 5123), WEIGHTS_0: add(weights, "VEC4", 4, 5126) }, index = add(indices, "SCALAR", 1, 5123);
  const inverse = add(world.flatMap(([x, y, z]) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, -y, -z, 1]), "MAT4", 16, 5126);
  const times = [0, .25, .5, .75, 1], clip = (name: string, moves: [number, Vec, (k: number) => number][]) => { const input = add(times, "SCALAR", 1, 5126, { min: [0], max: [1] }); return { name, samplers: moves.map(([, axis, f]) => ({ input, output: add(times.flatMap((t) => turn(axis, f(t * 2 * Math.PI))), "VEC4", 4, 5126) })), channels: moves.map(([node], i) => ({ sampler: i, target: { node, path: "rotation" } })) }; };
  const Z: Vec = [0, 0, 1], X: Vec = [1, 0, 0], down: [number, Vec, (k: number) => number][] = [[3, Z, () => -1.35], [5, Z, () => 1.35]];
  const animations = o.animated ? [clip("Idle", [...down, [1, Z, (k) => .04 * Math.sin(k)]]), clip("Walk", [...down, [7, X, (k) => .6 * Math.sin(k)], [9, X, (k) => -.6 * Math.sin(k)]]), clip("Wave", [[3, Z, () => -1.35], [5, Z, () => -.9], [6, Z, (k) => -.5 + .5 * Math.sin(k * 2)]])] : undefined;
  const json: any = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0, JOINTS.length] }], nodes: [...JOINTS.map(([name, , translation], i) => { const children = JOINTS.flatMap((j, k) => j[1] === i ? [k] : []); return { name, translation, ...(children.length && { children }) }; }), { name: "Body", mesh: 0, skin: 0 }],
    skins: [{ joints: JOINTS.map((_, i) => i), inverseBindMatrices: inverse, skeleton: 0 }], meshes: [{ primitives: [{ attributes, indices: index, material: 0 }] }], materials: [{ pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: .7 } }], accessors, bufferViews, buffers: [{ byteLength: size }], ...(animations && { animations }) };
  o.change?.(json);
  const pad = (b: Buffer, fill: number) => Buffer.concat([b, Buffer.alloc(-b.length & 3, fill)]), text = pad(Buffer.from(JSON.stringify(json)), 0x20), bin = Buffer.concat(chunks), head = (n: number, kind: number) => { const b = Buffer.alloc(8); b.writeUInt32LE(n, 0); b.writeUInt32LE(kind, 4); return b; }, top = Buffer.alloc(12);
  top.write("glTF", 0, "latin1"); top.writeUInt32LE(2, 4); top.writeUInt32LE(12 + 8 + text.length + 8 + bin.length, 8);
  return Buffer.concat([top, head(text.length, 0x4e4f534a), text, head(bin.length, 0x004e4942), bin]);
}
