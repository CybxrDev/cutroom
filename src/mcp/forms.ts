/** The simple forms a caller writes. They are turned into a timeline by build.ts. Kept flat: some clients mishandle nested unions. */
import { z } from "zod";
import { SFX } from "../render/sfx.ts";

/** Seconds, or a phrase or word id. Numbers sent as text are fine. */
export const When = z.union([z.number(), z.string()]);
const Box = z.array(z.number().min(0).max(1)).length(4);

const knob = () => z.number().min(-1).max(1).optional();
export const ColorForm = z.strictObject({
  exposure: z.number().min(-2).max(2).optional(), contrast: knob(), saturation: knob(), warmth: knob(), tint: knob(),
  look: z.string().optional(), look_strength: z.number().min(0).max(1).optional(),
});
export type ColorForm = z.infer<typeof ColorForm>;
export const ClipForm = z.strictObject({
  media: z.string().optional().describe("Media id such as m1. Default: same as the previous clip"),
  from: When.optional().describe('Phrase or word id ("p12", "w340"), or source seconds'),
  to: When.optional().describe("End, inclusive for ids. Default: the end of `from`'s phrase or word"),
  tighten: z.boolean().optional().describe("Cut fillers and long pauses inside. Default: true for ids, false for seconds"),
  speed: z.number().min(0.25).max(8).optional(),
  volume: z.number().min(0).max(4).optional(),
  game_volume: z.number().min(0).max(4).optional().describe("Lowers the game against the voice in one recording with separate audio tracks. For a separate game file use second.volume"),
  zoom: z.string().optional().describe('"in" or "out" (slow), "punch" (closer), "snap" (quick jump closer), "none", or scales such as "1-1.4"'),
  hits: z.array(z.strictObject({ at: z.number(), strong: z.boolean().optional(), ramp: z.boolean().optional() })).optional(),
  transition: z.enum(["none", "fade", "slide", "wipe", "zoom", "flash", "whip", "blur", "move"]).optional().describe("Into this clip. Default none: a hard cut. move: the presenter shrinks into the corner or grows back; comes by itself between fill and corner"),
  layout: z.enum(["fill", "medium", "fit", "split", "pip", "corner"]).optional().describe("fill: crop to the frame, following the face. medium: a nearly square crop around the face on a blurred background, for a face too big in fill. fit: whole picture on that background. split: this clip above (or left of) `second`. pip: this clip as a small inset over `second`, for a facecam over gameplay. corner: the same as a circle, for a presenter over a screen recording"),
  second: z.strictObject({
    media: z.string().optional().describe("Default: this clip's own file, in sync"),
    from: z.number().min(0).optional().describe("Source seconds at the start of this clip. Default: in step, or carrying on from the previous clip that used it"),
    sync: z.boolean().optional().describe("Keep both recordings in step, so every cut is made in both. Default: true when they were recorded together"),
    crop: Box.optional(), volume: z.number().min(0).max(4).optional().describe("Default: low under speech"),
    scene: z.string().optional().describe("Scene shown over this clip for as long as it lasts, alone or on top of media"),
    props: z.record(z.string(), z.unknown()).optional().describe("Scene props"),
  }).optional().describe("The other picture, for split and pip, or the picture of a narration that is sound only: footage, an image or a scene"),
  crop: Box.optional().describe("Region of this clip to show in split or pip, as [x, y, width, height] from 0 to 1"),
  box: Box.optional().describe("Where the pip inset sits in the frame"),
  ratio: z.number().min(0.2).max(0.8).optional().describe("Share of a split this clip gets"),
  focus: z.array(z.number().min(0).max(1)).length(2).optional().describe("Fixed crop centre [x, y] for fill or medium, instead of the face"),
  background: z.enum(["blur", "style"]).optional().describe("Behind fit or medium: the picture blurred, or the style's moving backdrop"),
  color: ColorForm.optional().describe("Corrects light and colour: exposure (-2 to 2), contrast, saturation, warmth, tint (-1 to 1), look (path of a .cube file), look_strength (0 to 1). Get values from try_repair. {} removes it"),
  steady: z.enum(["none", "gentle", "normal", "strong"]).optional().describe("Steadies a shaky camera, not gameplay. Test with try_repair"),
  cutout: z.enum(["none", "person", "screen"]).optional().describe("Removes what is behind a person, or a green or blue screen. Test with try_repair"),
  backdrop: z.string().optional().describe('With cutout: media id ("m3", "m3@12" from 12s), "#rrggbb" or "style" (default)'),
  amount: z.number().min(0).max(1).optional().describe("With fit: how far to crop in, 0 (whole picture) to 1 (fill). medium is 0.5"),
});
export type ClipForm = z.infer<typeof ClipForm>;

const at = When.describe('When: "p12" or "w340" (as it is said), "c3" (clip start), either with an offset like "p12+0.5", or output seconds. Footage used twice: "c3:p12" names the clip');
export const OverlayForm = z.strictObject({
  scene: z.string().optional().describe("Scene id from `library`. Give scene or media"),
  props: z.record(z.string(), z.unknown()).optional().describe("Scene props"),
  media: z.string().optional().describe("Media id, for b-roll or an image"),
  at,
  until: When.optional().describe("End, same forms as at: the end of that phrase, word or clip. Or give seconds"),
  seconds: z.number().positive().optional(),
  from: z.number().min(0).optional().describe("Media start, in source seconds"),
  box: Box.optional().describe("[x, y, width, height] from 0 to 1. Default: full frame"),
  fit: z.enum(["cover", "contain"]).optional(),
  motion: z.enum(["none", "push-in", "pull-out", "pan"]).optional(),
  enter: z.enum(["cut", "fade", "pop", "slide"]).optional(), exit: z.enum(["cut", "fade", "pop", "slide"]).optional(),
  volume: z.number().min(0).max(4).optional().describe("Media: default 0, silent. Scene: of the sounds it makes itself; default 1, less or none in calm styles; 0 is off"),
  layer: z.number().int().optional(),
  behind: z.boolean().optional().describe("Behind the person in the footage"),
});
export type OverlayForm = z.infer<typeof OverlayForm>;
export const MusicForm = z.strictObject({
  media: z.string(), at: When.optional().describe("Default 0"), from: z.number().min(0).optional(), seconds: z.number().positive().optional().describe("Default: to the end"),
  volume: z.number().min(0).max(2).optional().describe("Default 0.25"), duck: z.boolean().optional().describe("Lower it under speech. Default true"), fade: z.number().min(0).optional(),
});
export type MusicForm = z.infer<typeof MusicForm>;
export const SfxForm = z.strictObject({ sound: z.string().describe(`${SFX.join(", ")}, or a media id`), at, volume: z.number().min(0).max(4).optional() });
export type SfxForm = z.infer<typeof SfxForm>;
export const CaptionsForm = z.strictObject({
  enabled: z.boolean().optional(), preset: z.string().optional().describe("Caption scene from `library`"),
  position: z.enum(["top", "upper", "middle", "lower"]).optional().describe("upper: above faces in a short"), max_words: z.number().int().min(1).max(12).optional(),
  hide_fillers: z.boolean().optional(),
  emphasize: z.array(z.string()).optional().describe("Spoken words or word ids to highlight"),
  colors: z.record(z.string(), z.enum(["good", "bad", "name", "none"])).optional().describe('Colour by meaning, by word or word id: {"stolen": "bad", "$4,000": "good"}. Preset meaning-pop; style story-short colours by itself'),
  fix: z.record(z.string(), z.string()).optional().describe('Spelling fixes, by word id or by misheard word: {"w12": "Cutroom", "cutrum": "Cutroom"}'),
});
export type CaptionsForm = z.infer<typeof CaptionsForm>;

export const OPS = ["insert", "replace", "remove", "move", "trim", "cut", "change", "add", "set", "freeze", "beat"] as const;
export const Operation = z.strictObject({
  op: z.enum(OPS),
  ids: z.array(z.string()).optional().describe('Clip, overlay, music or sfx ids. "c3" means the whole clip with all its pieces'),
  after: z.string().optional().describe('A clip id, "start" or "end"'),
  clips: z.array(ClipForm).optional(),
  from: When.optional(), to: When.optional(),
  start: z.number().optional(), end: z.number().optional(),
  overlays: z.array(OverlayForm).optional(), music: z.array(MusicForm).optional(), sfx: z.array(SfxForm).optional(),
  set: z.record(z.string(), z.unknown()).optional(),
  at: When.optional(), seconds: z.number().min(0.1).max(30).optional(),
});
export type Operation = z.infer<typeof Operation>;
/** Speeds that players and platforms take. */
export const Fps = z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).describe("Default 30. 60 for gameplay recorded at 60");
export const SetEdit = z.strictObject({
  style: z.string().optional(), format: z.string().optional(), fps: Fps.optional(), captions: CaptionsForm.optional(),
  denoise: z.boolean().optional(), loudness: z.number().min(-30).max(-8).optional(),
  mask: z.strictObject({ words: z.array(z.string()).min(1), sound: z.enum(["bleep", "mute", "none"]).optional() }).optional(),
});
