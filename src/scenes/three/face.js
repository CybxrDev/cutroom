// The drawn face: eyes that look, brows, and a mouth that speaks.
import * as THREE from "three";
import { clamp, mix } from "./math.js";

/** open: eyes; brow: up; tilt: inner ends of the brows down (angry) or up (sad); curve: mouth corners; gap: mouth open at rest; wide: mouth width; pupil: size; one: only one brow up. */
const f = (open, brow, tilt, curve, gap = 0, wide = 1, pupil = 1, one = 0) => ({ open, brow, tilt, curve, gap, wide, pupil, one });
export const FEELINGS = {
  neutral: f(1, 0, 0, .25), happy: f(.92, .35, -.1, 1, .45, 1.15), laughing: f(.12, .5, -.1, 1, 1, 1.25), sad: f(.8, .1, -.75, -.8, 0, .8), angry: f(.72, -.55, .95, -.6, .15, .95),
  annoyed: f(.5, -.35, .35, -.45, 0, .8), shocked: f(1.25, .95, -.15, -.1, .95, .62, .72), scared: f(1.2, .7, -.75, -.7, .4, 1.05, .6), smug: f(.58, .05, .12, .8, 0, .85, 1, .8),
  thinking: f(.88, .2, .05, -.15, 0, .6, 1, .7), unsure: f(.95, .45, -.45, -.35, 0, .75), proud: f(.35, .35, -.1, .9, 0, 1.05), dizzy: f(.95, .3, -.4, -.3, .5, .8, .5),
};
export const FACE = 384;
export function faceTexture() {
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = FACE;
  const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 8; texture.generateMipmaps = true; texture.minFilter = THREE.LinearMipmapLinearFilter;
  return { canvas, g: canvas.getContext("2d"), texture };
}
const round = (g, x, y, w, h, r) => { g.beginPath(); g.roundRect(x - w / 2, y - h / 2, w, h, r); };
/** gaze: x, y in -1..1; x is the actor's left, y down. */
export function drawFace(p, m, gaze, blink, mouth) {
  // Rounded first and drawn from the rounded values, so that skipping an equal face never changes the picture.
  const near = (o) => typeof o === "number" ? Math.round(o * 100) / 100 : Object.fromEntries(Object.entries(o).map(([k, v]) => [k, near(v)])); m = near(m); gaze = near(gaze); blink = near(blink); mouth = near(mouth);
  const { g, texture } = p.canvas, S = FACE, k = p.features, key = [m.open, m.brow, m.tilt, m.curve, m.gap, m.wide, m.pupil, m.one, gaze.x, gaze.y, blink, mouth.open, mouth.round].join();
  if (p.faceKey === key) return; p.faceKey = key;
  g.clearRect(0, 0, S, S);
  const eyeY = S * .43, gap = S * .235, ew = S * .185, eh = S * .27, open = clamp(m.open * (1 - blink), .04, 1.3);
  for (const side of [-1, 1]) {
    const x = S / 2 + side * gap, h = eh * open;
    g.save();
    if (open < .2) { g.strokeStyle = k.line; g.lineWidth = S * .032; g.lineCap = "round"; g.beginPath(); const up = m.curve > .5 && m.open < .4 ? 1 : -.35; g.moveTo(x - ew * .5, eyeY + S * .02 * up); g.quadraticCurveTo(x, eyeY - S * .055 * up, x + ew * .5, eyeY + S * .02 * up); g.stroke(); }
    else {
      round(g, x, eyeY, ew, h, ew * .46); g.fillStyle = "#ffffff"; g.fill(); g.save(); g.clip();
      const pw = ew * .66 * Math.sqrt(m.pupil), ph = eh * .62 * m.pupil, px = x + gaze.x * ew * .32, py = eyeY + gaze.y * eh * .2 + eh * .03;
      round(g, px, py, pw, ph, pw * .46); g.fillStyle = k.iris; g.fill(); round(g, px, py + ph * .04, pw * .62, ph * .68, pw * .3); g.fillStyle = "#14161c"; g.fill();
      round(g, px - pw * .16, py - ph * .24, pw * .34, pw * .34, pw * .17); g.fillStyle = "#ffffff"; g.fill();
      // The lid throws a little shade, which seats the eye in the head.
      const s = g.createLinearGradient(0, eyeY - h / 2, 0, eyeY - h / 2 + eh * .28); s.addColorStop(0, "rgba(40,30,50,.38)"); s.addColorStop(1, "rgba(40,30,50,0)"); g.fillStyle = s; g.fillRect(x - ew, eyeY - h / 2, ew * 2, eh * .3);
      g.restore();
      if (k.lashes) { g.strokeStyle = k.line; g.lineWidth = S * .022; g.lineCap = "round"; g.beginPath(); g.moveTo(x - ew * .46, eyeY - h * .34); g.quadraticCurveTo(x, eyeY - h * .66, x + ew * .46, eyeY - h * .34); g.lineTo(x + side * ew * .46 + side * S * .03, eyeY - h * .5); g.stroke(); }
    }
    const by = eyeY - eh * .5 - S * .062 - (m.brow + (side > 0 ? m.one : -m.one * .3)) * S * .055 + blink * S * .008, bw = ew * 1.15;
    g.translate(x, by); g.rotate(side * -m.tilt * .42); round(g, 0, 0, bw, S * k.brow, S * .02); g.fillStyle = k.hair; g.fill();
    g.restore();
  }
  if (k.blush) for (const side of [-1, 1]) { const x = S / 2 + side * S * .35, y = S * .63, s = g.createRadialGradient(x, y, 0, x, y, S * .085); s.addColorStop(0, "rgba(255,90,90,.42)"); s.addColorStop(1, "rgba(255,90,90,0)"); g.fillStyle = s; g.fillRect(x - S * .1, y - S * .1, S * .2, S * .2); }
  // Mouth
  const o = Math.max(m.gap * .55, mouth.open), my = S * .775, w = S * .3 * m.wide * (mouth.open > .05 && mouth.round ? .62 : 1), h = S * (.012 + .15 * o), c = m.curve * S * .055 * (1 - o * .35);
  g.lineCap = "round"; g.lineJoin = "round";
  if (o < .08) { g.strokeStyle = k.line; g.lineWidth = S * .03; g.beginPath(); g.moveTo(S / 2 - w / 2, my - c * .6); g.quadraticCurveTo(S / 2, my + c * 1.3, S / 2 + w / 2, my - c * .6); g.stroke(); return void (texture.needsUpdate = true); }
  const lips = new Path2D(); lips.moveTo(S / 2 - w / 2, my - c * .6); lips.quadraticCurveTo(S / 2, my + c * .5 - h * mix(.7, .1, clamp(m.curve)), S / 2 + w / 2, my - c * .6); lips.bezierCurveTo(S / 2 + w * .5, my + h * 1.05 + c * .5, S / 2 - w * .5, my + h * 1.05 + c * .5, S / 2 - w / 2, my - c * .6); lips.closePath();
  g.fillStyle = "#5b1622"; g.fill(lips); g.save(); g.clip(lips);
  g.fillStyle = "#ffffff"; g.fillRect(S / 2 - w / 2, my - c * .6 - h * .55, w, h * .55 + S * .022); g.fillStyle = "#f0697a"; g.beginPath(); g.ellipse(S / 2, my + h * 1.0 + c * .4, w * .3, h * .5, 0, 0, 7); g.fill(); g.restore();
  g.strokeStyle = k.line; g.lineWidth = S * .018; g.stroke(lips);
  texture.needsUpdate = true;
}
