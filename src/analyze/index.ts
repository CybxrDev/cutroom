import type { Media } from "../core/schema.ts";
import type { Analysis, AnalyzeOptions, AnalyzeResult, ContactSheet, FaceTrack } from "./types.ts";
export type { Analysis, AnalyzeOptions, AnalyzeResult, ContactSheet, FaceSample, FaceTrack } from "./types.ts";

const todo = (): never => { throw new Error("Not implemented yet (in progress)"); };
/** Registers a file, referenced in place. The same path returns the existing entry. */
export const importMedia = async (_projectId: string, _path: string, _role?: Media["role"]): Promise<Media> => todo();
/** Heavy: run it inside a job. Every part is cached, so a rerun does no work. */
export const analyzeMedia = async (_projectId: string, _mediaId: string, _o: AnalyzeOptions = {}): Promise<AnalyzeResult> => todo();
/** Cached result, or undefined when analyzeMedia has not finished. */
export const getAnalysis = async (_projectId: string, _mediaId: string): Promise<Analysis | undefined> => todo();
/** Path of the finished proxy, or undefined. */
export const getProxy = async (_projectId: string, _mediaId: string): Promise<string | undefined> => todo();
export const contactSheet = async (_projectId: string, _mediaId: string, _o: { start?: number; end?: number; count?: number; signal?: AbortSignal } = {}): Promise<ContactSheet> => todo();
/** Works without analyzeMedia (uses the proxy when there is one). Cached per minute of footage, so ask only for the range you need. */
export const faceTrack = async (_projectId: string, _mediaId: string, _o: { start?: number; end?: number; signal?: AbortSignal } = {}): Promise<FaceTrack> => todo();
