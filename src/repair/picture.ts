import type { Media } from "../core/schema.ts";
import { toSdr } from "../analyze/video.ts";

/** The picture scaled and in ordinary colours, exactly as the renderer sees it. `source` may be the preview copy, which is already SDR. */
export const pictureFilter = (media: Media, source: string, w: number, h: number, flags = "bicubic") => media.hdr && source === media.path
  ? `scale=${w}:${h}:flags=${flags},setsar=1,${toSdr(true)}format=yuv420p`
  : `scale=${w}:${h}:flags=${flags}:out_color_matrix=bt709:out_range=tv,setsar=1,format=yuv420p`;
