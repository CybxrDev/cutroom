/** JSON shapes shared by the Studio server and its browser app. */
import type { FolderState } from "../core/folder.ts";
import type { Note, Rect } from "../core/schema.ts";

export type Quality = "draft" | "final";
export type RenderState = { status: "queued" | "running" | "failed"; progress: number; stage: string; error?: string };
export type VersionSummary = {
  n: number; createdAt: string; summary: string; openNotes: number;
  /** Set once a rendered file exists on disk. The url changes when the file does. */
  video?: { url: string; poster: string; quality: Quality };
  rendering?: RenderState;
  /** Where the files for posting are, once they were made. */
  published?: string;
};
export type OutputSummary = { id: string; title: string; versions: VersionSummary[] };
export type ProjectSummary = { id: string; title: string; createdAt: string; mediaCount: number; outputs: OutputSummary[]; error?: string };
export type Library = { home: string; canRender: boolean; projects: ProjectSummary[] };

export type ClipView = { id: string; mediaId: string; name: string; start: number; end: number; in: number; out: number; speed: number; layout: string };
export type LaneItem = { id: string; label: string; kind: "scene" | "media" | "music" | "sfx"; start: number; end: number };
export type WordView = { key: string; text: string; start: number; end: number; clipId: string; filler: boolean };
export type VersionView = {
  projectId: string; outputId: string; n: number;
  width: number; height: number; fps: number; duration: number;
  clips: ClipView[]; overlays: LaneItem[]; audio: LaneItem[]; words: WordView[];
  /** Media used in the edit that has no transcript, so the app can explain missing words. */
  untranscribed: string[];
  /** Overlays whose anchor was cut. */
  dropped: string[];
  /** The sound of the rendered file as a picture, stretched over its whole length. */
  wave?: { url: string };
  strip?: { url: string; count: number; columns: number; rows: number };
};
export type NoteView = Note & { version: number };
/** A moment the user wants on the music. `t` is where it falls in this version; the mark itself belongs to the footage. */
export type HitView = { id: string; t: number; clip: string; strong?: boolean };
export type HitAnswer = { hits: HitView[]; /** The mark that was just made or moved. */ id?: string };
export type NoteDraft = { start: number; end?: number | null; rect?: Rect | null; text: string };
export type NotePatch = Partial<NoteDraft> & { status?: Note["status"] };
export type ChangeEvent = { projects: string[] };

/** One thing in the library. The user's own goes before a default with the same id. */
export type ShelfItem = {
  kind: "scene" | "captions" | "style" | "format" | "guide"; id: string; about: string; tags?: string[];
  yours: boolean; /** Where the default is that this one of the user's takes the place of. */ replaces?: string;
  /** Its file, or its folder for a scene. */
  file: string; /** Why it cannot be used. */ problem?: string;
  scene?: { seconds: number; three: boolean; options: { name: string; about: string }[] };
  style?: { colors: Record<string, string>; fonts: { role: string; family: string; weight: number; url?: string }[]; caption: { case: "upper" | "none"; color: string; active: string; stroke: string; strokeWidth: number }; radius: number; ease: string; pace: number };
  format?: { width: number; height: number; fps: number; duration: { min: number; max: number }; safe: { top: number; right: number; bottom: number; left: number }; pacing: string[]; captions?: string };
  guide?: { text: string; style?: string };
};
export type Shape = "wide" | "tall";
/** A preview that is not there yet. busy: a render goes first. */
export type PreviewState = { state: "waiting" | "drawing" | "busy" } | { state: "failed"; error: string };

export type FolderInfo = FolderState & { /** With ~ for the home folder. */ shown: string; /** The move or removal under way, or how the last one ended. */ work?: FolderWork };
export type FolderWork = { what: "move" | "switch" | "remove"; to: string; status: "running" | "done" | "failed"; progress: number; stage: string; error?: string };
