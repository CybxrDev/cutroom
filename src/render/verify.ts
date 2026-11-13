// Stress check with known answers: node src/render/verify.ts [draft|final]. Prints one line per check; exits 1 on failure.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const home = process.env.CUTROOM_HOME = mkdtempSync(join(tmpdir(), "cutroom-verify-"));
const { Timeline } = await import("../core/schema.ts");
const { measureLoudness, renderTimeline } = await import("./index.ts");
const { watchMemory } = await import("./memory.ts");
const fx = await import("./fixtures.ts");

let failed = false;
const check = (name: string, ok: boolean, detail: string) => { failed ||= !ok; console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`); };
try {
  const quality = process.argv[2] === "final" ? "final" : "draft", at = (f: string) => join(home, f);
  await fx.flashBeep(at("a.mp4"), { seconds: 40, size: "1920x1080" });
  await fx.flashBeep(at("b.mp4"), { seconds: 40, size: "1280x720", fps: 60 });
  await fx.flashBeep(at("c.mkv"), { seconds: 40, size: "720x1280", fps: 24 });
  const id = await fx.project("verify", { a: { path: at("a.mp4") }, b: { path: at("b.mp4") }, c: { path: at("c.mkv") } });
  const main = Array.from({ length: 120 }, (_, i) => {
    const start = (i * 7.31) % 37, speed = [1, 1, 1, 1.5, 1, 2][i % 6]!;
    return { id: `k${i}`, mediaId: "abc"[i % 3]!, in: start, out: start + 0.37 + (i % 5) * 0.21, speed, layout: { type: ["fill", "fit", "fill"][i % 3]! } };
  });
  const t = Timeline.parse({ schema: 1, format: { width: 1080, height: 1920, fps: 30 }, main, captions: { enabled: false }, overlays: [{ id: "t", type: "scene", scene: "title-pop", at: { t: 5 }, duration: 2.5, props: { title: "One hundred cuts" } }] });
  const memory = watchMemory(), started = performance.now(), stages = new Map<string, number>();
  const r = await renderTimeline(id, t, at("out.mp4"), { quality, faces: async () => undefined, report: (_, s) => { if (s && !stages.has(s)) stages.set(s, performance.now()); } }), took = (performance.now() - started) / 1000, peak = memory();
  const d = await fx.detect(r.file), want = fx.expectedFlashes(t), loud = await measureLoudness(["-i", r.file]);
  const v = fx.worst(want, d.flashes), a = fx.worst(want, d.beeps);
  check("frames", d.pts.length === Math.round(r.duration * 30) && d.pts.every((p, i) => Math.abs(p - i / 30) < 0.001), `${d.pts.length} evenly spaced over ${r.duration.toFixed(1)}s from ${main.length} clips`);
  check("picture timing", v < 0.045, `worst ${(v * 1000).toFixed(0)}ms over ${want.length} flashes`);
  check("sound timing", a < 0.03, `worst ${(a * 1000).toFixed(0)}ms`);
  check("loudness", Math.abs(loud.lufs! + 14) < 1 && loud.peak <= -1, `${loud.lufs} LUFS, ${loud.peak} dBTP`);
  check("memory", peak < 2500, `${peak}MB peak for the whole process tree`);
  console.log(`INFO ${[...stages].map(([s, from], i, all) => `${s} ${(((all[i + 1]?.[1] ?? started + took * 1000) - from) / 1000).toFixed(1)}s`).join(", ")}`);
  console.log(`INFO ${quality} render took ${took.toFixed(1)}s, ${(took / r.duration).toFixed(2)}x the output length`);
} finally { rmSync(home, { recursive: true, force: true }); }
process.exitCode = failed ? 1 : 0;
