import { z } from "zod";
import type { Media, Transcript } from "../core/schema.ts";

const Range = z.object({ start: z.number(), end: z.number() });
export const Analysis = z.object({
  mediaId: z.string(), duration: z.number(),
  /** 720p-class SDR H.264 with upright pixels, constant frame rate and the same time origin as the source. Absent for audio and images. */
  proxy: z.string().optional(),
  /** Quiet stretches of at least 0.3s, from audio energy. */
  silences: z.array(Range),
  /** Stretches a voice detector heard as speech; empty for music or silence. */
  speech: z.array(Range),
  /** Source times where a new shot starts (0 is not listed). */
  shots: z.array(z.number()),
  /** Best moments by loudness and motion relative to the rest of the file, best first. Not a judgement of content: read warnings for how far to trust them. */
  highlights: z.array(Range.extend({ peak: z.number(), score: z.number(), reasons: z.array(z.string()) })),
  /** Audio track the transcript, silences and speech come from. */
  voiceTrack: z.number().int().optional(),
  warnings: z.array(z.string()),
});
export type Analysis = z.infer<typeof Analysis>;

export type AnalyzeOptions = {
  /** "turbo" (default), "small" (faster, less accurate) or a full mlx-community repo id. Omitted: an existing transcript is kept whatever model made it.
   * Changing models numbers the words afresh, so overlays anchored to words in earlier edits may move or vanish. */
  model?: string;
  signal?: AbortSignal;
  report?: (progress: number, stage?: string) => void;
};
/** transcript is present, possibly with no words, whenever the media has audio. */
export type AnalyzeResult = { media: Media; analysis: Analysis; transcript?: Transcript };

export type ContactSheet = { file: string; times: number[]; columns: number; rows: number };

/** Normalized box, origin top left, in the upright frame (same orientation as Media.width/height). */
export type FaceSample = { t: number; x: number; y: number; w: number; h: number; score: number };
export type FaceTrack = {
  mediaId: string;
  /** Seconds between samples. */
  step: number;
  /** One main subject, smoothed, in time order. Times with no face are missing: hold the previous position. */
  samples: FaceSample[];
  /** Times where the subject jumps (shot change or another person): cut the crop there instead of panning. */
  cuts: number[];
};
