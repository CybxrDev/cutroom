import { open } from "node:fs/promises";
import { FFPROBE, run } from "../core/ffmpeg.ts";

/** Container by content -> file extension and the only ffmpeg demuxers allowed to read it. */
const FORMATS = {
  mp4: "mov", mkv: "matroska", ogv: "ogg", ogg: "ogg", avi: "avi", gif: "gif", jpg: "jpeg_pipe,image2,mjpeg", png: "png_pipe,apng", webp: "webp_pipe,webp,webp_anim", avif: "mov", heic: "mov",
  bmp: "bmp_pipe", tiff: "tiff_pipe", mp3: "mp3", wav: "wav", flac: "flac", aac: "aac",
} as const;
export type Extension = keyof typeof FORMATS;
const MAX_PIXELS = 120e6;

/** Names a file by its first bytes. Playlists, SVG, HTML, archives and anything unknown give undefined. */
export function sniff(b: Buffer): Extension | undefined {
  const at = (i: number, s: string) => b.subarray(i, i + s.length).equals(Buffer.from(s, "latin1"));
  if (at(4, "ftyp")) {
    const brand = b.toString("latin1", 8, 12);
    return /^avi[fs]$/.test(brand) ? "avif" : /^(hei[cxms]|mif1|msf1)$/.test(brand) ? "heic" : "mp4";
  }
  if (at(0, "\x1a\x45\xdf\xa3")) return "mkv";
  if (at(0, "OggS")) return "ogv";
  if (at(0, "\xff\xd8\xff")) return "jpg";
  if (at(0, "\x89PNG\r\n\x1a\n")) return "png";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "gif";
  if (at(0, "RIFF")) return at(8, "WEBP") ? "webp" : at(8, "AVI ") ? "avi" : at(8, "WAVE") ? "wav" : undefined;
  if (at(0, "BM") && b.readUInt32LE(6) === 0) return "bmp";
  if (at(0, "II*\0") || at(0, "MM\0*")) return "tiff";
  if (at(0, "fLaC")) return "flac";
  if (at(0, "ID3") || (b[0] === 0xff && [0xfb, 0xf3, 0xf2, 0xfa].includes(b[1]!))) return "mp3";
  if (b[0] === 0xff && (b[1] === 0xf1 || b[1] === 0xf9)) return "aac";
  return undefined;
}

/**
 * Decides whether a downloaded file is the media it claims to be, before anything else opens it. ffmpeg would otherwise follow
 * playlists and scripts to other files and addresses, so it may use only the demuxer that matches the content, and only this file.
 */
export async function verifyMedia(file: string, signal?: AbortSignal): Promise<Extension> {
  const handle = await open(file, "r"), head = Buffer.alloc(512);
  try { await handle.read(head, 0, 512, 0); } finally { await handle.close(); }
  const ext = sniff(head);
  if (!ext) {
    const text = head.toString("latin1");
    if (/<svg|<!DOCTYPE svg/i.test(text)) throw new Error("SVG files are not accepted because they can hold scripts and links. Use a PNG version of the picture.");
    throw new Error(/^\s*</.test(text) ? "The link gave a web page or text, not a media file." : "The link did not give a picture, video or sound file that Cutroom accepts.");
  }
  type Probe = { streams?: { codec_type?: string; width?: number; height?: number; disposition?: { attached_pic?: number } }[] };
  let probe: Probe;
  try {
    probe = JSON.parse((await run(FFPROBE, ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", FORMATS[ext], "-show_streams", "-of", "json", "-i", file], signal ? { signal } : {})).stdout.toString()) as Probe;
  } catch { throw new Error("The downloaded file is damaged, or is not the kind of media its content claims to be."); }
  const streams = (probe.streams ?? []).filter((s) => s.codec_type === "audio" || (s.codec_type === "video" && s.width && s.height));
  if (!streams.length) throw new Error("The downloaded file has no picture or sound.");
  if (streams.some((s) => (s.width ?? 0) * (s.height ?? 0) > MAX_PIXELS)) throw new Error("The picture is too large to open safely (over 120 megapixels). Use a smaller version.");
  // Ogg holds both. A cover picture does not make it a video.
  return ext === "ogv" && !streams.some((s) => s.codec_type === "video" && !s.disposition?.attached_pic) ? "ogg" : ext;
}
