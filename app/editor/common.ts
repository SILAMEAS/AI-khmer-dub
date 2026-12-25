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
export type VoiceChoice = Voice | "auto";
export type Segment = { start: number; end: number; text: string; km: string; f0?: number; db?: number; voice?: Voice;
  who?: string; // the character who says it
  /** Which line it is, whatever its number: only in the editor (lines can be split and joined). */
  id?: string;
};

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
};
export const FLAT: Tone = { pitch: 0, bass: 0, treble: 0, echo: "none" };
/** By default the original voices are removed (separated from the music), the music and effects stay. */
export const DEFAULT_MIX: Mix = {
  music: 100, duck: -1, voice: 0, loudnorm: true, bgm: 0, split: true, voices: 0, khmerTone: FLAT, origTone: FLAT, parts: [], denoise: 0,
};
/** The sound a new project starts with: the original voices removed, all of the music and effects. What was chosen for one
 *  video (keeping its voices, other levels for parts of it) is not carried over to the next. */
export const newMix = (m: Partial<Mix> | undefined): Mix => ({
  ...DEFAULT_MIX, voice: m?.voice ?? 0, loudnorm: m?.loudnorm !== false, bgm: m?.bgm ?? 0,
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
  meta?: { title: string; duration: number; language: string; segments: number; captions?: string; translator?: string };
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

// ---------------------------------------------------------------- lines: split, join, time

let made = 0;
export const newId = () => `l${++made}`;
const chineseEnd = (t: string) => /[\u3000-\u9fff\uff00-\uffef]$/.test(t);
/** Text cut in two near `part` (0..1): at a pause or between words, never inside a Khmer syllable. */
function cutText(text: string, part: number): [string, string] {
  const t = text.trim();
  if (!t) return ["", ""];
  const at = [...new Intl.Segmenter("km", { granularity: "word" }).segment(t)].map((w) => w.index).filter((i) => i > 0);
  if (!at.length) return [t, ""];
  const want = t.length * part;
  // a break after punctuation or a space counts as closer than one between two words
  const cost = (i: number) => Math.abs(i - want) - (/[,.?!។៕，。？！、;:…]\s*$/.test(t.slice(0, i)) ? t.length * 0.25 : /\s$/.test(t.slice(0, i)) ? t.length * 0.08 : 0);
  // (the mark itself stays with what it ends)
  const best = at.filter((i) => !/^[,.?!។៕，。？！、;:…\s]/.test(t.slice(i))).sort((a, b) => cost(a) - cost(b))[0];
  return best ? [t.slice(0, best).trim(), t.slice(best).trim()] : [t, ""];
}
/** Line `i` in two at `t` (its middle when that is not inside it). */
export function splitLine(segs: Segment[], i: number, t: number): Segment[] {
  const s = segs[i], inside = t > s.start + 0.3 && t < s.end - 0.3;
  const at = Math.round((inside ? t : (s.start + s.end) / 2) * 100) / 100, part = (at - s.start) / (s.end - s.start);
  const [a, b] = cutText(s.text, part), [x, y] = cutText(s.km, part);
  return [...segs.slice(0, i), { ...s, end: at, text: a, km: x }, { ...s, id: newId(), start: at, text: b, km: y }, ...segs.slice(i + 1)];
}
/** Line `i` and the next as one. */
export function joinLines(segs: Segment[], i: number): Segment[] {
  const a = segs[i], b = segs[i + 1];
  if (!b) return segs;
  const text = `${a.text.trim()}${chineseEnd(a.text.trim()) ? "" : " "}${b.text.trim()}`.trim();
  return [...segs.slice(0, i), { ...a, end: Math.max(a.end, b.end), text, km: `${a.km.trim()} ${b.km.trim()}`.trim() }, ...segs.slice(i + 2)];
}
/** New times for line `i`, kept between its neighbours (a line already overlapping one may stay so). */
export function retimeLine(segs: Segment[], i: number, start: number, end: number): Segment[] {
  const s = segs[i], lo = Math.min(segs[i - 1]?.end ?? 0, s.start), hi = Math.max(segs[i + 1]?.start ?? Infinity, s.end);
  const r = (t: number) => Math.round(t * 100) / 100;
  const from = r(Math.min(Math.max(start, lo), hi - 0.2)), to = r(Math.max(Math.min(end, hi), from + 0.2));
  return segs.map((x, k) => (k === i ? { ...x, start: from, end: to } : x));
}
/** What needs a new voice (or a new place for it) when it differs. */
export const sameLine = (a: Segment, b: Segment) => a.km === b.km && a.voice === b.voice && a.start === b.start && a.end === b.end && a.text === b.text;
