import { z } from "zod";

/** All times are seconds. "Source time" is within a media file, "output time" is within the edit. */
const seconds = z.number().nonnegative();
const id = z.string().regex(/^[a-zA-Z0-9][\w-]{0,63}$/, "use letters, digits, - and _");
/** Normalized to the frame: 0..1, origin top left. */
export const Rect = z.object({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  w: z.number().gt(0).max(1), h: z.number().gt(0).max(1),
});

export const Word = z.object({
  id: z.string(), text: z.string(), start: seconds, end: seconds,
  confidence: z.number().min(0).max(1).optional(), filler: z.boolean().optional(),
});
export const Phrase = z.object({
  id: z.string(), start: seconds, end: seconds, text: z.string(),
  wordIds: z.array(z.string()),
  /** Phrases sharing a takeGroup are repeated attempts at the same line. */
  takeGroup: z.string().optional(),
});
export const Transcript = z.object({
  mediaId: id, language: z.string(), model: z.string(),
  words: z.array(Word), phrases: z.array(Phrase),
});

export const Media = z.object({
  id, path: z.string(), kind: z.enum(["video", "audio", "image"]), name: z.string(),
  duration: seconds, width: z.number().int().optional(), height: z.number().int().optional(),
  fps: z.number().optional(), hasAudio: z.boolean(), hdr: z.boolean().default(false),
  /** Set when a file has more than one audio track, such as OBS with microphone and game apart. index counts audio tracks from 0. */
  audioTracks: z.array(z.object({ index: z.number().int().min(0), title: z.string().optional() })).optional(),
  /** The track analysis found the speech on; transcription uses it. */
  voiceTrack: z.number().int().min(0).optional(),
  role: z.enum(["talking", "gameplay", "screen", "broll", "music", "sfx", "other"]).default("other"),
  attribution: z.object({
    source: z.string(), url: z.string().optional(), author: z.string().optional(),
    license: z.string(), creditRequired: z.boolean(),
  }).optional(),
});

export const Layout = z.discriminatedUnion("type", [
  /** Cover the frame. focus "auto" follows the detected face, else centre. */
  z.object({ type: z.literal("fill"), focus: z.union([z.literal("auto"), z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })]).default("auto") }),
  z.object({ type: z.literal("fit"), background: z.enum(["blur", "style"]).default("blur"),
    /** 0 shows the whole picture, 1 fills the frame; between them the picture is cropped part of the way, around focus. */
    amount: z.number().min(0).max(1).default(0),
    focus: z.union([z.literal("auto"), z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })]).default("auto") }),
  /** Two sources stacked, or side by side in landscape. Crops are regions of each source. */
  z.object({ type: z.literal("split"), ratio: z.number().min(0.2).max(0.8).default(0.5), primaryCrop: Rect.optional(), secondaryCrop: Rect.optional() }),
  z.object({ type: z.literal("pip"), rect: Rect, primaryCrop: Rect.optional(), secondaryCrop: Rect.optional(), radius: z.number().min(0).max(0.5).default(0.08),
    /** Light ring around the inset, as a part of its shorter side. A round inset (radius 0.5) is also framed close on the face. */
    border: z.number().min(0).max(0.1).optional() }),
]);

/** Name of a look in the project's assets, written by Cutroom from the user's .cube file. */
export const LookFile = z.string().regex(/^look-[a-z0-9-]{1,80}\.cube$/);
const knob = (limit: number) => z.number().min(-limit).max(limit).default(0);
/** Light and colour of one picture. exposure is in stops; the others go from -1 to 1. */
export const Grade = z.object({
  exposure: knob(2), contrast: knob(1), saturation: knob(1), /** Blue to orange. */ warmth: knob(1), /** Green to magenta. */ tint: knob(1),
  look: z.object({ file: LookFile, strength: z.number().min(0).max(1).default(1) }).optional(),
});
export const Repair = z.object({
  grade: Grade.optional(),
  steady: z.enum(["gentle", "normal", "strong"]).optional(),
  /** Takes away what is behind a person, or a plain coloured screen. */
  cut: z.object({
    what: z.enum(["person", "screen"]),
    screen: z.object({ colour: z.string().regex(/^#[0-9a-f]{6}$/i), similarity: z.number().min(0.01).max(0.5), blend: z.number().min(0.01).max(0.5) }).optional(),
    /** What is seen instead. Neither: the style's backdrop. An inset lets the picture under it through. */
    mediaId: id.optional(), in: seconds.default(0), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  }).optional(),
});

export const Clip = z.object({
  id, mediaId: id, in: seconds, out: seconds,
  speed: z.number().min(0.25).max(8).default(1),
  volume: z.number().min(0).max(4).default(1),
  /** Audio track index to volume, on top of volume. Unlisted tracks play at 1. When set, tracks are always mixed individually. */
  trackVolumes: z.record(z.string().regex(/^\d{1,2}$/), z.number().min(0).max(4)).optional(),
  layout: Layout.default({ type: "fill", focus: "auto" }),
  /** Second picture for split and pip. Omit mediaId to reuse this clip's media. */
  secondary: z.object({ mediaId: id.optional(), in: seconds.optional(), volume: z.number().min(0).max(4).default(0), repair: Repair.optional() }).optional(),
  /** For the picture of mediaId; the second picture has its own. */
  repair: Repair.optional(),
  /** The picture stands still at `in`, without sound, for as long as `out` says. */
  freeze: z.boolean().optional(),
  /** Moments to put on the music, in source time of mediaId. They change nothing by themselves: "beat" reads them. Pieces of one clip all hold the whole list. */
  hits: z.array(z.object({ at: seconds, strong: z.boolean().optional(),
    /** Faster up to this moment and slower after it. */ ramp: z.boolean().optional(),
    /** Marked by the user in Studio. */ user: z.boolean().optional(),
    /** Older edits: see pace. */ speed: z.number().min(0.25).max(8).optional() })).max(40).optional(),
  /** The clip's own speed, kept while "beat" plays its pieces at others. */
  pace: z.number().min(0.25).max(8).optional(),
  zoom: z.object({ from: z.number().min(1).max(4), to: z.number().min(1).max(4), ease: z.enum(["linear", "smooth", "snap"]).default("smooth") }).optional(),
  transitionIn: z.object({ /** "move" carries a speaker from the full frame to their inset or back; between other clips it is a fade. */
    type: z.enum(["fade", "slide", "wipe", "zoom", "flash", "whip", "blur", "move"]), duration: z.number().min(0.05).max(2) }).optional(),
}).refine((c) => c.out > c.in, { message: "clip out must be after in", path: ["out"] });

export const Anchor = z.union([
  z.strictObject({ t: seconds }),
  z.strictObject({ clip: id, offset: z.number().default(0) }),
  /** Follows a spoken word; dropped with a warning if that word is cut. */
  z.strictObject({ mediaId: id, word: z.string(), offset: z.number().default(0),
    /** Which use of the word, when the footage appears more than once. Without it, or when that clip no longer has the word: the first use. */
    clip: id.optional() }),
]);

const overlayBase = {
  id, at: Anchor, duration: z.number().gt(0), layer: z.number().int().default(0),
  /** The word the overlay was asked to last through. Duration is what plays; whoever changes the cut recomputes it from this. */
  until: z.strictObject({ mediaId: id, word: z.string(), clip: id.optional() }).optional(),
  /** Drawn behind the person in the footage. */
  behind: z.boolean().optional(),
};
export const Overlay = z.discriminatedUnion("type", [
  z.object({ ...overlayBase, type: z.literal("scene"), scene: id, props: z.record(z.string(), z.unknown()).default({}),
    /** Of the sounds the scene makes by itself. Without it the style decides. */
    volume: z.number().min(0).max(4).optional() }),
  z.object({
    ...overlayBase, type: z.literal("media"), mediaId: id, in: seconds.default(0),
    /** Omit rect to cover the full frame. */
    rect: Rect.optional(), fit: z.enum(["cover", "contain"]).default("cover"),
    volume: z.number().min(0).max(4).default(0), motion: z.enum(["none", "push-in", "pull-out", "pan"]).default("none"),
    enter: z.enum(["cut", "fade", "pop", "slide"]).default("cut"), exit: z.enum(["cut", "fade", "pop", "slide"]).default("cut"),
  }),
]);

export const Captions = z.object({
  enabled: z.boolean().default(true), preset: id.default("bold-pop"),
  /** upper: below the top, over the chest of a standing figure or above a face; top: at the edge of the safe area. */
  position: z.enum(["top", "upper", "middle", "lower"]).default("lower"),
  maxWords: z.number().int().min(1).max(12).default(4),
  hideFillers: z.boolean().default(true),
  emphasize: z.array(z.string()).default([]),
  /** Word id, qualified as mediaId:wordId, to corrected text. */
  corrections: z.record(z.string(), z.string()).default({}),
  /** Word id, qualified as mediaId:wordId, or a plain word, to its meaning, which the style turns into a colour. "none" undoes a colour the style would choose. */
  tones: z.record(z.string(), z.enum(["good", "bad", "name", "none"])).optional(),
});

export const Audio = z.object({
  targetLufs: z.number().min(-30).max(-8).default(-14),
  denoise: z.boolean().default(false),
  music: z.array(z.object({ id, mediaId: id, at: Anchor, in: seconds.default(0), duration: z.number().gt(0).optional(), volume: z.number().min(0).max(2).default(0.25), duck: z.boolean().default(true), fade: seconds.default(1) })).default([]),
  sfx: z.array(z.object({ id, sound: z.string(), at: Anchor, volume: z.number().min(0).max(4).default(0.6) })).default([]),
  /** Spoken words that are not heard. Their captions are changed through corrections. */
  masks: z.array(z.object({ mediaId: id, word: z.string(), sound: z.enum(["bleep", "mute"]).default("bleep"),
    /** The word as it was transcribed when it was masked. Another word at this id means that the transcript is another one. */
    text: z.string().optional() })).optional(),
  /** Texts that must not be heard or read anywhere, also in footage added later. kept: words, as mediaId:wordId, that the user chose to leave. */
  hidden: z.array(z.object({ text: z.string().min(1), sound: z.enum(["bleep", "mute"]).default("bleep"), kept: z.array(z.string()).optional() })).optional(),
});

export const Timeline = z.object({
  schema: z.literal(1),
  format: z.object({ id: id.optional(), width: z.number().int().min(16).multipleOf(2), height: z.number().int().min(16).multipleOf(2), fps: z.number().min(1).max(120) }),
  style: id.default("clean"),
  main: z.array(Clip).min(1),
  overlays: z.array(Overlay).default([]),
  captions: Captions.prefault({}),
  audio: Audio.prefault({}),
});

export const Note = z.object({
  id, start: seconds, end: seconds.optional(), rect: Rect.optional(), text: z.string().min(1),
  status: z.enum(["open", "addressed", "dismissed"]).default("open"),
  addressedIn: z.number().int().optional(), reply: z.string().optional(), createdAt: z.string(),
  /** Set when the user changes the note, so an answer to the old wording can be refused. */
  editedAt: z.string().optional(),
});
export const Version = z.object({ n: z.number().int().min(1), createdAt: z.string(), summary: z.string(), render: z.object({ file: z.string(), quality: z.enum(["draft", "final"]) }).optional() });
export const Output = z.object({ id, title: z.string(), versions: z.array(Version) });
export const Project = z.object({
  schema: z.literal(1), id, title: z.string(), createdAt: z.string(),
  media: z.array(Media), outputs: z.array(Output), rules: z.array(z.string()).default([]),
});

export type Rect = z.infer<typeof Rect>;
export type Word = z.infer<typeof Word>;
export type Phrase = z.infer<typeof Phrase>;
export type Transcript = z.infer<typeof Transcript>;
export type Media = z.infer<typeof Media>;
export type Layout = z.infer<typeof Layout>;
export type Grade = z.infer<typeof Grade>;
export type Repair = z.infer<typeof Repair>;
export type Clip = z.infer<typeof Clip>;
export type Hit = NonNullable<Clip["hits"]>[number];
export type Anchor = z.infer<typeof Anchor>;
export type Overlay = z.infer<typeof Overlay>;
export type Timeline = z.infer<typeof Timeline>;
export type Note = z.infer<typeof Note>;
export type Version = z.infer<typeof Version>;
export type Output = z.infer<typeof Output>;
export type Project = z.infer<typeof Project>;
