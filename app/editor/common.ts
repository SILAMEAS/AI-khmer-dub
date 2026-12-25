/** Types and small helpers shared by the editor's parts. */
import { useSyncExternalStore } from "react";
import type { EditOpts } from "@/lib/edit";
export { DEFAULT_EDIT, cutAt, mergeRanges, outputDuration, punchRanges, toOutput, zoomAt, SPEEDS } from "@/lib/edit";
export type { EditOpts, Range, Sticker } from "@/lib/edit";
/** Edits saved earlier (or sent by the server), completed with defaults. */
export const fullEdit = (e: Partial<EditOpts> | undefined): EditOpts => ({
  speed: e?.speed ?? 1, cuts: e?.cuts ?? [], stickers: e?.stickers ?? [],
});

export type Voice = "male" | "female";
export type VoiceChoice = Voice | "auto" | "like";
export type Segment = { start: number; end: number; text: string; km: string; f0?: number; db?: number; voice?: Voice };

/** pitch: semitones; bass / treble: dB; echo: none, a small room or a big hall. */
export type Tone = { pitch: number; bass: number; treble: number; echo: "none" | "room" | "hall" };
/** A stretch of the video with its own levels (%) for the original sound and the Khmer voice. */
export type Part = { from: number; to: number; orig: number; khmer: number };
/**
 * Sound mix: original sound between lines and while someone speaks (%, duck -1 = automatic), Khmer voice (dB),
 * -14 LUFS, your own music (%), voices separated from music, original voices (%), sound of both voices, parts.
 */
export type Mix = {
  music: number; duck: number; voice: number; loudnorm: boolean; bgm: number;
  split: boolean; voices: number; khmerTone: Tone; origTone: Tone; parts: Part[];
  denoise: 0 | 1 | 2; // noise reduction on the original sound: off, light, strong (on export)
  laughs: boolean; // with the voices similar to the actors: their real laughs and cries between the lines stay
};
export const FLAT: Tone = { pitch: 0, bass: 0, treble: 0, echo: "none" };
/** By default the original voices are removed (separated from the music), the music and effects stay. */
export const DEFAULT_MIX: Mix = {
  music: 100, duck: -1, voice: 0, loudnorm: true, bgm: 0, split: true, voices: 0, khmerTone: FLAT, origTone: FLAT, parts: [], denoise: 0, laughs: true,
};
/** The sound a new project starts with: the original voices removed, all of the music and effects. What was chosen for one
 *  video (keeping its voices, other levels for parts of it) is not carried over to the next. */
export const newMix = (m: Partial<Mix> | undefined): Mix => ({
  ...DEFAULT_MIX, voice: m?.voice ?? 0, loudnorm: m?.loudnorm !== false, bgm: m?.bgm ?? 0, laughs: m?.laughs !== false,
  khmerTone: { ...FLAT, ...m?.khmerTone },
});
/** A project only edited: its own sound at full level, nothing separated. */
export const EDIT_MIX: Mix = { ...DEFAULT_MIX, music: 100, split: false };
/** A mix saved earlier (or sent by the server), completed with defaults for settings added since. */
export const fullMix = (m: Partial<Mix> | undefined): Mix => ({
  ...DEFAULT_MIX, ...m, denoise: m?.denoise ?? 0, khmerTone: { ...FLAT, ...m?.khmerTone }, origTone: { ...FLAT, ...m?.origTone }, parts: m?.parts ?? [],
});

export type Job = {
  id: string; status: "queued" | "running" | "review" | "done" | "error";
  stage: string; progress: number; message: string; error?: string; title: string; version?: number; exported?: number;
  opts: {
    url: string; voice: VoiceChoice; match?: boolean; rate: number; bgMode: "duck" | "none"; burn: boolean;
    sub?: object; logo?: object; out?: object; fx?: object; mix?: Partial<Mix>; trim?: { from: number; to: number };
    mode?: "dub" | "edit"; edit?: Partial<EditOpts>; review?: boolean; autoExport?: boolean;
  };
  meta?: { title: string; duration: number; language: string; segments: number; captions?: string };
  tracks?: { voice: boolean; vocals: boolean; output: boolean; shapes?: string[]; thumbnail?: boolean };
  task?: { name: "separate"; progress: number; message: string }; // runs in the background, the editor stays usable
  taskError?: string;
  action?: "prepare" | "voices" | "export"; // what it did last
  words?: "subtitles" | "speech"; // where its words come from, once that is known
  voiceWarning?: string; // lines without a Khmer voice
  issues?: Issue[]; // lines with a problem, each with its reason (only with the single project)
};
export type Issue = { line: number; kind: "voice" | "text" | "heard"; why: string };

export const clock = (t: number, tenths = false) => {
  t = Math.max(0, t);
  const f = tenths ? `.${Math.floor((t % 1) * 10)}` : "";
  t = Math.floor(t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return `${h ? `${h}:` : ""}${h ? String(m).padStart(2, "0") : m}:${String(s).padStart(2, "0")}${f}`;
};

/** "1:23", "1:02:03" or "83.5" -> seconds; "" -> 0; NaN when it can't be read. */
export function parseTime(v: string): number {
  v = v.trim();
  if (!v) return 0;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(v)) return NaN;
  return v.split(":").reduce((t, part) => t * 60 + parseFloat(part), 0);
}

/** A failed request; `status` is 0 when the server could not be reached at all. */
export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try { r = await fetch(url, init); } catch { throw new ApiError("The app is not reachable - is it still running?", 0); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(j.detail || r.statusText, r.status);
  return j;
}

/** XHR upload so big movies show upload progress; the file body streams straight to disk. */
export function uploadFile(file: File, params: Record<string, string>, onPct: (p: number) => void): Promise<Job> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", "/api/jobs?" + new URLSearchParams({ ...params, name: file.name }));
    x.upload.onprogress = (e) => e.lengthComputable && onPct(Math.round((e.loaded / e.total) * 100));
    x.onload = () => {
      let j: { detail?: string } = {};
      try { j = JSON.parse(x.responseText || "{}"); } catch { /* not JSON, e.g. an error page */ }
      x.status < 300 && "id" in j ? resolve(j as Job) : reject(new Error(j.detail || x.statusText || "Upload failed"));
    };
    x.onerror = () => reject(new Error("Upload failed"));
    x.onabort = () => reject(new Error("Upload was stopped"));
    x.send(file);
  });
}

/**
 * The playhead's time, kept out of React state: it changes many times a second while playing, and a long video's
 * editor (thousands of lines) must not be drawn again each time. Only the few parts that show it listen.
 */
export type Playhead = { get: () => number; set: (t: number) => void; subscribe: (fn: () => void) => () => void };
export function makePlayhead(): Playhead {
  let t = 0;
  const fns = new Set<() => void>();
  return {
    get: () => t,
    set: (v) => { if (v === t) return; t = v; fns.forEach((fn) => fn()); },
    subscribe: (fn) => { fns.add(fn); return () => { fns.delete(fn); }; },
  };
}
/** The playhead's time, for a part that shows it (drawn again when it moves). */
export function usePlayhead(p: Playhead): number {
  return useSyncExternalStore(p.subscribe, p.get, () => 0);
}

/** The line being said at `t` (index), or -1. */
export function lineAt(segs: Segment[] | null, t: number): number {
  if (!segs) return -1;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].start <= t && t < Math.max(segs[i].end, segs[i].start + 0.8)) return i;
    if (segs[i].start > t) break;
  }
  return -1;
}
