// Runs inside every scene page, in the renderer and in Studio. Plain browser JavaScript.
(() => {
  let now = 0, seed = 1, scene, grown = 1, squeezed = 1, sounds = [], mounting = false;
  const warnings = new Set();
  // Scenes must look the same every time frame t is drawn, so the wall clock and real randomness are replaced.
  Math.random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  Date.now = () => now * 1000;
  performance.now = () => now * 1000;
  window.requestAnimationFrame = () => { warnings.add("frame"); return 0; };

  const animations = new Set();
  const collect = () => { for (const a of document.getAnimations()) { if (!animations.has(a)) { a.pause(); animations.add(a); } } };
  const settle = async () => {
    await Promise.all([...document.fonts].map((f) => f.load().catch(() => {})));
    await Promise.all([...document.images].filter((i) => i.getAttribute("src")).map((i) => i.decode().catch(() => warnings.add("image"))));
  };
  const seek = (t) => {
    now = t;
    window.scene?.update?.(t);
    collect();
    for (const a of animations) a.currentTime = t * 1000;
  };

  const px = (s) => [...String(s).matchAll(/(-?[\d.]+)px/g)].reduce((n, m) => n + Math.abs(+m[1]), 0);
  /** Box around everything painted, including shadows, or null when nothing is visible. */
  const bounds = () => {
    const W = innerWidth, H = innerHeight;
    let l = W, t = H, r = 0, b = 0;
    const add = (x0, y0, x1, y1) => { l = Math.min(l, x0); t = Math.min(t, y0); r = Math.max(r, x1); b = Math.max(b, y1); };
    const visit = (el, spill) => {
      const s = getComputedStyle(el);
      if (s.display === "none" || +s.opacity === 0) return;
      if (el.shadowRoot || getComputedStyle(el, "::before").content !== "none" || getComputedStyle(el, "::after").content !== "none") return add(0, 0, W, H);
      const reach = spill + (s.filter === "none" ? 0 : px(s.filter) * 3) + (s.boxShadow === "none" ? 0 : px(s.boxShadow));
      if (s.visibility === "visible") {
        const text = [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
        const paints = text || el instanceof SVGElement || /^(IMG|CANVAS|INPUT|TEXTAREA)$/.test(el.tagName) || s.backgroundImage !== "none" || s.boxShadow !== "none"
          || !/^rgba\(.*, 0\)$/.test(s.backgroundColor) || px(s.borderWidth) > 0 || px(s.outlineWidth) > 0 && s.outlineStyle !== "none" || (s.backdropFilter ?? "none") !== "none";
        if (paints) {
          const box = el.getBoundingClientRect();
          const scale = el.offsetWidth ? Math.max(1, box.width / el.offsetWidth) : 1;
          const pad = 2 + (reach + (text ? px(s.fontSize) * 0.4 + px(s.webkitTextStrokeWidth) + (s.textShadow === "none" ? 0 : px(s.textShadow)) : 0) + (el instanceof SVGElement ? px(s.strokeWidth) : 0) + px(s.outlineWidth) + px(s.outlineOffset)) * scale;
          if (box.width || box.height || text) add(box.left - pad, box.top - pad, box.right + pad, box.bottom + pad);
        }
      }
      for (const c of el.children) visit(c, reach);
    };
    visit(document.body, 0);
    l = Math.max(0, l); t = Math.max(0, t); r = Math.min(W, r); b = Math.min(H, b);
    return r > l && b > t ? [l, t, r, b] : null;
  };

  // Fixed in place: a scene must not swap the functions the renderer calls. The renderer still checks what they return.
  Object.defineProperty(window, "cutroom", { value: Object.freeze({
    async mount(input) {
      seed = 1; sounds = []; mounting = true;
      scene = input;
      // The whole picture does not fade away to an empty background before the cut, so its exits are never reached.
      if (input.whole) { document.documentElement.classList.add("whole"); document.documentElement.style.setProperty("--duration", "9999s"); }
      await settle();
      await window.scene?.mount?.(input);
      mounting = false;
      await settle();
      seek(0);
      await settle();
      return [...warnings];
    },
    seek,
    /**
     * Plays a built-in sound at `at` seconds from the scene's start. Call it in mount, with the time at which update or the CSS shows the same thing.
     * volume goes from 0 to 1, pan from -1 (left) to 1. Sounds after the end of the scene are left out.
     */
    sound(name, at, { volume = .6, pan = 0 } = {}) {
      if (!mounting) throw new Error("cutroom.sound works in mount only: all sounds are known before the first frame");
      sounds.push({ sound: String(name), at: Number(at), volume: Number(volume), pan: Number(pan) });
    },
    /** For the renderer: what was asked for. */
    sounds: () => sounds.filter((s) => !(s.at >= scene.duration)),
    /** For each frame in [from, to): an index into `states`. Equal states look identical and are drawn once; -1 is blank. */
    scan(from, to, fps) {
      const states = [], seen = new Map(), frames = [];
      let box = null;
      // An opaque 3D picture fills the frame and moves all the time, so there is nothing to find out by drawing it twice.
      // A backdrop says so with data-loop on its root element.
      if ((document.querySelector("canvas") || "loop" in document.documentElement.dataset) && !/^rgba\(.*, 0\)$/.test(getComputedStyle(document.body).backgroundColor)) { for (let f = from; f < to; f++) frames.push(states.push(f) - 1); return { states, frames, box: [0, 0, innerWidth, innerHeight], warnings: [...warnings], opaque: true }; }
      for (let f = from; f < to; f++) {
        seek(f / fps);
        const live = document.querySelector("canvas") ? f : "";
        const key = live + document.documentElement.outerHTML + [...animations].map((a) => { const c = a.effect?.getComputedTiming(); return c ? `${c.progress}/${c.currentIteration}` : ""; });
        let i = seen.get(key);
        if (i === undefined) {
          const b = bounds();
          i = b ? states.push(f) - 1 : -1;
          seen.set(key, i);
          if (b) box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : b;
        }
        frames.push(i);
      }
      return { states, frames, box, warnings: [...warnings] };
    },
    /**
     * Moves an absolutely positioned element to the first place inside the safe area that covers neither the face nor the captions.
     * `prefer` lists places to try first: top, middle or bottom, with -left or -right added for a side. Then it tries right above and
     * below the face and captions. Returns { position, clear }; when nothing is clear it takes the least bad place.
     */
    place(el, { prefer = ["top", "bottom", "middle"], gap = 24 } = {}) {
      const { safe, width: W, height: H } = scene.format, m = gap * Math.min(W, H) / 1080, w = el.offsetWidth, h = el.offsetHeight;
      const busy = [scene.face, scene.captions].filter(Boolean).map((r) => ({ l: r.x * W, t: r.y * H, r: (r.x + r.w) * W, b: (r.y + r.h) * H }));
      const xs = { left: safe.left, right: W - safe.right - w, "": (W - w) / 2 }, ys = { top: safe.top, bottom: H - safe.bottom - h, middle: (H - h) / 2 };
      const side = prefer[0].split("-")[1] ?? "";
      const spots = [...prefer.map((name) => { const [v, s = ""] = name.split("-"); return { position: name, x: xs[s], y: ys[v] }; }),
        ...busy.flatMap((b) => [{ position: "below", x: xs[side], y: b.b + m }, { position: "above", x: xs[side], y: b.t - m - h }]).filter((s) => s.y >= safe.top && s.y + h <= H - safe.bottom)];
      const covered = (s) => busy.reduce((n, b) => n + Math.max(0, Math.min(s.x + w, b.r) - Math.max(s.x, b.l)) * Math.max(0, Math.min(s.y + h, b.b) - Math.max(s.y, b.t)), 0);
      const best = spots.reduce((a, s) => covered(s) < covered(a) - 1 ? s : a);
      Object.assign(el.style, { left: `${best.x}px`, top: `${best.y}px`, right: "auto", bottom: "auto", width: `${w}px`, translate: "none" });
      return { position: best.position, clear: covered(best) < 1 };
    },
    /**
     * Sizes and places a scene's block. `layout(room, scale)` sets its content for a height of `room` pixels; it is called again for each
     * size tried, with --u changed on `el`. Over footage the block goes to a clear place at its normal size or a little smaller, the
     * first of `prefer` when it can. As the whole picture it grows until it fills the space that captions and buttons leave, in the middle.
     */
    arrange(el, given, { position = "auto", prefer = ["top-left", "bottom-left", "top-right", "bottom-right"], sizes = [1, .85, .72], last, most = 2.6 } = {}) {
      const { safe } = scene.format, W = innerWidth, H = innerHeight, unit = Math.min(W, H) / 1080, gap = 24 * unit, cap = scene.captions && { t: scene.captions.y * H, b: (scene.captions.y + scene.captions.h) * H };
      let top = safe.top, floor = H - safe.bottom;
      if (cap) { if (cap.t + cap.b > H * .9) floor = Math.min(floor, cap.t - gap); else top = Math.max(top, cap.b + gap); }
      // Entrances move things aside at this moment, which would count as text that does not fit.
      const layout = (...a) => { el.classList.add("measured"); try { given(...a); } finally { el.classList.remove("measured"); } };
      const size = (scale, room) => {
        el.style.setProperty("--u", `${unit * scale}px`); el.style.width = ""; grown = scale; squeezed = 1;
        layout(room, scale);
        el.style.width = `${Math.ceil(el.getBoundingClientRect().width)}px`;
      };
      if (scene.whole) {
        top += gap; floor -= gap;
        // Text that had to shrink to fit its box would only get more padding from a larger size.
        const room = floor - top; let best = 1;
        for (let k = most; k >= .55; k = Math.round((k - .1) * 100) / 100) { size(k, room); if (el.offsetHeight <= room && squeezed > .9) { best = k; break; } if (k <= 1 && el.offsetHeight <= room) { best = k; break; } }
        size(best, room);
        Object.assign(el.style, { left: `${(safe.left + W - safe.right - el.offsetWidth) / 2}px`, top: `${top + (room - el.offsetHeight) * .46}px`, right: "auto", bottom: "auto", translate: "none" });
        grown = 1; return;
      }
      const room = floor - top;
      if (position === "auto") {
        let clear = false;
        for (const k of sizes) { size(k, room); clear = window.cutroom.place(el, { prefer }).clear; if (clear) break; }
        if (!clear && last) window.cutroom.place(el, { prefer: last });
      } else {
        size(1, room);
        el.style.top = `${{ top, middle: top + (room - el.offsetHeight) / 2, bottom: floor - el.offsetHeight }[position]}px`;
      }
      grown = 1;
    },
    /** Fills an element with a span for each word and returns them, for words that move one by one. Line breaks in the text stay. */
    words(el, text) {
      const spans = [];
      el.replaceChildren(...String(text).trim().split(/\s*\n\s*/).flatMap((line, i) => [...(i ? [document.createElement("br")] : []), ...line.split(/\s+/).filter(Boolean).flatMap((word) => {
        const span = document.createElement("span");
        span.textContent = word;
        spans.push(span);
        return [span, " "];
      })]));
      return spans;
    },
    /** Shrinks an element's font until it fits. Sizes default to the space of its parent. */
    fit(el, { width = el.parentElement.clientWidth, height = Infinity, min = 12 } = {}) {
      let size = parseFloat(getComputedStyle(el).fontSize);
      const first = size;
      height *= Math.max(1, grown);
      for (let i = 0; i < 60 && size > min && (el.scrollWidth > width + 1 || el.scrollWidth > el.clientWidth + 1 || el.offsetHeight > height + 1); i++) {
        size = Math.max(min, size * 0.95);
        el.style.fontSize = `${size}px`;
      }
      squeezed = Math.min(squeezed, size / first);
      return size;
    },
  }) });
})();
