import { useSyncExternalStore } from "react";
import { clamp } from "./util.ts";

export const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
const SPEED = "cutroom-speed";
const savedSpeed = () => { try { const s = Number(localStorage.getItem(SPEED)); return SPEEDS.includes(s) ? s : 1; } catch { return 1; } };

/**
 * Owns playback. Time lives outside React so playing does not re-render the page.
 * Time is always the start of a whole frame; seeks land mid-frame so browsers cannot round to the neighbour.
 */
export class Player {
  time = 0; playing = false; muted = false;
  /** The speed the user chose, and the one in use now, which J and L change until playback stops. */
  speed = savedSpeed(); rate = this.speed;
  /** True when the second video has no matching moment. */
  gap = false;
  private fps = 30; private duration = 0;
  private lead: HTMLVideoElement | null = null; private second: HTMLVideoElement | null = null;
  private map: (t: number) => number | undefined = (t) => t;
  private hear: "lead" | "second" = "lead";
  private raf = 0; private last = 0; private exact = 0;
  private timeSubs = new Set<() => void>(); private stateSubs = new Set<() => void>();

  onTime = (f: () => void) => { this.timeSubs.add(f); return () => { this.timeSubs.delete(f); }; };
  onState = (f: () => void) => { this.stateSubs.add(f); return () => { this.stateSubs.delete(f); }; };
  private emitState() { for (const f of this.stateSubs) f(); }
  private setTime(t: number) {
    const frame = clamp(Math.floor(t * this.fps + 0.01), 0, Math.max(0, Math.round(this.duration * this.fps) - 1)) / this.fps;
    if (frame !== this.time) { this.time = frame; for (const f of this.timeSubs) f(); }
  }
  private put(v: HTMLVideoElement, t: number) { v.currentTime = Math.min((Math.floor(t * this.fps + 0.01) + 0.5) / this.fps, v.duration || Infinity); }

  configure(fps: number, duration: number) { this.fps = fps; this.duration = duration; this.seek(this.time); }
  attach = (v: HTMLVideoElement | null) => { if (v === this.lead) return; this.pause(); this.lead = v; this.sound(); };
  attachSecond = (v: HTMLVideoElement | null) => {
    this.second?.removeEventListener("seeked", this.again);
    this.second = v; v?.addEventListener("seeked", this.again);
    this.sound(); this.follow();
  };
  /** The target may have moved while the second video was still seeking. */
  private again = () => this.follow();
  /** Call when a video has loaded, so it shows the current time rather than its first frame. */
  ready = (v: HTMLVideoElement) => { if (v === this.lead) this.put(v, this.time); else this.follow(); };
  compare(map: (t: number) => number | undefined, hear: "lead" | "second") { this.map = map; this.hear = hear; this.sound(); this.follow(); }
  private sound() {
    if (this.lead) this.lead.muted = this.muted || (this.hear === "second" && !!this.second);
    if (this.second) this.second.muted = this.muted || this.hear === "lead";
  }
  toggleMute() { this.muted = !this.muted; this.sound(); this.emitState(); }

  /** Keeps the second video on the matching moment. */
  private follow() {
    const v = this.second;
    if (!v) { if (this.gap) { this.gap = false; this.emitState(); } return; }
    const target = this.map(this.time), gap = target === undefined;
    if (gap !== this.gap) { this.gap = gap; this.emitState(); }
    const forward = this.playing && this.rate > 0;
    if (gap) { v.pause(); return; }
    if (!v.seeking && Math.abs(v.currentTime - target) > (forward ? 0.12 : 0.6 / this.fps)) this.put(v, target);
    if (forward) { v.playbackRate = this.rate; if (v.paused) v.play().catch(() => {}); } else v.pause();
  }
  seek(t: number) {
    this.setTime(clamp(t, 0, this.duration)); this.exact = this.time;
    if (this.lead) this.put(this.lead, this.time);
    this.follow();
  }
  /** Moves by whole frames and stops playback. */
  step(frames: number) { this.pause(); this.seek((Math.round(this.time * this.fps) + frames) / this.fps); }
  get canPlay() { return !!this.lead; }
  setSpeed(speed: number) {
    this.speed = speed;
    try { localStorage.setItem(SPEED, String(speed)); } catch { /* It still holds until reload. */ }
    if (this.playing && this.rate > 0) this.play(speed); else { if (!this.playing) this.rate = speed; this.emitState(); }
  }
  /** The next faster or slower speed in the menu. */
  changeSpeed(direction: 1 | -1) { const next = direction > 0 ? SPEEDS.find((s) => s > this.speed) : SPEEDS.findLast((s) => s < this.speed); if (next) this.setSpeed(next); }
  play(rate = this.speed) {
    if (!this.lead) return;
    if (rate > 0 && this.time >= this.duration - 1.5 / this.fps) this.seek(0);
    this.rate = rate; this.playing = true; this.exact = this.time; this.last = performance.now();
    if (rate > 0) {
      this.lead.playbackRate = rate;
      this.lead.play().catch((e: Error) => { if (e.name !== "AbortError") this.pause(); });
    } else this.lead.pause();
    cancelAnimationFrame(this.raf); this.raf = requestAnimationFrame(this.tick);
    this.follow(); this.emitState();
  }
  pause() {
    if (!this.playing) return;
    this.playing = false; cancelAnimationFrame(this.raf);
    if (this.lead) { this.lead.pause(); if (this.rate > 0) this.setTime(this.lead.currentTime); this.put(this.lead, this.time); }
    this.rate = this.speed; this.follow(); this.emitState();
  }
  toggle() { if (this.playing) this.pause(); else this.play(); }
  /** J and L: starts at the chosen speed; each further press in that direction doubles it, up to 4x. */
  shuttle(direction: 1 | -1) {
    const same = this.playing && Math.sign(this.rate) === direction;
    this.play(direction * (same ? Math.min(4, Math.abs(this.rate) * 2) : this.speed));
  }
  private tick = (now: number) => {
    const v = this.lead;
    if (!this.playing || !v) return;
    if (this.rate > 0) {
      this.setTime(v.currentTime);
      if (v.ended || this.time >= this.duration - 0.5 / this.fps) return this.pause();
    } else {
      // Browsers cannot play backwards, so step back as fast as frames arrive.
      this.exact += this.rate * (now - this.last) / 1000;
      if (this.exact <= 0) { this.seek(0); return this.pause(); }
      if (!v.seeking) { this.setTime(this.exact); this.put(v, this.time); }
    }
    this.last = now; this.follow();
    this.raf = requestAnimationFrame(this.tick);
  };
}
export const player = new Player();
export const useTime = () => useSyncExternalStore(player.onTime, () => player.time);
export const usePlaying = () => useSyncExternalStore(player.onState, () => player.playing ? player.rate : 0);
export const useSpeed = () => useSyncExternalStore(player.onState, () => player.speed);
export const useMuted = () => useSyncExternalStore(player.onState, () => player.muted);
export const useGap = () => useSyncExternalStore(player.onState, () => player.gap);
