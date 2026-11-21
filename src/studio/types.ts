/** JSON shapes shared by the Studio server and its browser app. */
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
export type NoteDraft = { start: number; end?: number | null; rect?: Rect | null; text: string };
export type NotePatch = Partial<NoteDraft> & { status?: Note["status"] };
export type ChangeEvent = { projects: string[] };
