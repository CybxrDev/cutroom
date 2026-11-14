import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const dirs = [process.env.CUTROOM_FFMPEG_DIR, "/opt/homebrew/opt/ffmpeg-full/bin", "/usr/local/opt/ffmpeg-full/bin"];
const tool = (name: string) => dirs.filter((d) => d).map((d) => `${d}/${name}`).find((f) => existsSync(f)) ?? name;
export const FFMPEG = tool("ffmpeg");
export const FFPROBE = tool("ffprobe");

/** Put before every `-i` (and every ffprobe) of a file that came from outside Cutroom. Leaves out demuxers that open other
 * files or addresses named inside the file (concat, hls, dash, sdp, imf) and those that turn any text into a picture (tty). */
export const SAFE_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", [
  "mov", "matroska", "avi", "mpegts", "mpeg", "mxf", "asf", "flv", "dv", "ogg", "wav", "w64", "mp3", "flac", "aac", "ac3", "eac3", "aiff", "caf", "amr",
  "gif", "gif_pipe", "png_pipe", "apng", "jpeg_pipe", "mjpeg", "image2", "webp", "webp_pipe", "webp_anim", "bmp_pipe", "tiff_pipe",
].join(",")] as const;

export type RunOptions = { signal?: AbortSignal; onStderr?: (line: string) => void; cwd?: string; env?: NodeJS.ProcessEnv };
/** Runs a program with an argument array (never a shell). Rejects with the tail of stderr. */
export function run(cmd: string, args: string[], o: RunOptions = {}): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], signal: o.signal, cwd: o.cwd, env: o.env ?? process.env });
    const out: Buffer[] = [];
    let err = "", partial = "";
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      err = (err + s).slice(-200_000);
      const lines = (partial + s).split(/[\r\n]+/);
      partial = lines.pop() ?? "";
      if (o.onStderr) lines.forEach(o.onStderr);
    });
    child.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`${cmd} is not installed. Run "cutroom doctor".`) : e));
    child.on("close", (code) => code === 0 ? resolve({ stdout: Buffer.concat(out), stderr: err }) : reject(new Error(`${cmd} exited with ${code}: ${err.trim().split("\n").slice(-12).join("\n")}`)));
  });
}
/** Runs ffmpeg; progress is the fraction of totalSeconds written. */
export const ffmpeg = (args: string[], o: RunOptions & { totalSeconds?: number; onProgress?: (f: number) => void } = {}) =>
  run(FFMPEG, ["-hide_banner", "-nostdin", "-y", ...args], {
    ...o,
    onStderr: (line) => {
      o.onStderr?.(line);
      const m = /time=(\d+):(\d+):([\d.]+)/.exec(line);
      if (m && o.totalSeconds) o.onProgress?.(Math.min(1, (+m[1]! * 3600 + +m[2]! * 60 + +m[3]!) / o.totalSeconds));
    },
  });
