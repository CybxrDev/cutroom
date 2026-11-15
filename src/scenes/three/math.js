import * as THREE from "three";
export const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const mix = (a, b, k) => a + (b - a) * k;
export const smooth = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
export const ease = {
  in: (x) => x * x * x, out: (x) => 1 - (1 - x) ** 3, inOut: (x) => x < .5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2,
  /** Leaves slowly, then a long glide: for pulling back out of a picture. */
  pull: (x) => { const k = x * x * (3 - 2 * x); return mix(k * k, 1 - (1 - k) ** 2, k); },
  /** Goes past the end a little and settles, as things with weight do. */
  spring: (x) => x >= 1 ? 1 : 1 - Math.exp(-6.2 * x) * Math.cos(x * 8.2) * (1 - x * x * x),
  bounce: (x) => { const n = 7.5625, d = 2.75; if (x < 1 / d) return n * x * x; if (x < 2 / d) return n * (x -= 1.5 / d) * x + .75; if (x < 2.5 / d) return n * (x -= 2.25 / d) * x + .9375; return n * (x -= 2.625 / d) * x + .984375; },
};
/** Repeatable random numbers. */
export const rng = (seed) => { let s = (seed * 2654435761) >>> 0 || 1; return () => { s = (s + 0x6d2b79f5) >>> 0; let x = Math.imul(s ^ s >>> 15, 1 | s); x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x; return ((x ^ x >>> 14) >>> 0) / 4294967296; }; };
const hash = (i, seed) => { let x = Math.imul(i | 0, 374761393) + Math.imul(seed | 0, 668265263) | 0; x = Math.imul(x ^ x >>> 13, 1274126177); return ((x ^ x >>> 16) >>> 0) / 4294967296; };
export const random = hash;
/** Smooth wandering between -1 and 1. */
export const noise = (t, seed = 0) => { const i = Math.floor(t); return mix(hash(i, seed), hash(i + 1, seed), smooth(t - i)) * 2 - 1; };
