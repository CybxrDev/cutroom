import { execFileSync } from "node:child_process";

/** Largest total memory of this process and everything it started, in MB. */
export function watchMemory() {
  let peak = 0;
  const timer = setInterval(() => {
    const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss="]).toString().trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number) as [number, number, number]);
    const family = new Set([process.pid]);
    for (let grew = true; grew;) { grew = false; for (const [pid, parent] of rows) if (family.has(parent) && !family.has(pid)) { family.add(pid); grew = true; } }
    peak = Math.max(peak, rows.filter(([pid]) => family.has(pid)).reduce((n, r) => n + r[2], 0) / 1024);
  }, 400);
  return () => { clearInterval(timer); return Math.round(peak); };
}
