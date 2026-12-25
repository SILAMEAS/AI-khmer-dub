/**
 * Khmer dubbing pipeline: download -> transcribe -> translate -> TTS -> mix -> mux.
 * Audio is streamed through ffmpeg in chunks, so a 2-hour movie needs little RAM.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fs, fsp, path } from "./rt";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { BIN, MODELS_DIR, SR, ansiCodePage, decodeMono, hasFilter, probeDuration, probeSize, run, tool } from "./tools";
import { analyzeLines, median } from "./voice";
import {
  CRF, FONTS_DIR, applyGlossary, clipFile, loadGlossary, logoFile, musicFile, outSize, parseFx, parseLogo, parseOut,
  parseSubStyle, pictureFilter, shapeFile, stickerPath, titleAss, SHAPES, type FxOpts, type LogoOpts, type OutOpts,
  type SubStyle,
} from "./branding";
import {
  atempo, cutExpressions, mapRange, mergeRanges, outputDuration, parseEdit, punchRanges, timelineEdited,
  type EditOpts, type Range,
} from "./edit";
import { timeWords } from "./words";
import { findCaptions, ownCaptions, type Captions } from "./captions";
import { geminiKey, geminiStory, geminiTranslate, type Ask } from "./gemini";
import { download, reusableInput } from "./download";
import { ttsAgent } from "./net";
import { allOrStop, checkStop, killOnStop, orStop, stopSignal } from "./stop";
import {
  BACKGROUND, VOCALS, peopleAvailable, listen, people, listenAvailable, readAvailable, readPicture, separate, separationAvailable, stemsReady, turns,
} from "./stems";

export const VOICES = { male: "km-KH-PisethNeural", female: "km-KH-SreymomNeural" } as const;
export type Voice = keyof typeof VOICES;
/** auto: boy or girl per line, from the original speaker's voice. */
export type VoiceChoice = Voice | "auto";
export const defaultVoice = (): VoiceChoice => "auto";
/** Why a requested voice can't be used, or null when it can. */
export function voiceError(v: string): string | null {
  return Object.hasOwn(VOICES, v) || v === "auto" ? null : "voice must be auto, male or female";
}
/** A project saved with a voice removed since (voice cloning, the original actors'): its lines get boy or girl voices instead. */
export const knownVoice = (v: unknown): VoiceChoice => (v === "male" || v === "female" ? v : "auto");
// Natural pitch of each Khmer voice (Hz) and how far it moves per Hz of SSML pitch offset,
// measured from the voices themselves. Used to bring the dub close to the original speaker.
const VOICE_PITCH: Record<Voice, { f0: number; perHz: number }> = {
  male: { f0: 135, perHz: 0.89 },
  female: { f0: 231, perHz: 1.57 },
};
const MATCH = 0.6;        // move this share of the way from the AI voice's pitch to the speaker's
const MAX_TTS_RATE = 60;  // to fit a long line, let the voice itself talk at most this much faster (%)
const MP3_BYTES_PER_SEC = 96000 / 8;
const VOICE_DB = -17;     // average loudness of the dub (dBFS RMS)
// best: the q8 version is bigger than q5 but faster on the processor (107 s -> 83 s for the same speech on an i7-12700)
// and closer to the uncompressed model's text (1.5% of the characters differ, q5: 3.5%)
const MODELS: Record<string, string> = {
  best: "ggml-large-v3-turbo-q8_0.bin",
  balanced: "ggml-medium-q5_0.bin",
  fast: "ggml-small-q5_1.bin",
};
const OLD_BEST = "ggml-large-v3-turbo-q5_0.bin"; // used until setup has downloaded the new one
const VAD_MODEL = "ggml-silero-v5.1.2.bin";
const MAX_SPEEDUP = 1.6; // never speed a Khmer line up more than this
const GAP = 0.05;        // seconds of silence kept between dubbed lines
export const PREVIEW_TEXT = "សួស្តី! នេះគឺជាសំឡេងបញ្ចូលភាសាខ្មែរ សម្រាប់ភាពយន្តរបស់អ្នក។";

/** f0/db: the original speaker's pitch (Hz, 0 = unclear) and loudness; voice: boy or girl for the line (editable). */
export type Segment = {
  start: number; end: number; text: string; km: string; f0?: number; db?: number; voice?: Voice;
  who?: string; // the character who says it, once found or named
};
export type Report = (stage: string, frac: number, msg: string) => void;
export type Opts = {
  url: string; inputName?: string; title?: string;
  sourceLang: "auto" | "zh" | "en"; quality: string;
  /** where the lines come from: subtitles when the video has them, else speech (auto); or always the speech */
  textFrom?: "auto" | "listen";
  voice: VoiceChoice; match?: boolean; rate: number; bgMode: "duck" | "none"; burn: boolean; review: boolean;
  sub?: SubStyle; logo?: LogoOpts; out?: OutOpts; fx?: FxOpts; // look and format of the video (lib/branding.ts)
  trim?: Trim; mix?: MixOpts;
  /** edit: only editing (cut, effects, export) with the video's own sound - no speech recognition, no Khmer voice */
  mode?: "dub" | "edit";
  edit?: EditOpts; // parts cut out, speed, stickers (lib/edit.ts)
  autoExport?: boolean; // go all the way to the exported video without stopping (batch)
};
export const editOnly = (o: Opts) => o.mode === "edit";
/** Part of the video to dub, in seconds of the source (to = 0: until the end). */
export type Trim = { from: number; to: number };
/**
 * Sound levels. music: original soundtrack between lines (%); duck: the soundtrack while someone speaks
 * (%, -1 = automatic); voice: Khmer voice louder or softer (dB); loudnorm: final loudness -14 LUFS, what
 * YouTube, Facebook and TikTok play at, so the video is neither quieter nor louder than the ones around it;
 * bgm: level of your own background music (branding/music.*, %; 0 = none), looped and lowered under speech.
 * split: separate the original voices from the music (Demucs; always so with voice cloning), so that
 * voices: the original voices get their own level (%; 0 = removed) and origTone their own sound;
 * khmerTone: sound of the Khmer voice; parts: other levels for stretches of the video (original sound and
 * Khmer voice, in %); denoise: hiss and hum taken out of the original sound (0 off, 1 light, 2 strong);
 */
export type MixOpts = {
  music: number; duck: number; voice: number; loudnorm: boolean; bgm: number;
  split: boolean; voices: number; khmerTone: Tone; origTone: Tone; parts: Part[]; denoise: 0 | 1 | 2;
};
/** pitch: semitones; bass / treble: dB; echo: none, a room or a hall. */
export type Tone = { pitch: number; bass: number; treble: number; echo: "none" | "room" | "hall" };
export type Part = { from: number; to: number; orig: number; khmer: number };
const FLAT: Tone = { pitch: 0, bass: 0, treble: 0, echo: "none" };
// the original voices are removed by default (separated from the music when the voice tools are installed)
export const DEFAULT_MIX: MixOpts = {
  music: 100, duck: -1, voice: 0, loudnorm: true, bgm: 0,
  split: true, voices: 0, khmerTone: FLAT, origTone: FLAT, parts: [], denoise: 0,
};

const num = (v: unknown, lo: number, hi: number, d: number) =>
  v !== null && v !== "" && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d;
export function parseMix(v: unknown): MixOpts {
  const m = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof MixOpts, unknown>>;
  const duck = num(m.duck, -1, 100, DEFAULT_MIX.duck);
  const tone = (v: unknown): Tone => {
    const t = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof Tone, unknown>>;
    return { pitch: num(t.pitch, -12, 12, 0), bass: num(t.bass, -15, 15, 0), treble: num(t.treble, -15, 15, 0),
      echo: t.echo === "room" || t.echo === "hall" ? t.echo : "none" };
  };
  const parts = (Array.isArray(m.parts) ? m.parts : []).slice(0, 30).map((x: Partial<Record<keyof Part, unknown>>) => ({
    from: num(x?.from, 0, 1e6, 0), to: num(x?.to, 0, 1e6, 0),
    orig: num(x?.orig, 0, 200, 100), khmer: num(x?.khmer, 0, 200, 100),
  })).filter((x) => x.to > x.from);
  return { music: num(m.music, 0, 100, DEFAULT_MIX.music), duck: duck < 0 ? -1 : duck,
    voice: num(m.voice, -10, 10, DEFAULT_MIX.voice), loudnorm: m.loudnorm !== false, bgm: num(m.bgm, 0, 100, 0),
    split: m.split === undefined ? DEFAULT_MIX.split : m.split === true, voices: num(m.voices, 0, 150, 0), khmerTone: tone(m.khmerTone), origTone: tone(m.origTone),
    parts, denoise: m.denoise === 1 || m.denoise === 2 ? m.denoise : 0 };
}
/** Cut points from the browser; undefined when the whole video is used. */
export function parseTrim(v: unknown): Trim | undefined {
  const t = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof Trim, unknown>>;
  const from = num(t.from, 0, 1e6, 0), to = num(t.to, 0, 1e6, 0);
  if (to && to <= from + 0.5) throw new Error("The end of the cut must be after its start");
  return from || to ? { from, to } : undefined;
}
export type Meta = {
  input: string; title: string; duration: number; language: string; segments: number;
  translator?: string; // who translated, when it was not Google alone
  captions?: string; // where the lines came from when the video's own subtitles were used instead of Whisper
};

// ---------------------------------------------------------------- helpers

const clock = (t: number) => {
  t = Math.floor(t);
  return `${Math.floor(t / 3600)}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

function ts(t: number): string {
  let ms = Math.round(Math.max(t, 0) * 1000);
  const h = Math.floor(ms / 3_600_000); ms -= h * 3_600_000;
  const m = Math.floor(ms / 60_000); ms -= m * 60_000;
  const s = Math.floor(ms / 1000); ms -= s * 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}

function writeSrt(file: string, items: [number, number, string][]): void {
  const out: string[] = [];
  let n = 0;
  for (const [a, b, text] of items) {
    if (!text.trim()) continue;
    out.push(String(++n), `${ts(a)} --> ${ts(b)}`, text.trim(), "");
  }
  fs.writeFileSync(file, "﻿" + out.join("\n"), "utf8"); // BOM helps Windows players
}

/**
 * Subtitles as shown in the video: km.srt (Khmer), bilingual.srt (Khmer + original) and subs.json, from which
 * the burned-in subtitles are made in the chosen style.
 */
type Sub = [number, number, string, string, number?]; // start, end, Khmer, original, end of the Khmer speech
function writeSubs(jd: string, subs: Sub[]) {
  const shown = subs.filter((x) => x[2].trim()); // a line without Khmer text is not dubbed
  fs.writeFileSync(path.join(jd, "subs.json"), JSON.stringify(shown), "utf8");
  writeSrt(path.join(jd, "km.srt"), shown.map(([a, b, km]) => [a, b, km]));
  writeSrt(path.join(jd, "bilingual.srt"), shown.map(([a, b, km, text]) => [a, b, `${km.trim()}\n${text.trim()}`]));
}

// how a burned-in line appears (ASS tags, which ffmpeg also reads in .srt)
const ANIM: Record<SubStyle["anim"], string> = {
  none: "", fade: "{\\fad(180,120)}", pop: "{\\fscx70\\fscy70\\t(0,160,\\fscx100\\fscy100)}",
};

/**
 * The subtitle file to burn in: km.srt, or one made for the style: the original in smaller letters under the
 * Khmer (bilingual), an animation on each line and / or karaoke - one entry per word, the word being said in the
 * highlight colour, timed over the Khmer speech (lib/words.ts).
 */
function burnSrt(jd: string, sub: SubStyle, name: string): string {
  const file = path.join(jd, "subs.json");
  if ((!sub.bilingual && sub.anim === "none" && !sub.karaoke) || !fs.existsSync(file)) return "km.srt";
  const subs: Sub[] = JSON.parse(fs.readFileSync(file, "utf8"));
  const small = Math.max(8, Math.round(sub.size * 0.72));
  // ffmpeg reads <font> tags in .srt; < > { } in the text itself would be taken as tags
  const clean = (t: string) => t.replace(/[<>{}]/g, "").trim();
  const under = (text: string) => (sub.bilingual ? `\n<font size="${small}">${clean(text)}</font>` : "");
  const items: [number, number, string][] = [];
  for (const [a, b, km, text, spoken] of subs) {
    if (!sub.karaoke) { items.push([a, b, ANIM[sub.anim] + clean(km) + under(text)]); continue; }
    const words = timeWords(clean(km), a, spoken && spoken > a + 0.3 ? Math.min(b, spoken) : b); // no voice: the line's time
    words.forEach((w, i) => {
      const line = words.map((x, k) => (k === i ? `<font color="${sub.hiColor}">${x.text}</font>` : x.text)).join("");
      // the line appears (animated) with its first word; the last word stays lit until the line goes
      items.push([w.from, i === words.length - 1 ? b : words[i + 1].from, (i === 0 ? ANIM[sub.anim] : "") + line + under(text)]);
    });
  }
  writeSrt(path.join(jd, name), items);
  return name;
}

/**
 * Subtitle files in the exported video's time (parts cut out, speed, an intro before it): the track inside the
 * video and the .srt downloads then match it. Returns the name for the track.
 */
function exportSubs(jd: string, edit: EditOpts, offset: number): string {
  const names = ["km.srt", "bilingual.srt", "original.srt"];
  const stale = () => names.forEach((n) => fs.rmSync(path.join(jd, n.replace(".srt", ".export.srt")), { force: true }));
  const file = path.join(jd, "subs.json");
  if ((!timelineEdited(edit) && !offset) || !fs.existsSync(file)) { stale(); return "km.srt"; }
  const map = (a: number, b: number) => {
    const r = mapRange(edit, a, b);
    return r && [r[0] + offset, r[1] + offset] as [number, number];
  };
  const subs: Sub[] = JSON.parse(fs.readFileSync(file, "utf8"));
  const timed = (pick: (s: Sub) => string, from: (s: Sub) => [number, number]) => subs.flatMap((s) => {
    const r = map(...from(s));
    return r ? [[r[0], r[1], pick(s)] as [number, number, string]] : [];
  });
  writeSrt(path.join(jd, "km.export.srt"), timed((s) => s[2], (s) => [s[0], s[1]]));
  writeSrt(path.join(jd, "bilingual.export.srt"), timed((s) => `${s[2].trim()}\n${s[3].trim()}`, (s) => [s[0], s[1]]));
  const segs = fs.existsSync(path.join(jd, "segments.json")) ? loadSegments(jd) : [];
  writeSrt(path.join(jd, "original.export.srt"), segs.flatMap((s) => {
    const r = map(s.start, s.end);
    return r ? [[r[0], r[1], s.text] as [number, number, string]] : [];
  }));
  return "km.export.srt";
}

export const loadSegments = (jd: string): Segment[] =>
  JSON.parse(fs.readFileSync(path.join(jd, "segments.json"), "utf8"));
export const saveSegments = (jd: string, segs: Segment[]) =>
  fs.writeFileSync(path.join(jd, "segments.json"), JSON.stringify(segs, null, 1), "utf8");

function trimSilence(a: Float32Array, thr = 0.008): Float32Array {
  let s = 0, e = a.length - 1;
  while (s < a.length && Math.abs(a[s]) <= thr) s++;
  while (e > s && Math.abs(a[e]) <= thr) e--;
  if (s >= a.length) return a.subarray(0, 0);
  return a.subarray(Math.max(s - Math.round(0.02 * SR), 0), Math.min(e + Math.round(0.06 * SR), a.length));
}

/** A wait that ends at once (Stopped) when the job is stopped. */
const sleep = (ms: number) => orStop(new Promise((r) => setTimeout(r, ms)));

// ---------------------------------------------------------------- stage 1: input

// download(): lib/download.ts

// ---------------------------------------------------------------- stage 2: speech to text

/*
 * Speech recognition. Whisper's own VAD glues the speech together and maps the lines back to the video, but not
 * the word timings: a line could then stretch over a minute of music with its words in the wrong place, and the
 * captions showed a stray word while people were talking. So the speech stretches are found here (Silero VAD),
 * glued with a map of where each piece came from, and every word is put back at its real time. A line is cut at
 * every real pause, and stretches that came back without words are listened to a second time.
 */
const PAUSE = 1.0;     // seconds without words that start a new line
const STRETCH_PAD = 0.15;

/** Speech stretches (seconds) in a 16 kHz wav, found by Silero VAD; [] when it hears nobody. */
async function speechStretches(wav: string): Promise<[number, number][]> {
  const exe = path.join(BIN, "whisper", "Release", `whisper-vad-speech-segments${process.platform === "win32" ? ".exe" : ""}`);
  const vad = path.join(MODELS_DIR, VAD_MODEL);
  for (const f of [exe, vad]) {
    // without it the times and the text get much worse, and nobody would know why
    if (!fs.existsSync(f)) {
      throw new Error(`${path.basename(f)} is missing (an antivirus may have removed it) - close the app and run start.cmd: it puts it back`);
    }
  }
  // relative paths from the wav's folder: see whisper() in transcribe (a Khmer folder name would reach it as "???")
  const cwd = path.dirname(wav);
  const out = (await run(exe, ["-np", "-vm", path.relative(cwd, vad), "-f", path.basename(wav), "-vsd", "300", "-vp", "150",
    "-t", "8"], { cwd })).toString();
  const raw = [...out.matchAll(/start = ([\d.]+), end = ([\d.]+)/g)].map((m) => [+m[1] / 100, +m[2] / 100] as [number, number]);
  const merged: [number, number][] = [];
  for (const [x, y] of raw) {
    const a = Math.max(0, x - STRETCH_PAD), b = y + STRETCH_PAD, last = merged[merged.length - 1];
    if (last && a <= last[1] + 0.3) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/** Where the 16-bit samples of a WAV file start, and how many bytes they take. */
function wavData(file: string) {
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(8192);
  const got = fs.readSync(fd, head, 0, head.length, 0);
  for (let p = 12; p + 8 <= got;) {
    const id = head.toString("latin1", p, p + 4), size = head.readUInt32LE(p + 4);
    if (id === "data") return { fd, offset: p + 8, bytes: Math.min(size, fs.fstatSync(fd).size - p - 8) };
    p += 8 + size + (size & 1);
  }
  fs.closeSync(fd);
  throw new Error(`Cannot read the audio file ${path.basename(file)}`);
}

type TimeMap = { c0: number; c1: number; o0: number }[]; // glued time c0..c1 is video time o0..

/** The speech stretches of a 16 kHz mono wav, one after the other with `gap` s of silence, and where each came from. */
function glueSpeech(src: string, stretches: [number, number][], out: string, gap: number): TimeMap {
  const hz = 16000, { fd, offset, bytes } = wavData(src);
  const outFd = fs.openSync(out, "w");
  const silence = Buffer.alloc(Math.round(gap * hz) * 2);
  const map: TimeMap = [];
  let pos = 44, c = 0; // samples go after the 44-byte header, written last
  for (const [a, b] of stretches) {
    const s0 = Math.floor(a * hz), s1 = Math.min(bytes / 2, Math.ceil(b * hz));
    if (s1 <= s0) continue;
    if (map.length) { fs.writeSync(outFd, silence, 0, silence.length, pos); pos += silence.length; c += gap; }
    const buf = Buffer.alloc((s1 - s0) * 2);
    fs.readSync(fd, buf, 0, buf.length, offset + s0 * 2);
    fs.writeSync(outFd, buf, 0, buf.length, pos);
    pos += buf.length;
    map.push({ c0: c, c1: c + (s1 - s0) / hz, o0: s0 / hz });
    c += (s1 - s0) / hz;
  }
  const h = Buffer.alloc(44), data = pos - 44;
  h.write("RIFF", 0, "latin1"); h.writeUInt32LE(36 + data, 4); h.write("WAVEfmt ", 8, "latin1");
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(hz, 24);
  h.writeUInt32LE(hz * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36, "latin1"); h.writeUInt32LE(data, 40);
  fs.writeSync(outFd, h, 0, 44, 0);
  fs.closeSync(outFd);
  fs.closeSync(fd);
  return map;
}

/** Glued time -> video time (a moment in the silence between two pieces goes to the nearer one). */
function unglue(map: TimeMap, t: number): number {
  if (!map.length) return t;
  for (let i = 0; i < map.length; i++) {
    const m = map[i];
    if (t < m.c0) {
      const prev = map[i - 1];
      return prev && t - prev.c1 < m.c0 - t ? prev.o0 + (prev.c1 - prev.c0) : m.o0;
    }
    if (t <= m.c1) return m.o0 + (t - m.c0);
  }
  const last = map[map.length - 1];
  return last.o0 + (last.c1 - last.c0);
}

/**
 * A word's glued time -> video time. Whisper often starts a word a little early, in the speech before the silence that
 * was cut out: its two ends then lie minutes apart in the video. Such a word belongs to the stretch most of it is in.
 */
function unglueWord(map: TimeMap, from: number, to: number): { a: number; b: number } {
  const a = unglue(map, from), b = unglue(map, to);
  if (b - a <= to - from + 0.35) return { a, b };
  let best = map[0], most = -1;
  for (const m of map) {
    const inside = Math.min(to, m.c1) - Math.max(from, m.c0);
    if (inside >= most) { most = inside; best = m; } // the later one when equal: it starts early, not late
  }
  const at = (t: number) => best.o0 + Math.min(Math.max(t, best.c0), best.c1) - best.c0;
  return { a: at(from), b: at(to) };
}

type WhisperJson = {
  transcription?: { text: string; offsets: { from: number; to: number }; tokens?: { text: string; offsets: { from: number; to: number } }[] }[];
  result?: { language?: string };
};

/** Whisper lines -> lines in video time, each word at its real time and a new line at every real pause. */
function toLines(json: WhisperJson, map: TimeMap): RawLine[] {
  const lines: RawLine[] = [];
  const wordStart = (t: string) => /^(\s|[　-鿿＀-￯])/.test(t);
  for (const seg of json.transcription ?? []) {
    const text = cleanText(seg.text);
    // skip empty lines and sound tags like [Music] / (音乐)
    if (!text || /^[\[(（【♪].*[\])）】♪]$/.test(text)) continue;
    const toks = (seg.tokens ?? []).filter((t) => !t.text.startsWith("[_"))
      .map((t) => ({ text: t.text, ...unglueWord(map, t.offsets.from / 1000, t.offsets.to / 1000) }));
    if (!toks.length) {
      const { a, b } = unglueWord(map, seg.offsets.from / 1000, seg.offsets.to / 1000);
      lines.push({ start: a, end: Math.max(b, a + 0.3), text, words: [] });
      continue;
    }
    const pieces: (typeof toks)[] = [[toks[0]]];
    for (const t of toks.slice(1)) {
      const cur = pieces[pieces.length - 1];
      if (t.a - cur[cur.length - 1].b > PAUSE && wordStart(t.text)) pieces.push([t]);
      else cur.push(t);
    }
    // one or two characters alone before a pause, the rest of the phrase after it: they belong to the rest
    if (pieces.length > 1 && pieces[0].length <= 2 && pieces[1].length > pieces[0].length) {
      const [first, second] = pieces;
      pieces.splice(0, 2, [...first.map((t) => ({ ...t, a: second[0].a, b: second[0].a })), ...second]);
    }
    // Chinese characters can come split over two tokens (shown as �): then the line's own text is shared out
    // over the pieces by their number of tokens, cut at punctuation nearby when there is some
    const broken = toks.some((t) => t.text.includes("�"));
    const chars = [...text];
    let used = 0;
    pieces.forEach((pc, k) => {
      let piece: string;
      if (!broken || pieces.length === 1) piece = pieces.length === 1 ? text : cleanText(pc.map((t) => t.text).join(""));
      else {
        let cutAt = k === pieces.length - 1 ? chars.length
          : Math.round((chars.length * pieces.slice(0, k + 1).reduce((n, x) => n + x.length, 0)) / toks.length);
        for (let d = 0; d <= 3 && k < pieces.length - 1; d++) {
          if (/[，。、,.?!？！\s]/.test(chars[cutAt + d - 1] ?? "")) { cutAt += d; break; }
          if (/[，。、,.?!？！\s]/.test(chars[cutAt - d - 1] ?? "")) { cutAt -= d; break; }
        }
        piece = cleanText(chars.slice(used, Math.max(used, cutAt)).join(""));
        used = Math.max(used, cutAt);
      }
      if (!piece) return;
      const start = pc[0].a, end = Math.max(pc[pc.length - 1].b, start + 0.3);
      lines.push({ start, end, text: piece, words: broken ? [] : pc.map((t) => ({ text: t.text, at: t.a })) });
    });
  }
  return lines.sort((x, y) => x.start - y.start);
}

async function transcribe(wav: string, jd: string, lang: string, quality: string, report: Report, also = "") {
  let model = path.join(MODELS_DIR, MODELS[quality] ?? MODELS.best);
  if (!fs.existsSync(model)) {
    const any = [OLD_BEST, ...Object.values(MODELS)].map((m) => path.join(MODELS_DIR, m)).find((m) => fs.existsSync(m));
    if (!any) throw new Error("No Whisper model found - run: npm run setup");
    model = any;
  }
  const base = path.join(jd, "whisper");

  // scripts/listen.py: the same speech model in half the time. whisper.cpp takes over when it is not installed or fails
  // (and for the smaller models)
  let fast = model.endsWith(MODELS.best) && listenAvailable();
  const whisper = async (file: string, language: string, label: string, careful = false): Promise<WhisperJson> => {
    if (fast) {
      report("transcribe", 0, label);
      try {
        return await listen<WhisperJson>(jd, file, language, careful, (f) => report("transcribe", f, `${label} ${Math.round(f * 100)}%${also}`));
      } catch (e) {
        checkStop(); // stopped on purpose: not a failure
        console.warn(`The fast speech recognition failed, using whisper.cpp: ${e instanceof Error ? e.message : e}`);
        fast = false;
      }
    }
    // whisper-cli reads its command line in Windows' ANSI code page: a folder named in Khmer would reach it as
    // "???". Run in the job folder with relative paths (plain ASCII wherever the app is installed).
    const rel = (p: string) => path.relative(jd, p);
    const args = ["-m", rel(model), "-f", rel(file), "-l", language === "auto" ? "auto" : language,
      "-t", String(Math.min(os.cpus().length, 16)), "-mc", "0", "-bs", "5", // 16 threads: fastest in our tests
      "-ojf", "-of", rel(base), "-pp"]; // full JSON: the time of every word
    // nudges simplified Chinese + punctuation; only a Chinese Windows passes it on intact (others send "???")
    if (language === "zh" && [936, 950].includes(await ansiCodePage())) args.push("--prompt", "以下是普通话的句子。");
    report("transcribe", 0, label);
    await run(tool("whisper-cli"), args, {
      cwd: jd,
      onLine: (l) => {
        const m = l.match(/progress\s*=\s*(\d+)%/);
        if (m) report("transcribe", +m[1] / 100, `${label} ${m[1]}%${also}`);
      },
    });
    return JSON.parse(fs.readFileSync(base + ".json", "utf8"));
  };

  report("transcribe", 0, "Finding where people speak");
  const stretches = await speechStretches(wav);
  if (!stretches.length) { // no VAD, or it heard nothing (singing, speech under loud music): the whole track
    const json = await whisper(wav, lang, "Listening to the whole track", true);
    return { lines: toLines(json, []), language: String(json.result?.language ?? lang) };
  }
  const glued = path.join(jd, "speech16k.wav");
  const map = glueSpeech(wav, stretches, glued, 0.3);
  const json = await whisper(glued, lang, "Recognising speech");
  const language = String(json.result?.language ?? lang);
  const lines = toLines(json, map);

  // second pass: speech stretches that came back without a single word
  const missed = stretches.filter(([a, b]) => b - a >= 0.6
    && !lines.some((l) => l.start < b + 0.2 && l.end > a - 0.2));
  if (missed.length) {
    const again = glueSpeech(wav, missed, glued, 0.5);
    const more = toLines(await whisper(glued, language, `Listening again to ${missed.length} missed part${missed.length > 1 ? "s" : ""}`, true), again);
    lines.push(...more);
    lines.sort((x, y) => x.start - y.start);
  }
  fs.rmSync(glued, { force: true });
  if (!lines.length) { // speech was found but nothing understood: listen to the whole track once more
    const json = await whisper(wav, lang, "Listening to the whole track", true);
    return { lines: toLines(json, []), language: String(json.result?.language ?? language) };
  }
  return { lines, language };
}

/** A whisper line with the start time of each word, before lines are glued into sentences. */
type RawLine = { start: number; end: number; text: string; words: { text: string; at: number }[] };

const cleanText = (t: string) => String(t).trim().replace(/^["“”「」『』]+|["“”「」『』]+$/g, "").trim();

const OTHER_PERSON = 0.4; // two phrases less alike than this are said by two people (like.py turns)

/** How alike the voices of each phrase and the next are; nothing when that can't be told (then all may be joined). */
async function voicesAlike(jd: string, wav: string, lines: RawLine[], report: Report): Promise<(number | null)[]> {
  if (lines.length < 2 || !peopleAvailable()) return [];
  try {
    const msg = "Finding where another person speaks";
    report("analyze", 0, msg);
    return (await turns(jd, wav, lines.map((l) => [l.start, l.end]), (f) => report("analyze", f, msg))).same;
  } catch (e) {
    checkStop();
    console.warn("Finding where another person speaks failed, lines are joined without it:", e);
    return [];
  }
}

/**
 * Whisper often cuts mid-sentence: glue the pieces back so translation and voice sound natural. `alike`: a question
 * and its answer, said by two people, stay two lines.
 */
function glue(lines: RawLine[], alike: (number | null)[] = [], shown = false): Segment[] {
  const segs: Segment[] = [];
  // Speech written without any punctuation (often so for Chinese) never shows where a sentence ends: joined up to
  // 15 s, whole conversations became one line, its subtitle there long before the voice said it. Shorter lines then.
  // (Chinese subtitles in the picture have question marks but no full stops: never enough to go by)
  const chinese = shown && lines.filter((l) => /[一-鿿]/.test(l.text)).length > lines.length / 2;
  const marked = !chinese && lines.filter((l) => /[.?!。？！…]$/.test(l.text)).length > lines.length * 0.1;
  // phrases that end in commas (SenseVoice): joined to whole ones, but not to a quarter of a minute without a full stop
  const phrases = !shown && lines.filter((l) => /[，、]$/.test(l.text)).length > lines.length * 0.2;
  const [gap, longest] = phrases ? [0.5, 8] : marked ? [0.6, 15] : [0.3, 6];
  for (const [k, l] of lines.entries()) {
    const prev = segs[segs.length - 1];
    if (prev && (alike[k - 1] ?? 1) >= OTHER_PERSON && !/[.?!。？！…]$/.test(prev.text) && l.start - prev.end < gap
        && l.end - prev.start < longest) {
      prev.text += (chinese ? "，" : /[一-鿿，、]$/.test(prev.text) ? ""
        // (English ones often have no full stops: a new sentence shows by its capital letter)
        : shown && !marked && /[a-z]$/i.test(prev.text) && /^[A-Z]/.test(l.text) ? ". " : " ") + l.text;
      prev.end = l.end;
    } else {
      segs.push({ start: l.start, end: l.end, text: l.text, km: "" });
    }
  }
  return segs;
}

// ---------------------------------------------------------------- stage 3: translate

// Google blocks Node's HTTP client on the "gtx" client (HTTP 429) but not on the Chrome-extension one. The same
// service answers at three addresses: when one is blocked or limited on a network, the next is tried.
// All keep line breaks. (scripts/check.mjs tests the same addresses at the end of setup.)
const ENDPOINTS = ["clients5.google.com", "translate.googleapis.com", "translate.google.com"].map((host) =>
  async (text: string, src: string) => {
    try {
      const res = await fetch(`https://${host}/translate_a/t?client=dict-chrome-ex&sl=${src}&tl=km`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ q: text }),
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(stopSignal() ? [stopSignal()!] : [])]) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      // sl=auto answers [[text, detectedLang]], a fixed source answers [text]
      return String(Array.isArray(data[0]) ? data[0][0] : data[0]);
    } catch (e) { throw new Error(`${host}: ${reasonOf(e)}`); }
  });

/** An error in words, with what is behind it (fetch only says "fetch failed"; the reason is in its cause). */
function reasonOf(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  return e.cause instanceof Error && e.cause.message && !e.message.includes(e.cause.message)
    ? `${e.message} (${e.cause.message})` : e.message;
}

/** Text that has words but no Khmer letter: the translator handed it back as it was. */
const notKhmer = (s: string) => !/[ក-៿]/.test(s) && /\p{L}/u.test(s);

/**
 * strict: a single line that comes back without any Khmer counts as failed and the other endpoint is tried
 * (the translator sometimes hands a few lines of a batch back untranslated; Khmer voices cannot say them).
 */
async function googleTranslate(text: string, src: string, strict = false): Promise<string> {
  let lastErr: unknown, lastOut = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const call of ENDPOINTS) {
      checkStop();
      try {
        const out = (await call(text, src)).trim();
        if (!strict || !notKhmer(out)) return out;
        lastOut = out; lastErr = new Error("came back untranslated");
      } catch (e) { lastErr = e; }
    }
    await sleep(1500 * (attempt + 1));
  }
  if (lastOut) return lastOut; // kept as it is; translate() reports which lines
  throw new Error(`Translation failed: ${lastErr instanceof Error ? lastErr.message : lastErr}`);
}

/**
 * `saved` is called after each batch, so a retry only has the rest to translate. With a Gemini key its AI translates, which
 * sees the whole story; what it can't do (free requests used up, no answer) is translated by Google Translate. Returns who did it.
 */
async function translate(segs: Segment[], srcLang: string, report: Report, saved: () => void, story?: Promise<string>): Promise<string | undefined> {
  const open = segs.flatMap((s, i) => (s.km || !s.text.trim() ? [] : [i]));
  if (!open.length) return undefined;
  let byAi = 0;
  if (geminiKey()) {
    byAi = await withGemini(segs, open, srcLang, report, saved, story);
    if (byAi === open.length) return "Gemini";
  }
  await googleAll(segs, srcLang, report, saved);
  return byAi ? `Gemini (${byAi} lines) and Google Translate (${open.length - byAi})` : undefined;
}

/** The lines `open` by Gemini, as far as it gets; how many it did. */
async function withGemini(segs: Segment[], open: number[], srcLang: string, report: Report, saved: () => void, story?: Promise<string>): Promise<number> {
  const glossary = loadGlossary(), before = open.length;
  const asks: Ask[] = segs.map((s) => ({ text: s.text.replace(/\n/g, " "), seconds: s.end - s.start, voice: s.voice, who: s.who }));
  let done = 0;
  try {
    await geminiTranslate(asks, open, srcLang, glossary, (i, km) => {
      km = applyGlossary(km.replace(/\s*\n\s*/g, " ").trim(), glossary);
      if (!km || notKhmer(km)) return;
      segs[i].km = km; done++;
    }, () => { saved(); report("translate", done / before, `Translating to Khmer with Gemini ${done}/${before}`); }, story);
  } catch (e) {
    checkStop();
    console.warn(`Gemini translated ${done} of ${before} lines, Google Translate does the rest: ${e instanceof Error ? e.message : e}`);
  }
  return done;
}

/** All lines translated once more by Gemini, for the editor to put in ("" for a line it could not do). */
export async function translateAgain(jd: string, language: string): Promise<{ km: string[]; done: number }> {
  if (!geminiKey()) throw new Error("Add your free Gemini key first");
  const segs = loadSegments(jd).map((s) => ({ ...s, km: "" })), open = segs.flatMap((s, i) => (s.text.trim() ? [i] : []));
  let why = "";
  const glossary = loadGlossary();
  await geminiTranslate(segs.map((s) => ({ text: s.text.replace(/\n/g, " "), seconds: s.end - s.start, voice: s.voice, who: s.who })), open, language, glossary,
    (i, km) => { km = applyGlossary(km.replace(/\s*\n\s*/g, " ").trim(), glossary); if (km && !notKhmer(km)) segs[i].km = km; }, () => {})
    .catch((e) => { why = e instanceof Error ? e.message : String(e); });
  const done = segs.filter((s) => s.km).length;
  if (!done) throw new Error(why || "Gemini gave no Khmer back");
  return { km: segs.map((s) => s.km), done };
}

async function googleAll(segs: Segment[], srcLang: string, report: Report, saved: () => void) {
  const src = srcLang === "zh" ? "zh-CN" : srcLang === "en" ? "en" : "auto";
  // glossary: its words are put in Khmer before translating (the translator leaves Khmer as it is) and once more
  // after (Khmer words the translator gets wrong)
  const glossary = loadGlossary();
  const source = (s: Segment) => applyGlossary(s.text.replace(/\n/g, " "), glossary);
  // ~4500-char chunks: far fewer requests and the translator sees context
  const chunks: number[][] = [];
  let cur: number[] = [], size = 0;
  segs.forEach((s, i) => {
    if (s.km) return; // translated before the last try failed
    const len = s.text.length + 1;
    if (cur.length && size + len > 4500) { chunks.push(cur); cur = []; size = 0; }
    cur.push(i); size += len;
  });
  if (cur.length) chunks.push(cur);

  /**
   * Lines that came back as a different number of lines (the translator merged or split one): each half once more,
   * down to single lines only where needed. One request per line for the whole chunk (~100 in a row) would get the
   * app rate-limited (HTTP 429), and the job failed after the long speech recognition.
   */
  const put = async (idx: number[]): Promise<void> => {
    if (idx.length === 1) { segs[idx[0]].km = await googleTranslate(source(segs[idx[0]]), src, true); return; }
    const joined = idx.map((i) => source(segs[i])).join("\n");
    const lines = (await googleTranslate(joined, src)).split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === idx.length) { idx.forEach((i, k) => (segs[i].km = lines[k])); return; }
    const half = Math.ceil(idx.length / 2);
    await put(idx.slice(0, half));
    await put(idx.slice(half));
  };

  let done = segs.filter((s) => s.km).length;
  // a few chunks at once: each is its own request with its own lines, so the text is the same as one after the other
  let next = 0, failure: unknown;
  const worker = async () => {
    while (next < chunks.length && !failure) {
      try { await one(chunks[next++]); } catch (e) { failure ??= e; }
    }
  };
  const one = async (chunk: number[]) => {
    await put(chunk);
    // lines handed back untranslated (no Khmer in them): once more on their own
    for (const i of chunk) if (notKhmer(segs[i].km)) segs[i].km = await googleTranslate(source(segs[i]), src, true);
    if (glossary.length) for (const i of chunk) segs[i].km = applyGlossary(segs[i].km, glossary);
    done += chunk.length;
    saved();
    report("translate", done / segs.length, `Translating to Khmer ${done}/${segs.length}`);
  };
  await Promise.all(Array.from({ length: Math.min(3, chunks.length) }, worker)); // all have ended before a failure is told
  if (failure) throw failure;
}

/** Who is speaking each line: pitch and loudness of the original voice, and boy or girl for the dub. */
async function analyzeSpeakers(jd: string, segs: Segment[], report: Report) {
  report("analyze", 0, "Listening to who speaks each line");
  (await analyzeLines(path.join(jd, "audio16k.wav"), segs,
    (f) => report("analyze", f, "Listening to who speaks each line"))).forEach((v, i) => {
    Object.assign(segs[i], { f0: Math.round(v.f0), db: Math.round(v.db * 10) / 10, voice: v.gender });
  });
}

export async function prepare(jd: string, opts: Opts, report: Report, separateSoon?: SeparateSoon): Promise<Meta> {
  let src: string, title = opts.title || "video";
  // a link's picture still downloading while the sound is worked on (lib/download.ts)
  let pending: Awaited<ReturnType<typeof download>> | undefined;
  // a video downloaded before (the first try failed later on) is used again instead of downloading it twice
  const downloaded = opts.url ? await reusableInput(jd) : undefined; // only when whole (a download can end early)
  if (opts.url && downloaded) {
    src = path.join(jd, downloaded);
    title = opts.title ||= "video"; // kept from the first try; the site is not asked again
  } else if (opts.url) {
    pending = await download(opts.url, jd, report, opts.out?.size || 1080);
    ({ sound: src, title } = pending);
    opts.title = title;
  }
  else src = path.join(jd, opts.inputName!);

  try {
    return await prepareSound(jd, opts, report, src, title, pending, separateSoon);
  } catch (e) {
    // The picture of a link would go on downloading into the job folder while the job shows the error, and a retry
    // or delete would then trip over its files: it is stopped, and waited for until every program has exited.
    // What came down stays, so a retry goes on where it stopped.
    await pending?.cancel({ keepPartials: true }).catch((err) => console.error(err));
    throw e;
  }
}

/**
 * The recognised speech (and what is translated of it), kept until the first step is finished: listening to a film
 * takes many minutes, and a translation that failed must not make a retry do it again.
 */
type Heard = { language: string; captions?: string; translator?: string; segs: Segment[] };
const heardFile = (jd: string) => path.join(jd, "heard.json");
function saveHeard(jd: string, h: Heard) { // whole or not at all
  fs.writeFileSync(heardFile(jd) + ".tmp", JSON.stringify(h), "utf8");
  fs.renameSync(heardFile(jd) + ".tmp", heardFile(jd));
}
function loadHeard(jd: string): Heard | null {
  try {
    const h = JSON.parse(fs.readFileSync(heardFile(jd), "utf8")) as Heard;
    return h.segs?.length ? h : null;
  } catch { return null; }
}

type SeparateSoon = (of: Pick<Meta, "input" | "duration">) => void;
async function prepareSound(jd: string, opts: Opts, report: Report, src: string, title: string,
                            pending: Awaited<ReturnType<typeof download>> | undefined, separateSoon?: SeparateSoon): Promise<Meta> {
  // subtitles the video already has are used as they are: nothing to listen to (much faster than Whisper)
  const before = editOnly(opts) ? null : loadHeard(jd); // recognised before the last try failed
  if (!editOnly(opts) && !before) report("transcribe", 0, "Looking for subtitles in the video");
  const wanted = !editOnly(opts) && !before && opts.textFrom !== "listen";
  let captions = editOnly(opts) || before ? null : await ownCaptions(jd, opts.trim); // a file you gave comes first
  if (!captions) captions = !wanted ? null : await findCaptions(src, jd, opts.sourceLang, opts.trim)
    .catch((e) => { console.error(e); return null; });

  const whole = src;
  // only the sound came so far: cut that now, the picture once it is there
  if (opts.trim) src = pending?.soundOnly ? await cutSound(jd, src, opts.trim) : await cut(jd, src, opts.trim, report);

  report("extract", 0, "Extracting audio");
  // a silent video can still be edited (cuts, effects, music); only a dub needs something to listen to
  const sound = await hasAudio(src);
  if (!sound && !editOnly(opts)) throw new Error("This video has no sound track - there is nothing to listen to or dub");
  const wav = path.join(jd, "audio16k.wav");
  if (sound) await run(tool("ffmpeg"), ["-y", "-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", "16000", wav]);
  const duration = await probeDuration(src);
  /** A link's picture, once it has come down (it went on downloading while the sound was worked on). */
  const picture = async (meta: Meta) => {
    if (!pending?.soundOnly) return meta;
    pending.watch();
    let video = await pending.video;
    if (opts.trim) video = await cut(jd, video, opts.trim, report);
    meta.input = path.basename(video);
    return meta;
  };
  if (editOnly(opts)) { // straight to the editor: nothing to recognise or translate
    saveSegments(jd, []);
    return picture({ input: path.basename(src), title, duration, language: "", segments: 0 });
  }

  if (wanted && !captions) captions = await pictureSubtitles(jd, wav, whole, duration, opts, pending, report);

  let heard = before;
  // Taking the original voices out of the music takes longest of all and needs mostly the graphics: it starts now, in the
  // background, not only once the voices are made. (A cut part of a link's sound: its picture is cut anew, later.)
  const wordsKnown = () => { if (sound && wantsStems(opts) && !(opts.trim && pending?.soundOnly)) separateSoon?.({ input: path.basename(src), duration }); };
  if (heard) wordsKnown();
  if (heard) report("transcribe", 1, `Using the ${heard.segs.length} lines recognised before`);
  else {
  // (removing the original voices from the music doesn't hold this up: the editor does it in the background)
  if (captions) report("transcribe", 1, `Using ${captions.from} (${captions.lines.length} lines)`);
  const { lines, language } = captions
    ? { lines: captions.lines.map((c): RawLine => ({ ...c, words: [] })), language: captions.language }
    : await transcribe(wav, jd, opts.sourceLang, opts.quality, report);
  if (!lines.length) throw new Error("No speech was detected in this video");
  wordsKnown();
  // (the story for the translation can be read while people are told apart here)
  const story = language === "km" || !geminiKey() ? undefined : geminiStory(lines.map((l) => l.text), language);
  // Khmer subtitles are the dub's own lines: as they are, nothing to translate
  const glued = language === "km" ? lines.map((l): Segment => ({ start: l.start, end: l.end, text: l.text, km: l.text }))
    : glue(lines, captions && captions.from !== IN_PICTURE ? [] : await voicesAlike(jd, wav, lines, report), captions?.from === IN_PICTURE);
  heard = { language, segs: glued, ...(captions && { captions: captions.from }) };
  // who speaks needs this PC, the translation only the internet: both at once. (Kept for a retry once who speaks is known.)
  let known = false;
  const who = analyzeSpeakers(jd, glued, () => {}).then(() => { known = true; saveHeard(jd, heard!); });
  who.catch(() => {}); // told below, once the translation has ended
  try { heard.translator = await translate(glued, language, report, () => { if (known) saveHeard(jd, heard!); }, story); } finally { await who; }
  }
  const { segs } = heard, all = heard;
  const meta: Meta = {
    input: path.basename(src), title, duration, language: heard.language, segments: segs.length,
    ...(heard.captions && { captions: heard.captions }),
  };
  if (before) heard.translator = (await translate(segs, heard.language, report, () => saveHeard(jd, all))) ?? heard.translator;
  if (heard.translator) meta.translator = heard.translator;
  saveSegments(jd, segs);
  writeSrt(path.join(jd, "original.srt"), segs.map((s) => [s.start, s.end, s.text]));
  writeSubs(jd, segs.map((s) => [s.start, s.end, s.km, s.text]));
  const ready = await picture(meta); // the picture of a link came down meanwhile (or is nearly there)
  await fsp.rm(heardFile(jd), { force: true });
  return ready;
}

const IN_PICTURE = "the subtitles in the picture";
/**
 * Chinese or English subtitles that are part of the picture, read instead of listening: five times as fast, and
 * without mishearing names. null when there are none, or when they leave out much of what is said (then listening is right).
 */
async function pictureSubtitles(jd: string, wav: string, src: string, duration: number, opts: Opts,
                                pending: Awaited<ReturnType<typeof download>> | undefined, report: Report): Promise<Captions | null> {
  if (!readAvailable()) return null;
  try {
    if (pending?.soundOnly) {
      report("transcribe", 0, "Waiting for the picture, to look for subtitles in it");
      pending.watch();
      src = await pending.video;
    }
    report("transcribe", 0, "Looking for subtitles in the picture");
    const from = opts.trim?.from ?? 0;
    const [got, speech] = await Promise.all([
      readPicture(jd, src, await probeSize(src), from, from + duration, opts.sourceLang,
        (f) => report("transcribe", f, `Reading the subtitles in the picture ${Math.round(f * 100)}%`)),
      speechStretches(wav),
    ]);
    if (!got.language || got.lines.length < 5) return null;
    // how much of the speech has a subtitle: some videos only show a few words, or only what is said in another language
    let said = 0, shown = 0, k = 0;
    for (const [a, b] of speech) {
      said += b - a;
      while (k < got.lines.length && got.lines[k][1] + 0.5 < a) k++;
      let at = a;
      for (let j = k; j < got.lines.length && got.lines[j][0] - 0.5 < b; j++) {
        const x = Math.max(at, got.lines[j][0] - 0.5), y = Math.min(b, got.lines[j][1] + 0.5);
        if (y > x) { shown += y - x; at = y; }
      }
    }
    console.log(`Subtitles in the picture: ${got.lines.length} (${got.language}), with ${Math.round((shown / Math.max(said, 1)) * 100)}% of the speech`);
    if (shown < said * 0.8) return null;
    return { lines: got.lines.map(([start, end, text]) => ({ start, end, text })), language: got.language, from: IN_PICTURE };
  } catch (e) {
    checkStop(); // stopped by the user: not a failure
    console.warn("The subtitles in the picture could not be read, listening instead:", e);
    return null;
  }
}

/** The chosen part of a link's sound, while its picture is still downloading (cut() does the picture later). */
async function cutSound(jd: string, src: string, { from, to }: Trim): Promise<string> {
  const total = await probeDuration(src);
  if (from >= total - 0.5) throw new Error(`The cut starts at ${clock(from)}, but the video is only ${clock(total)} long`);
  const len = (to && to < total ? to : total) - from;
  const out = path.join(jd, "sound_cut.m4a");
  await run(tool("ffmpeg"), ["-y", "-v", "error", "-ss", from.toFixed(3), "-i", src, "-t", len.toFixed(3), "-vn",
    "-c:a", "aac", "-b:a", "192k", out]);
  return out;
}

/** Only the chosen part of the video, cut to the frame (re-encoded: a copy could only cut at keyframes). */
async function cut(jd: string, src: string, { from, to }: Trim, report: Report): Promise<string> {
  const total = await probeDuration(src);
  if (from >= total - 0.5) throw new Error(`The cut starts at ${clock(from)}, but the video is only ${clock(total)} long`);
  const len = (to && to < total ? to : total) - from;
  const out = path.join(jd, "input_cut.mp4");
  const label = `Cutting ${clock(from)} – ${clock(from + len)}`;
  report("extract", 0, label);
  await run(tool("ffmpeg"), ["-y", "-v", "error", "-nostats", "-progress", "pipe:1", "-ss", from.toFixed(3), "-i", src,
    "-t", len.toFixed(3), "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out], {
    onLine: (l) => {
      const m = l.match(/^out_time_us=(\d+)/);
      if (m) report("extract", Math.min(1, +m[1] / 1e6 / len), label);
    },
  });
  return out;
}

// ---------------------------------------------------------------- stage 4: Khmer voice

const signed = (n: number, unit: string) => `${n >= 0 ? "+" : ""}${n}${unit}`;

/**
 * Asks for one line; `onSound`: a piece of its sound arrived. A connection that drops halfway (Wi-Fi, sleep) never ends the
 * stream: after 10 s without any sound it counts as failed, and the caller tries again (sound starts to come within
 * 0.2 s normally, 4 s at the most in our tests, and then without pauses).
 */
async function synth(tts: MsEdgeTTS, text: string, rate: number, pitch = 0, onSound?: () => void): Promise<Buffer> {
  const { audioStream } = tts.toStream(text, { rate: signed(rate, "%"), pitch: signed(pitch, "Hz") });
  const parts: Buffer[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await orStop(new Promise<void>((resolve, reject) => {
      const wait = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error("The Khmer voice did not answer")), 10_000);
      };
      wait();
      (async () => { for await (const c of audioStream) { onSound?.(); parts.push(c as Buffer); wait(); } })()
        .then(resolve, reject);
    }));
  } finally { clearTimeout(timer); }
  return Buffer.concat(parts);
}

/** Open connections to the voice service that wait for their next line, by voice. */
type Lines = Record<Voice, MsEdgeTTS[]>;
const SILENT_MS = 900;  // no sound by then: most likely refused, which the service itself only says after 2.4 s
const PAUSE_MS = 2500;  // sound that began and then stops this long: the connection hangs
const MOST_ASKS = 4;    // requests for one line at the same time

/**
 * One line from the voice service. When no sound comes soon, the same line is asked for again beside the requests
 * still open, and the one that is whole first is taken: a refused request then costs 0.9 s instead of 2.4.
 */
async function quickest(idle: Lines, voice: Voice, text: string, rate: number, pitch: number): Promise<Buffer> {
  const open = new Set<MsEdgeTTS>();
  let over = false, sound = false, quietSince = Date.now(), timer: ReturnType<typeof setInterval> | undefined;
  const ask = async () => {
    const tts = idle[voice].pop() ?? await newTts(voice);
    if (over) { tts.close(); throw new Error("not needed any more"); }
    open.add(tts);
    try {
      const mp3 = await synth(tts, text, rate, pitch, () => { sound = true; quietSince = Date.now(); });
      if (!mp3.length) throw new Error("The voice service sent no sound");
      open.delete(tts);
      if (over) tts.close(); else idle[voice].push(tts);
      return mp3;
    } catch (e) { open.delete(tts); tts.close(); throw e; }
  };
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      let running = 0;
      const go = () => { running++; quietSince = Date.now(); ask().then(resolve, (e) => { if (!--running) reject(e); }); };
      go();
      timer = setInterval(() => { if (running < MOST_ASKS && Date.now() - quietSince >= (sound ? PAUSE_MS : SILENT_MS)) go(); }, 100);
    });
  } finally {
    over = true;
    clearInterval(timer);
    for (const tts of open) tts.close();
  }
}

/**
 * How long the voice will speak a line at its normal speed (s), without the silent edges: seconds per Khmer letter,
 * digit, Latin letter and pause, fitted to 306 lines of a film. Half of the lines are within 6%, nine in ten within 20%.
 */
const SPEAKS: Record<Voice, number[]> = { male: [0.055, 0.0658, 0.275, 0.0574, 0.204], female: [0.092, 0.066, 0.255, 0.0722, 0.267] };
function speaksFor(voice: Voice, text: string): number {
  const [edge, khmer, digit, latin, pause] = SPEAKS[voice], n = (re: RegExp) => text.match(re)?.length ?? 0;
  return edge + khmer * n(/[\u1780-\u17b3\u17b6-\u17d2]/g) + digit * n(/[0-9\u17e0-\u17e9]/g) + latin * n(/[A-Za-z]/g)
    + pause * n(/[។,?!៖]\s*(?=\S)/g);
}

async function newTts(voice: Voice): Promise<MsEdgeTTS> {
  const tts = new MsEdgeTTS({ agent: ttsAgent() }); // behind a proxy: through it (lib/net.ts)
  await tts.setMetadata(VOICES[voice], OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
  return tts;
}

/**
 * Microsoft's voice service closes the connection without any sound for a good part of the requests (measured: up to
 * half of them, at bad times 80%, whatever the number at once), and accepts the same line a moment later. With 4 tries
 * some lines of every long video stayed without a voice; at 80% refused, 14 tries still lose 4 lines in 100, 30 tries 1 in 800.
 */
const refused = (reason: string) => /Stream closed before|sent no sound/.test(reason);
const speakable = (text: string) => /[\p{L}\p{N}]/u.test(text);
/** Something wrong with one line (from 0): it has no Khmer voice, or its text is not Khmer; `why` in plain words. */
export type Issue = { line: number; kind: "voice" | "text" | "heard"; why: string };
const WHY_FILE = "why.json"; // in tts/: why the voice service failed for a line, by line number

/** The lines to look at. `voices`: also those without a voice (or with one made from another text). */
export function lineIssues(jd: string, voices: boolean): Issue[] {
  let segs: Segment[];
  try { segs = loadSegments(jd); } catch { return []; } // not recognised yet
  const dir = path.join(jd, "tts");
  let why: Record<string, string> = {};
  try { why = JSON.parse(fs.readFileSync(path.join(dir, WHY_FILE), "utf8")); } catch { /* none failed */ }
  const voiced = (i: number, km: string) => {
    try { return fs.existsSync(path.join(dir, `${i}.mp3`)) && JSON.parse(fs.readFileSync(path.join(dir, `${i}.key`), "utf8"))[0] === km.trim(); }
    catch { return false; }
  };
  // Whisper can get stuck and write the same words over and over: said so, as only a person can tell what was said
  const words = segs.map((s) => s.text.replace(/[^\p{L}\p{N}]+/gu, ""));
  const stuck = (i: number) => /(.{2,40}?)\1{5,}/u.test(words[i])
    || (words[i].length > 1 && words[i] !== words[i - 1] && [1, 2, 3, 4].every((k) => words[i + k] === words[i]));
  return segs.flatMap((s, i): Issue[] => {
    if (!s.km.trim() || !speakable(s.km)) return []; // emptied on purpose, or nothing to say in it
    if (notKhmer(s.km)) return [{ line: i, kind: "text", why: `Not Khmer: “${s.km.trim().slice(0, 40)}”. For a name, type it in Khmer or add it to the Glossary` }];
    if (stuck(i)) return [{ line: i, kind: "heard", why: "The same words many times in a row: listen whether that is really said" }];
    if (voices && !voiced(i, s.km)) return [{ line: i, kind: "voice", why: `No Khmer voice: ${why[i] ?? "it was not made yet"}` }];
    return [];
  });
}

/** Why a voice request failed, in plain words. */
function plainReason(reason: string): string {
  if (refused(reason)) return "Microsoft's voice service was busy";
  if (/\b403\b/.test(reason)) return "Microsoft refused the app's voice library - close the app and run start.cmd to update it";
  if (/did not answer|timed out/i.test(reason)) return "Microsoft's voice service did not answer";
  if (/ENOTFOUND|EAI_AGAIN|ECONNRE|ETIMEDOUT|ENETUNREACH|WebSocket/i.test(reason)) return "no connection to Microsoft's voice service - check the internet";
  return reason;
}

/** One line translated again, with the glossary, as translate() does it. */
export async function translateLine(text: string, language: string): Promise<string> {
  const src = language === "zh" ? "zh-CN" : language === "en" ? "en" : "auto", glossary = loadGlossary();
  if (geminiKey()) {
    let better = "";
    await geminiTranslate([{ text: text.replace(/\n/g, " ") }], [0], language, glossary, (_i, km) => { better = applyGlossary(km.trim(), glossary); }, () => {})
      .catch((e) => console.warn(`Gemini could not translate a line, Google Translate does it: ${e instanceof Error ? e.message : e}`));
    if (better && !notKhmer(better)) return better;
  }
  const km = applyGlossary(await googleTranslate(applyGlossary(text.replace(/\n/g, " "), glossary), src, true), glossary);
  if (notKhmer(km)) throw new Error("Google Translate gave this line back without Khmer (often so for a name): type it in Khmer, or add it to the Glossary");
  return km;
}
const SAY_TRIES = 30;
const NUDGE = [[0, 0], [1, 0], [0, 2], [2, 0], [0, -2]]; // speed (%), pitch (Hz)

/** SSML pitch offset (Hz) that moves the AI voice part of the way toward the speaker's own pitch. */
function pitchOffset(voice: Voice, speakerF0: number): number {
  const { f0, perHz } = VOICE_PITCH[voice];
  if (!speakerF0) return 0;
  // a voice pushed far from its natural pitch sounds robotic, so stay within -20% / +25%
  const target = Math.min(Math.max(f0 + MATCH * (speakerF0 - f0), f0 * 0.8), f0 * 1.25);
  return Math.round((target - f0) / perHz);
}

// auto: the boy or girl voice closest to the speaker, found for each line
const lineVoice = (s: Segment, choice: VoiceChoice): Voice => (choice === "male" || choice === "female" ? choice : s.voice ?? "female");

/**
 * Khmer voice for every line. A line made before with the same text, voice, speed and pitch is kept
 * (tts/<i>.key remembers what it was made from), so after editing a few lines only those are made again.
 * `only`: just these lines, the others are left as they are, also when they have no voice.
 */
async function ttsAll(segs: Segment[], opts: Opts, duration: number, dir: string, report: Report,
                      only?: number[]): Promise<{ failed: number[]; reason: string }> {
  await fsp.mkdir(dir, { recursive: true });
  const all = segs.map((s, i) => {
    const voice = lineVoice(s, opts.voice);
    // time until the next line starts: a dub that runs longer gets sped up
    const slot = Math.max((i + 1 < segs.length ? segs[i + 1].start : duration) - s.start - GAP, 0.3);
    const pitch = opts.match === false ? 0 : pitchOffset(voice, s.f0 ?? 0);
    const text = s.km.trim();
    return { i, text, voice, slot, pitch, key: JSON.stringify([text, voice, opts.rate, pitch, Math.round(slot * 20)]) };
  });
  const keyFile = (i: number) => path.join(dir, `${i}.key`);
  for (const x of all) { // a line emptied since: nothing may be left of its old voice
    if (!x.text) for (const f of [`${x.i}.mp3`, `${x.i}.key`]) await fsp.rm(path.join(dir, f), { force: true });
  }
  const items = all.filter((x) => x.text && (!only || only.includes(x.i)) && !(fs.existsSync(path.join(dir, `${x.i}.mp3`))
    && fs.existsSync(keyFile(x.i)) && fs.readFileSync(keyFile(x.i), "utf8") === x.key));
  const kept = all.filter((x) => x.text && (!only || only.includes(x.i))).length - items.length;
  let why: Record<string, string> = {}; // of the lines that failed; those made since are taken out
  try { why = JSON.parse(fs.readFileSync(path.join(dir, WHY_FILE), "utf8")); } catch { /* none */ }
  if (kept) report("tts", 0, `Keeping ${kept} Khmer lines already made`);
  let next = 0, done = 0;
  const idle: Lines = { male: [], female: [] };
  const failed: number[] = [];
  let reason = ""; // why the voice service last failed
  // Many lines in a row failed (at the start: the first 3): the service can't be reached, and trying hundreds more
  // would only take long. The lines made so far stay, and a retry makes the others.
  let streak = 0, made = 0;
  const dead = () => !!reason && !refused(reason) && streak >= Math.min(kept + made ? 12 : 3, items.length);

  const worker = async () => {
    let mine = ""; // why this worker's line failed (`reason` is the last failure of any of them)
    const say = async (v: Voice, text: string, rate: number, pitch: number) => {
      mine = "there is nothing to say in it";
      if (!speakable(text)) return null; // nothing to say in it
      let offline = 0;
      for (let attempt = 0; attempt < SAY_TRIES; attempt++) {
        checkStop();
        // The same request can be refused again and again; a slightly different one (not audible) then goes through.
        const [dr, dp] = attempt < 3 ? [0, 0] : NUDGE[attempt % NUDGE.length];
        try { return await quickest(idle, v, text, rate + dr, pitch + dp); }
        catch (e) { mine = reason = reasonOf(e); } // tried again below, on a new connection
        if (refused(mine)) { await sleep(300); continue; } // the service answers, only not this time: ask again
        if (++offline === 4) return null;
        await sleep(2000 * offline);
      }
      return null;
    };
    while (next < items.length && !dead()) {
      checkStop();
      const { i, text, voice, slot, pitch, key } = items[next++];
      const file = path.join(dir, `${i}.mp3`);
      // the old voice of this line goes first: it no longer matches the text
      for (const f of [keyFile(i), file]) await fsp.rm(f, { force: true });
      // Too long for its slot: the voice itself speaks faster, which sounds far more natural than speeding the audio up
      // afterwards. How much faster is told from the text; the sound is then measured, and a line that came out clearly
      // too long, or was hurried more than it needs, is made once more. Whatever is left over is stretched in placeClips.
      const most = Math.max(opts.rate, MAX_TTS_RATE);
      const fit = (seconds: number) => Math.min(most, Math.max(opts.rate, Math.ceil((seconds / slot) * 100 - 100)));
      const guess = speaksFor(voice, text), rate = guess / (1 + opts.rate / 100) > slot * 1.05 ? fit(guess) : opts.rate;
      let mp3 = await say(voice, text, rate, pitch);
      if (mp3) {
        await fsp.writeFile(file, mp3);
        // The mp3's own length (constant bitrate) is the longest the speech can be: when that fits and nothing was
        // hurried, nothing needs decoding; only the other lines are decoded to measure them without their silent edges.
        const whole = mp3.length / MP3_BYTES_PER_SEC;
        const spoken = whole <= slot * 1.05 && rate === opts.rate ? whole : trimSilence(await decodeMono(file)).length / SR || whole;
        const better = fit(spoken * (1 + rate / 100));
        if ((spoken > slot * (rate === opts.rate ? 1.05 : 1.12) && better > rate) || (spoken < slot * 0.88 && better < rate)) {
          mp3 = await say(voice, text, better, pitch);
          if (mp3) await fsp.writeFile(file, mp3);
        }
        await fsp.writeFile(keyFile(i), key, "utf8");
        made++; streak = 0;
        delete why[i];
      } else { failed.push(i); streak++; why[i] = plainReason(mine); }
      report("tts", ++done / items.length, `Generating Khmer voice ${done}/${items.length}`);
    }
  };
  // the voices come from Microsoft's servers: more requests at once mostly means less waiting (40 were no faster than 24)
  try { await allOrStop(Array.from({ length: Math.min(24, items.length) }, worker)); }
  finally { for (const c of [...idle.male, ...idle.female]) c.close(); }
  for (const x of items.slice(next)) { failed.push(x.i); why[x.i] = plainReason(reason); } // not tried any more
  await fsp.writeFile(path.join(dir, WHY_FILE), JSON.stringify(why), "utf8");
  if (items.length && !kept && !made && dead()) {
    throw new Error(`The Khmer voice service (Microsoft) could not be used: ${reason}. `
      + (/\b403\b/.test(reason)
        ? "Microsoft refuses this version of the app's voice library: close the app and run start.cmd, which updates it."
        : "Check the internet connection. To test it, run: npm run check"));
  }
  return { failed: failed.sort((a, b) => a - b), reason };
}

export async function voicePreview(voice: Voice, rate: number, out: string) {
  const tts = await newTts(voice);
  try { await fsp.writeFile(out, await synth(tts, PREVIEW_TEXT, rate)); } finally { tts.close(); }
}

// ---------------------------------------------------------------- stage 5: sync + mix

type Clip = { i: number; pos: number; len: number; file: string }; // pos/len in samples

/** ffmpeg audio filters for a Tone ("" when it leaves the sound as it is). */
function toneFilter(t: Tone, rubberband: boolean): string {
  const f: string[] = [];
  if (t.pitch) {
    const r = 2 ** (t.pitch / 12);
    // rubberband keeps the length and sounds natural; the fallback plays faster or slower, then restores the length
    f.push(rubberband ? `rubberband=pitch=${r.toFixed(4)}:formant=preserved`
      : `aresample=${SR},asetrate=${Math.round(SR * r)},aresample=${SR},atempo=${(1 / r).toFixed(4)}`);
  }
  if (t.bass) f.push(`bass=g=${t.bass}`);
  if (t.treble) f.push(`treble=g=${t.treble}`);
  if (t.echo === "room") f.push("apad=pad_dur=0.3,aecho=0.8:0.7:35|55:0.22|0.15");
  if (t.echo === "hall") f.push("apad=pad_dur=0.8,aecho=0.8:0.8:90|170|260:0.3|0.2|0.12");
  return f.join(",");
}

/**
 * What a line's finished clip (tts/<i>.pcm) was made from, kept in tts/clips.json. src: the voice file with its time
 * and size (a line voiced again gets a new file); n: its length without the silent edges; key: speed-up, level and
 * stretcher of the finished clip, len its length (samples).
 */
type Made = { src: string; n: number; key?: string; len?: number };

/**
 * Fit each Khmer clip into its slot (speeding it up if needed), with its level and fades. The finished clips stay on
 * disk as 16-bit sound, so an export decodes only the lines that changed - a 2-hour film otherwise ran thousands of
 * ffmpeg on every export. That costs ~300 MB per hour of speech (half of the f32 they used to be), removed with the job.
 */
async function placeClips(segs: Segment[], dir: string, files: string[], duration: number, match: boolean,
                          report: Report): Promise<Clip[]> {
  const clips: Clip[] = [];
  let cursor = 0;
  // rubberband keeps the voice's tone when speeding up; atempo is the fallback on minimal ffmpeg builds
  const rb = await hasFilter("rubberband");
  const stretch = (f: number) => (rb ? `rubberband=tempo=${f.toFixed(4)}` : `atempo=${f.toFixed(4)}`);
  const dbs = segs.map((s) => s.db).filter((d): d is number => d !== undefined && d > -60);
  const refDb = median(dbs);
  const fadeIn = Math.round(0.01 * SR), fadeOut = Math.round(0.04 * SR);

  // A changed line is decoded (one ffmpeg per line, many in parallel) and kept on disk, not in memory: a 4-hour film
  // has thousands of lines, hours of sound. Only the lengths stay in memory to place the lines.
  const book = path.join(dir, "clips.json");
  let made: Record<number, Made> = {};
  try { made = JSON.parse(await fsp.readFile(book, "utf8")); } catch { /* none yet (or unreadable): every line is made */ }
  const ident = (f: string) => {
    try { const s = fs.statSync(f); return `${path.basename(f)}|${s.mtimeMs}|${s.size}`; } catch { return ""; }
  };
  const f32 = (i: number) => path.join(dir, `${i}.f32`); // decoded in this run, until its clip is finished
  const pcm = (i: number) => path.join(dir, `${i}.pcm`);
  const decoded = new Set<number>();
  const save = (file: string, a: Float32Array | Int16Array) => fsp.writeFile(file, Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  const load = async (file: string) => {
    const bytes = await fsp.readFile(file), a = new Float32Array(bytes.length / 4);
    new Uint8Array(a.buffer).set(bytes);
    return a;
  };
  const lengths = await mapLimit(files.map((f, i) => ({ f, i })), DECODE_JOBS, async ({ f, i }) => {
    const src = ident(f);
    if (!src) { delete made[i]; return 0; }
    if (made[i]?.src === src) return made[i].n; // the same voice as last time: its length is known
    const a = trimSilence(await decodeMono(f));
    if (a.length) { await save(f32(i), a); decoded.add(i); }
    made[i] = { src, n: a.length };
    return a.length;
  });
  report("mix", 0.1, "Syncing Khmer voice to the video");
  // lines that run into the next one get sped up; the expected length keeps the following lines in place
  const plan: { i: number; factor: number }[] = [];
  for (let i = 0, at = 0; i < segs.length; i++) {
    const n = lengths[i];
    if (!n) continue;
    const pos = Math.max(segs[i].start, at);
    const avail = Math.max((i + 1 < segs.length ? segs[i + 1].start : duration) - pos - GAP, 0.1);
    const factor = n / SR > avail ? Math.min(n / SR / avail, MAX_SPEEDUP) : 1;
    plan.push({ i, factor });
    at = pos + n / SR / factor + GAP;
  }
  const size = (f: string) => { try { return fs.statSync(f).size; } catch { return -1; } };
  // each line sped up where needed, then its level and fades (many at once, each written back straight away)
  const final = await mapLimit(plan, DECODE_JOBS, async ({ i, factor }) => {
    // follow the original: a shout stays louder than a whisper (half the difference, at most ±6 dB)
    const db = segs[i].db;
    const lift = match && dbs.length && db !== undefined && db > -60 ? Math.max(-6, Math.min(6, (db - refDb) / 2)) : 0;
    // the clip is made again only when its voice, speed-up or level changed
    const key = JSON.stringify([factor.toFixed(4), lift.toFixed(2), factor > 1 && rb]);
    const m = made[i];
    if (m.key === key && m.len && size(pcm(i)) === m.len * 2) return m.len;
    const a = factor > 1 ? trimSilence(await decodeMono(files[i], stretch(factor)))
      : decoded.has(i) ? await load(f32(i)) : trimSilence(await decodeMono(files[i]));
    Object.assign(m, { key, len: a.length });
    if (!a.length) return 0;
    let peak = 0, energy = 0;
    for (const v of a) { peak = Math.max(peak, Math.abs(v)); energy += v * v; }
    const rms = Math.sqrt(energy / a.length);
    const k = rms > 0 ? Math.min(10 ** ((VOICE_DB + lift) / 20) / rms, 0.95 / peak) : 1;
    const out = new Int16Array(a.length); // at most 0.95 of full scale: never clips
    for (let j = 0; j < a.length; j++) {
      const fade = Math.min(1, j / fadeIn, (a.length - 1 - j) / fadeOut);
      out[j] = Math.round(a[j] * k * fade * 32767);
    }
    await save(pcm(i), out);
    return out.length;
  });
  report("mix", 0.25, "Syncing Khmer voice to the video");

  plan.forEach(({ i }, k) => {
    const len = final[k];
    if (!len) return;
    const pos = Math.max(segs[i].start, cursor);
    clips.push({ i, pos: Math.round(pos * SR), len, file: pcm(i) });
    cursor = pos + len / SR + GAP;
  });
  // decoded sound is not kept (the finished clips are), nor clips of lines that no longer have one
  const used = new Set(clips.map((c) => c.i));
  for (const n of await fsp.readdir(dir)) {
    const p = /^(\d+)\.(f32|pcm)$/.exec(n);
    if (p && (p[2] === "f32" || !used.has(+p[1]))) await fsp.rm(path.join(dir, n), { force: true });
  }
  for (const i of Object.keys(made).map(Number)) if (i >= segs.length) delete made[i];
  await fsp.writeFile(book, JSON.stringify(made), "utf8");
  return clips;
}

const DECODE_JOBS = Math.max(2, Math.min(8, os.cpus().length));

/** Like Promise.all(items.map(fn)), but at most `limit` running at once. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      checkStop();
      const k = next++;
      out[k] = await fn(items[k]);
    }
  };
  await allOrStop(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

/** Ducking envelope: original audio drops to `low` while anyone speaks, `high` elsewhere. */
function duckKeypoints(intervals: [number, number][], low: number, high: number, ramp = 0.25) {
  const merged: [number, number][] = [];
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 2 * ramp + 0.1) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  const t = [0], g = [high];
  for (const [a, b] of merged) {
    t.push(Math.max(a - ramp, t[t.length - 1]), Math.max(a, t[t.length - 1]), b, b + ramp);
    g.push(high, low, low, high);
  }
  return { t, g };
}

/**
 * The Khmer voice alone, every line in its place (voice_track.m4a): mixed with the soundtrack below, and played by
 * the browser's live preview, which applies the Khmer voice's level and sound itself.
 */
async function writeVoiceTrack(jd: string, clips: Clip[], duration: number) {
  const n = Math.ceil(duration * SR);
  async function* samples() {
    const sorted = [...clips].sort((a, b) => a.pos - b.pos);
    let next = 0, active: { pos: number; data: Int16Array }[] = [];
    for (let a = 0; a < n; a += SR * 10) {
      const b = Math.min(n, a + SR * 10), out = new Float32Array(b - a);
      while (next < sorted.length && sorted[next].pos < b) {
        const bytes = await fsp.readFile(sorted[next].file), data = new Int16Array(bytes.length / 2);
        new Uint8Array(data.buffer).set(bytes);
        active.push({ pos: sorted[next++].pos, data });
      }
      for (const c of active) {
        const from = Math.max(a, c.pos), to = Math.min(b, c.pos + c.data.length);
        for (let t = from; t < to; t++) out[t - a] += c.data[t - c.pos] / 32768;
      }
      active = active.filter((c) => c.pos + c.data.length > b);
      yield Buffer.from(out.buffer);
    }
  }
  const enc = spawn(tool("ffmpeg"), ["-y", "-v", "error", "-f", "f32le", "-ar", String(SR), "-ac", "1", "-i", "-",
    "-c:a", "aac", "-aac_coder", "fast", "-b:a", "128k", path.join(jd, VOICE_TRACK)],
  { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  killOnStop(enc);
  let err = "";
  enc.stderr.on("data", (c: Buffer) => (err = (err + c).slice(-2000)));
  const done = new Promise<number>((r) => enc.on("close", (code) => r(code ?? 1)));
  await pipeline(Readable.from(samples()), enc.stdin)
    .catch((e) => pipeError(e, [{ p: enc, done, err: () => err, what: "Writing the Khmer voice track failed" }]));
  if ((await done) !== 0) throw new Error("Writing the Khmer voice track failed:\n" + err);
}
export const VOICE_TRACK = "voice_track.m4a";

/**
 * A pipe into or out of ffmpeg broke. Node then only says "write EPIPE"; the cause (disk full, file locked, input
 * unreadable) is in the stderr of the ffmpeg that stopped. All of them are stopped and waited for, and that message
 * is thrown (`procs`: the likeliest cause first).
 */
async function pipeError(e: unknown, procs: { p: ChildProcess; done: Promise<number>; err: () => string; what: string }[]): Promise<never> {
  // a moment for the one that failed to finish saying why; the others are then stopped
  await Promise.race([Promise.all(procs.map((x) => x.done)), new Promise((r) => setTimeout(r, 3000))]);
  const own = procs.filter((x) => x.p.exitCode !== null && x.p.exitCode !== 0 && x.err().trim());
  for (const x of procs) if (x.p.exitCode === null) x.p.kill();
  await Promise.all(procs.map((x) => x.done));
  // the other end of a broken pipe only says so; the one with another message is the cause
  const why = own.find((x) => !/broken pipe|end of file|error writing|pipe:/i.test(x.err()));
  if (why) throw new Error(`${why.what}:\n${why.err()}`);
  throw new Error(`${procs[0].what}: ${e instanceof Error ? e.message : String(e)}${own[0] ? "\n" + own[0].err() : ""}`);
}

/**
 * Streams the sound in as 5 channels of f32 (music & effects L/R, original voices L/R, Khmer voice), dips the
 * music while someone speaks, applies the per-part levels, streams stereo out.
 */
class Mixer extends Transform {
  private cursor = 0;
  private rem = Buffer.alloc(0);
  private k = 0;
  private lastReport = 0;
  private po = 1; // per-part level of the original sound and of the Khmer voice at the current sample
  private pk = 1;

  // The part levels only change at a part's edges and inside its ramps: between two of these moments they stay as
  // they are and are not worked out again (hours of samples times up to 30 parts).
  private edges: number[];
  private ei = 0;
  private until = -1; // the levels hold until this time

  constructor(private n: number, private env: { t: number[]; g: number[] } | null,
              private parts: Part[], private report: Report) {
    super();
    this.edges = parts.flatMap((p) => [p.from, p.from + PART_RAMP, p.to - PART_RAMP, p.to]).sort((a, b) => a - b);
  }

  _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    try {
      const buf = this.rem.length ? Buffer.concat([this.rem, chunk]) : chunk;
      const frames = Math.floor(buf.length / FRAME);
      this.rem = Buffer.from(buf.subarray(frames * FRAME));
      if (frames) this.push(this.mix(buf.subarray(0, frames * FRAME), frames));
      cb();
    } catch (e) { cb(e as Error); }
  }

  _flush(cb: TransformCallback) {
    // background shorter than the video (or missing): keep going on silence
    while (this.cursor < this.n) {
      const k = Math.min(SR * 10, this.n - this.cursor);
      this.push(this.mix(Buffer.alloc(k * FRAME), k));
    }
    cb();
  }

  /** Levels of the parts covering `t`, with a short ramp at their edges so nothing clicks. */
  private part(t: number) {
    if (t < this.until) return;
    while (this.ei < this.edges.length && this.edges[this.ei] <= t) this.ei++;
    const next = this.edges[this.ei] ?? Infinity;
    // up to the next edge, t is either inside some ramp (worked out sample by sample) or in none (levels hold)
    const mid = next === Infinity ? t + 1 : (t + next) / 2;
    const ramp = this.parts.some((p) => (mid > p.from && mid < p.from + PART_RAMP) || (mid > p.to - PART_RAMP && mid < p.to));
    this.until = ramp ? -1 : next;
    let o = 1, k = 1;
    for (const p of this.parts) {
      const r = Math.min(1, (t - p.from) / PART_RAMP, (p.to - t) / PART_RAMP);
      if (r <= 0) continue;
      o *= 1 + (p.orig / 100 - 1) * r;
      k *= 1 + (p.khmer / 100 - 1) * r;
    }
    this.po = o; this.pk = k;
  }

  private gain(t: number): number {
    if (!this.env) return 1;
    const { t: kt, g: kg } = this.env;
    while (this.k < kt.length - 1 && kt[this.k + 1] <= t) this.k++;
    if (this.k >= kt.length - 1) return kg[kg.length - 1];
    const t0 = kt[this.k], t1 = kt[this.k + 1];
    return t1 > t0 ? kg[this.k] + ((kg[this.k + 1] - kg[this.k]) * (t - t0)) / (t1 - t0) : kg[this.k + 1];
  }

  private mix(raw: Buffer, frames: number): Buffer {
    frames = Math.min(frames, this.n - this.cursor);
    if (frames <= 0) return Buffer.alloc(0);
    const s = new Float32Array(frames * 5);
    new Uint8Array(s.buffer).set(raw.subarray(0, frames * FRAME));
    const a = this.cursor, b = a + frames;

    const out = new Float32Array(frames * 2);
    for (let j = 0; j < frames; j++) {
      const t = (a + j) / SR, g = this.gain(t);
      if (this.parts.length) this.part(t);
      const o = this.po, k = this.pk;
      const dub = s[5 * j + 4] * k;
      const l = (s[5 * j] * g + s[5 * j + 2]) * o + dub;
      const r = (s[5 * j + 1] * g + s[5 * j + 3]) * o + dub;
      out[2 * j] = l > 1 ? 1 : l < -1 ? -1 : l;
      out[2 * j + 1] = r > 1 ? 1 : r < -1 ? -1 : r;
    }
    this.cursor = b;
    if (b - this.lastReport > SR * 30) {
      this.lastReport = b;
      this.report("mix", 0.3 + 0.7 * (b / this.n), "Mixing Khmer voice with the soundtrack");
    }
    return Buffer.from(out.buffer);
  }
}
const FRAME = 20;       // bytes per sample frame coming in: 5 channels of f32
const PART_RAMP = 0.15; // seconds to move to and from a part's levels

async function mix(jd: string, src: string, segs: Segment[], clips: Clip[], duration: number, opts: Opts, report: Report) {
  const { bgMode } = opts, m = parseMix(opts.mix);
  const n = Math.ceil(duration * SR);
  // voices and music as separate tracks (when asked for): the voices get their own level and sound,
  // and the music only dips a little under the dub
  const bg = path.join(jd, BACKGROUND), vocals = path.join(jd, VOCALS);
  const stems = m.split && stemsReady(jd, duration);
  const high = m.music / 100;
  const low = m.duck >= 0 ? m.duck / 100 : (stems ? 1 : 0.15) * high; // automatic: with the voices taken out, music and effects stay as they are
  const music = m.bgm > 0 ? musicFile() : null;
  // levels are set when decoding (soundtrack: high, your music: bgm); the envelope only dips them while
  // someone speaks - your own music too, also when the original soundtrack is left out
  const dip = Math.min(m.bgm > 0 ? 0.6 : 1, high > 0 ? low / high : 0.15); // (your own music always makes room)
  const env = bgMode === "duck" || music
    ? duckKeypoints([...segs.map((s) => [s.start, s.end] as [number, number]),
        ...clips.map((c) => [c.pos / SR, (c.pos + c.len) / SR] as [number, number])], dip, 1)
    : null;

  const ffmpeg = tool("ffmpeg");
  const voices = bgMode === "duck" && stems && m.voices > 0;
  // a video without a sound track (only edited, not dubbed): silence in place of its sound
  const orig = bgMode === "duck" && (stems || await hasAudio(src));
  const inputs = [
    ...(orig ? ["-i", stems ? bg : src]
      : ["-f", "lavfi", "-t", duration.toFixed(3), "-i", `anullsrc=r=${SR}:cl=stereo`]),
    ...(voices ? ["-i", vocals] : []),
    ...(music ? ["-stream_loop", "-1", "-i", music] : []),
    // no Khmer voice (a project only edited, not dubbed): silence in its place
    ...(fs.existsSync(path.join(jd, VOICE_TRACK)) ? ["-i", path.join(jd, VOICE_TRACK)]
      : ["-f", "lavfi", "-t", duration.toFixed(3), "-i", `anullsrc=r=${SR}:cl=mono`]),
  ];
  const khmerIn = (voices ? 2 : 1) + (music ? 1 : 0);
  const rb = await hasFilter("rubberband");
  const khmerTone = toneFilter(m.khmerTone, rb);
  const stereo = `aformat=channel_layouts=stereo,aresample=${SR}`;
  const origTone = toneFilter(m.origTone, rb);
  // noise reduction on the original sound: rumble below 60 Hz cut, hiss and hum followed and taken out (afftdn)
  const den = m.denoise ? `,highpass=f=60,afftdn=nr=${m.denoise === 2 ? 20 : 10}:nf=-40:tn=1` : "";
  // channels 1-2: music & effects (and your music), 3-4: the original voices (silent when not kept), 5: Khmer voice
  const graph = [
    `[0:a]${stereo}${orig ? den : ""},volume=${high.toFixed(3)}[m0]`,
    music ? `[${voices ? 2 : 1}:a]${stereo},volume=${(m.bgm / 100).toFixed(3)}[bm];[m0][bm]amix=inputs=2:duration=first:normalize=0[m]`
      : "[m0]anull[m]",
    voices ? `[1:a]${stereo}${den}${origTone ? "," + origTone : ""},volume=${(m.voices / 100).toFixed(3)}[v]`
      : `anullsrc=r=${SR}:cl=stereo[v]`,
    `[${khmerIn}:a]aformat=channel_layouts=mono,aresample=${SR}${khmerTone ? "," + khmerTone : ""},volume=${(10 ** (m.voice / 20)).toFixed(4)}[k]`,
    // all in one sample format, or amerge can't put them together; padded, as any of them may end early
    `[m]aformat=sample_fmts=flt:sample_rates=${SR}:channel_layouts=stereo,apad[m2]`,
    `[v]aformat=sample_fmts=flt:sample_rates=${SR}:channel_layouts=stereo,apad[v2]`,
    `[k]aformat=sample_fmts=flt:sample_rates=${SR}:channel_layouts=mono,apad[k2]`,
    "[m2][v2][k2]amerge=inputs=3[o]",
  ].join(";");
  const decArgs = ["-v", "error", ...inputs, "-filter_complex", graph, "-map", "[o]", "-t", duration.toFixed(3),
    "-f", "f32le", "-ar", String(SR), "-"];
  const dec = spawn(ffmpeg, decArgs, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  killOnStop(dec);
  let decErr = "";
  dec.stderr.on("data", (c: Buffer) => (decErr = (decErr + c).slice(-2000)));
  const decDone = new Promise<number>((r) => dec.on("close", (code) => r(code ?? 1)));
  const out = path.join(jd, "dub_audio.m4a");
  const enc = spawn(ffmpeg, ["-y", "-v", "error", "-f", "f32le", "-ar", String(SR), "-ac", "2", "-i", "-",
    ...(m.loudnorm ? ["-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", String(SR)] : []),
    // fast AAC coder: half the encoding time, same quality within 0.2 dB in our test
    "-c:a", "aac", "-aac_coder", "fast", "-b:a", "192k", out], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  killOnStop(enc);
  let encErr = "";
  enc.stderr.on("data", (c: Buffer) => (encErr = (encErr + c).slice(-2000)));
  const encDone = new Promise<number>((r) => enc.on("close", (code) => r(code ?? 1)));

  await pipeline(dec.stdout, new Mixer(n, env, m.parts, report), enc.stdin).catch((e) => pipeError(e, [
    { p: enc, done: encDone, err: () => encErr, what: "Audio encoding failed" },
    { p: dec, done: decDone, err: () => decErr, what: "Reading the original sound failed" },
  ]));
  if ((await decDone) !== 0) throw new Error("Reading the original sound failed:\n" + decErr);
  if ((await encDone) !== 0) throw new Error("Audio encoding failed:\n" + encErr);
  return clips;
}

// ---------------------------------------------------------------- stage 6: final video

/**
 * Picture filters (format, effects, zoom, burned subtitles, title, stickers, sliding logo, cut and speed) for this
 * job's options, plus the extra inputs (logo, stickers; -i 3 onwards). `preview`: files for a preview frame get
 * their own names, so a video being built is not disturbed. `shape`: another format than the project's (several
 * shapes in one export).
 */
async function look(jd: string, src: string, opts: Opts, duration: number, shift?: number, preview = false, shape?: OutOpts) {
  const logo = opts.logo?.enabled ? logoFile() : null;
  fs.mkdirSync(FONTS_DIR, { recursive: true });
  const sub = parseSubStyle(opts.sub), fx = parseFx(opts.fx), edit = parseEdit(opts.edit), out = shape ?? parseOut(opts.out);
  const burn = opts.burn && fs.existsSync(path.join(jd, "km.srt")); // a project only edited has no subtitles
  let title: string | undefined;
  if (fx.title) {
    title = preview ? "title_preview.ass" : "title.ass";
    fs.writeFileSync(path.join(jd, title), titleAss(fx, sub.font), "utf8");
  }
  // inputs 0-2: the video, the sound, the subtitle track; then the logo and each sticker (an image, looped)
  const inputs: string[] = [];
  let next = 3;
  const add = (args: string[]) => { inputs.push(...args); return next++; };
  const logoInput = logo ? add(["-loop", "1", "-i", logo]) : 0;
  const stickers = edit.stickers.flatMap((s) => {
    const f = stickerPath(s.file);
    if (!f || !fs.existsSync(f)) return [];
    // an animated GIF keeps playing; other images are one picture repeated
    return [{ ...s, input: add(/\.gif$/i.test(f) ? ["-ignore_loop", "0", "-i", f] : ["-loop", "1", "-i", f]) }];
  });
  const segsFile = path.join(jd, "segments.json");
  const punch = fx.zoom === "punch" && fs.existsSync(segsFile) ? punchRanges(loadSegments(jd), duration) : [];
  const size = await probeSize(path.join(jd, path.basename(src)));
  const filter = pictureFilter({
    burn, sub, logo: logo ? parseLogo(opts.logo) : null, out, fx, title, duration, logoInput, ...size, shift,
    srt: burn ? burnSrt(jd, sub, preview ? "burn_preview.srt" : "burn.srt") : undefined,
    stickers, punch, edit, force: timelineEdited(edit) || shift !== undefined,
  });
  return { inputs, filter, size: outSize(out, size.width, size.height), edit };
}

/** Whether a video file has a sound track. */
async function hasAudio(file: string) {
  const out = await run(tool("ffprobe"), ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file])
    .catch(() => Buffer.from(""));
  return out.toString().trim().length > 0;
}

/**
 * The exported video: picture (with every effect), the mixed sound and the Khmer subtitle track. With parts cut out
 * or another speed the sound is cut and timed exactly like the picture; an intro / outro clip is fitted to the
 * video's size and put before / after it. `file`, `shape`: one more shape of the same video.
 */
async function mux(jd: string, src: string, opts: Opts, duration: number, report: Report, file = "output.mp4", shape?: OutOpts) {
  const o = shape ?? parseOut(opts.out), fx = parseFx(opts.fx);
  const { inputs, filter, size, edit } = await look(jd, src, opts, duration, undefined, false, o);
  const timeline = timelineEdited(edit), mainDur = outputDuration(edit, duration);
  const intro = o.intro ? clipFile("intro") : null, outro = o.outro ? clipFile("outro") : null;
  const introDur = intro ? await probeDuration(intro).catch(() => 0) : 0;
  const outroDur = outro ? await probeDuration(outro).catch(() => 0) : 0;
  const srt = exportSubs(jd, edit, introDur);
  const subs = fs.existsSync(path.join(jd, srt));
  const total = introDur + mainDur + outroDur;
  const label = `${file === "output.mp4" ? "" : `${o.aspect} version: `}${filter || intro || outro ? "Making the picture" : "Building final video"}`;
  report("mux", 0, label);

  // the sound: cut and timed like the picture, faded with it
  const { keep, shift } = cutExpressions(edit.cuts);
  const fade = fx.fade && mainDur > 2 ? `afade=t=in:d=0.6,afade=t=out:st=${(mainDur - 0.6).toFixed(3)}:d=0.6` : "";
  const sound = [
    edit.cuts.length ? `aselect='${keep}',asetpts='PTS-(${shift})/TB',aresample=async=1:first_pts=0` : "",
    atempo(edit.speed), fade,
  ].filter(Boolean).join(",");

  const base = ["-y", "-v", "error", "-nostats", "-progress", "pipe:1", "-i", path.basename(src), "-i", "dub_audio.m4a",
    ...(subs ? ["-i", srt] : ["-f", "lavfi", "-t", "1", "-i", "anullsrc"]), ...inputs];
  const tail = [...(subs ? ["-map", "2:0", "-c:s", "mov_text", "-metadata:s:s:0", "language=khm"] : []),
    "-metadata:s:a:0", "language=khm", "-movflags", "+faststart", file];
  // no -shortest: it also counts the subtitle track and would cut the video after the last line
  const encode = ["-c:v", "libx264", "-preset", "veryfast", "-crf", String(CRF[o.quality]), "-pix_fmt", "yuv420p"];
  const aac = ["-c:a", "aac", "-b:a", "192k"];
  // filters go in files (ffmpeg's -/option file): hundreds of cuts would not fit on a Windows command line
  const go = (args: string[]) => run(tool("ffmpeg"), args.flatMap((a, i) => {
    if ((args[i - 1] === "-filter_complex" || args[i - 1] === "-af")) {
      const name = `${args[i - 1].slice(1)}_${file.replace(".mp4", "")}.txt`;
      fs.writeFileSync(path.join(jd, name), a, "utf8");
      return [name];
    }
    return a === "-filter_complex" || a === "-af" ? [`-/${a.slice(1)}`] : [a];
  }), {
    cwd: jd, keepOutput: false,
    onLine: (l) => {
      const m = l.match(/^out_time_us=(\d+)/);
      if (m && total > 0) report("mux", Math.min(1, +m[1] / 1e6 / total), label);
    },
  });

  if (!filter && !intro && !outro) { // nothing changes the picture: copied as it is
    const audio = sound ? ["-af", sound, ...aac] : ["-c:a", "copy"];
    try {
      await go([...base, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", ...audio, ...tail]);
    } catch (e) { // source codec can't go into MP4 as-is; anything else (disk full, file locked) is the real error
      if (!COPY_REFUSED.test(e instanceof Error ? e.message : String(e))) throw e;
      await go([...base, "-map", "0:v:0", "-map", "1:a:0", ...encode, ...audio, ...tail]);
    }
    return;
  }
  let graph = `${filter ?? "[0:v]format=yuv420p[v]"};[1:a]${sound || "anull"}[a]`;
  if (intro || outro) { // every piece in the video's size and sound format, then one after the other
    const { width: W, height: H } = size;
    const fmt = `aformat=sample_fmts=fltp:sample_rates=${SR}:channel_layouts=stereo`;
    let k = base.filter((x) => x === "-i").length; // index of the next input
    const clip = async (f: string, dur: number, name: string) => {
      base.push("-i", f);
      const i = k++;
      graph += `;[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,`
        + `setsar=1,format=yuv420p[${name}v]`;
      graph += (await hasAudio(f)) ? `;[${i}:a]${fmt}[${name}a]` // a clip without sound: silence as long as it
        : `;anullsrc=r=${SR}:cl=stereo,atrim=0:${dur.toFixed(3)},${fmt}[${name}a]`;
      return `[${name}v][${name}a]`;
    };
    const pieces: string[] = [];
    if (intro) pieces.push(await clip(intro, introDur, "in"));
    graph += `;[v]scale=${W}:${H},setsar=1[vm];[a]${fmt}[am]`;
    pieces.push("[vm][am]");
    if (outro) pieces.push(await clip(outro, outroDur, "out"));
    graph += `;${pieces.join("")}concat=n=${pieces.length}:v=1:a=1[vc][ac]`;
    await go([...base, "-filter_complex", graph, "-map", "[vc]", "-map", "[ac]", ...encode, ...aac, ...tail]);
    return;
  }
  // sound without changes stays out of the filter graph: ffmpeg cannot copy a stream that came through one
  if (!sound) graph = graph.replace(/;\[1:a\]anull\[a\]$/, "");
  await go([...base, "-filter_complex", graph, "-map", "[v]", "-map", sound ? "[a]" : "1:a:0", ...encode,
    ...(sound ? aac : ["-c:a", "copy"]), ...tail]);
}

/** What ffmpeg says when a picture can't be copied into MP4 as it is (codec or timestamps the container won't take). */
const COPY_REFUSED = /codec not currently supported|could not find tag for codec|incorrect codec parameters|could not write header|incompatible with output codec|not supported (in|by) (this )?(container|muxer)|non[- ]monoton|invalid dts|invalid pts|bitstream filter/i;

/** The same video in the other shapes asked for (output_9x16.mp4 …); shapes no longer wanted are removed. */
async function moreShapes(jd: string, opts: Opts, meta: Meta, report: Report) {
  const o = parseOut(opts.out), want = o.also.filter((a) => a !== o.aspect);
  for (const a of SHAPES) if (!want.includes(a)) fs.rmSync(path.join(jd, shapeFile(a)), { force: true });
  for (const a of want) await mux(jd, path.join(jd, meta.input), opts, meta.duration, report, shapeFile(a), { ...o, aspect: a });
}

/** Only the picture changed (subtitle style, logo): rebuild the video from the existing Khmer audio. */
export async function render(jd: string, opts: Opts, meta: Meta, report: Report) {
  await mux(jd, path.join(jd, meta.input), opts, meta.duration, report);
  await moreShapes(jd, opts, meta, report);
}

/** One frame at `t` seconds with the subtitles and logo exactly as the video will show them (PNG). */
export async function previewFrame(jd: string, opts: Opts, meta: Meta, t: number, signal?: AbortSignal): Promise<Buffer> {
  const src = path.join(jd, meta.input);
  const { inputs, filter } = await look(jd, src, { ...opts, burn: true }, meta.duration, t, true);
  return run(tool("ffmpeg"), ["-v", "error", "-ss", t.toFixed(3), "-i", path.basename(src),
    "-f", "lavfi", "-i", "anullsrc", "-f", "lavfi", "-i", "anullsrc", ...inputs,
    "-filter_complex", filter!, "-map", "[v]", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"], { cwd: jd, signal });
}

// ---------------------------------------------------------------- thumbnail

export type ThumbOpts = {
  t: number; text: string; color: string; outline: string; size: number; pos: "top" | "middle" | "bottom";
  shape: "16:9" | "9:16"; logo: boolean; pop: boolean;
};
export function parseThumb(v: unknown): ThumbOpts {
  const s = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof ThumbOpts, unknown>>;
  const hex = (x: unknown, d: string) => (typeof x === "string" && /^#[0-9a-f]{6}$/i.test(x) ? x : d);
  return {
    t: num(s.t, 0, 1e6, 0),
    // into an .ass file: braces and backslashes would be read as commands; a new line is \N there
    text: typeof s.text === "string" ? s.text.replace(/[{}\\]/g, "").slice(0, 120) : "",
    color: hex(s.color, "#ffd400"), outline: hex(s.outline, "#000000"), size: num(s.size, 4, 30, 12),
    pos: s.pos === "top" || s.pos === "middle" ? s.pos : "bottom", shape: s.shape === "9:16" ? "9:16" : "16:9",
    logo: s.logo === true, pop: s.pop !== false,
  };
}

/**
 * A thumbnail for YouTube / Facebook: the frame at t, filled to 1280×720 (or 1080×1920), colours lifted, a big
 * title in the subtitle font with a thick outline (libass shapes Khmer correctly), your logo in a corner.
 * Saved as thumbnail.jpg; returns the JPG.
 */
export async function thumbnail(jd: string, opts: Opts, meta: Meta, th: ThumbOpts, signal?: AbortSignal): Promise<Buffer> {
  const [W, H] = th.shape === "9:16" ? [1080, 1920] : [1280, 720];
  const sub = parseSubStyle(opts.sub);
  const px = Math.round((H * th.size) / 100);
  const assHex = (c: string) => `&H00${c.slice(5, 7)}${c.slice(3, 5)}${c.slice(1, 3)}`.toUpperCase();
  const align = { top: 8, middle: 5, bottom: 2 }[th.pos];
  fs.writeFileSync(path.join(jd, "thumb.ass"), ["[Script Info]", "ScriptType: v4.00+", `PlayResX: ${W}`, `PlayResY: ${H}`, "WrapStyle: 0", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: T,${sub.font},${px},${assHex(th.color)},${assHex(th.color)},${assHex(th.outline)},&H96000000,-1,0,0,0,100,100,0,0,1,${Math.max(3, Math.round(px / 9))},${Math.round(px / 14)},${align},${Math.round(W * 0.05)},${Math.round(W * 0.05)},${Math.round(H * 0.06)},1`,
    "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    `Dialogue: 0,0:00:00.00,0:00:10.00,T,,0,0,0,,${th.text.trim().replace(/\r?\n/g, "\\N")}`, ""].join("\n"), "utf8");
  const fontsdir = path.relative(jd, FONTS_DIR).split(path.sep).join("/");
  const logo = th.logo ? logoFile() : null;
  const steps = [`[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`
    + `${th.pop ? ",eq=contrast=1.12:saturation=1.3:brightness=0.02,unsharp=5:5:0.8" : ""}`
    + `${th.text.trim() ? `,subtitles=thumb.ass:fontsdir='${fontsdir}'` : ""}[b]`];
  let last = "b";
  if (logo) {
    steps.push(`[1:v]scale=${Math.round(W * 0.14)}:-2[lg]`, `[b][lg]overlay=W-w-${Math.round(W * 0.03)}:${Math.round(W * 0.03)}[l]`);
    last = "l";
  }
  steps.push(`[${last}]format=yuvj420p[v]`);
  const t = Math.max(0, Math.min(meta.duration - 0.1, th.t));
  const jpg = await run(tool("ffmpeg"), ["-v", "error", "-ss", t.toFixed(3), "-i", meta.input, ...(logo ? ["-i", logo] : []),
    "-filter_complex", steps.join(";"), "-map", "[v]", "-frames:v", "1", "-q:v", "2", "-f", "image2pipe", "-c:v", "mjpeg", "-"], { cwd: jd, signal });
  fs.writeFileSync(path.join(jd, "thumbnail.jpg"), jpg);
  return jpg;
}

// ---------------------------------------------------------------- silent parts

/**
 * Silent parts to cut out (jump cut): where the original sound stays below `db` for at least `min` seconds and
 * nobody speaks (no line, no Khmer voice). A little of each silence is left at both ends, so speech is not clipped.
 */
export async function findSilences(jd: string, meta: Meta, min = 0.8, db = -35, signal?: AbortSignal): Promise<Range[]> {
  const PAD = 0.15;
  let wav = path.join(jd, "audio16k.wav");
  if (!fs.existsSync(wav)) {
    // a video without a sound track is silent from end to end: no pauses to tell apart, nothing to cut
    if (!(await hasAudio(path.join(jd, meta.input)))) return [];
    // under another name until complete: a search stopped half-way (a newer one came) leaves no cut-short track
    const part = path.join(jd, "audio16k.part.wav");
    await run(tool("ffmpeg"), ["-y", "-v", "error", "-i", path.join(jd, meta.input), "-vn", "-ac", "1", "-ar", "16000", part], { signal });
    await fsp.rename(part, wav);
  }
  const quiet: Range[] = [];
  let from = -1;
  await run(tool("ffmpeg"), ["-v", "info", "-nostats", "-i", wav, "-af", `silencedetect=noise=${db}dB:d=${min}`, "-f", "null", "-"], {
    keepOutput: false, signal,
    onLine: (l) => {
      const a = l.match(/silence_start: ([\d.]+)/), b = l.match(/silence_end: ([\d.]+)/);
      if (a) from = +a[1];
      if (b && from >= 0) { quiet.push({ from, to: +b[1] }); from = -1; }
    },
  });
  if (from >= 0) quiet.push({ from, to: meta.duration }); // silent until the end
  // speech: the lines, and the Khmer voice where it runs on after a line
  const speech: Range[] = [];
  if (fs.existsSync(path.join(jd, "segments.json"))) speech.push(...loadSegments(jd).map((s) => ({ from: s.start, to: s.end })));
  const subsFile = path.join(jd, "subs.json");
  if (fs.existsSync(subsFile)) {
    speech.push(...(JSON.parse(fs.readFileSync(subsFile, "utf8")) as Sub[]).map((s) => ({ from: s[0], to: s[4] ?? s[1] })));
  }
  const talk = mergeRanges(speech);
  const out: Range[] = [];
  for (const q of quiet) {
    let parts: Range[] = [{ from: q.from + PAD, to: Math.min(q.to, meta.duration) - PAD }];
    for (const s of talk) { // what is left of the silence outside the speech
      parts = parts.flatMap((p) => (s.to <= p.from || s.from >= p.to ? [p]
        : [{ from: p.from, to: s.from - PAD }, { from: s.to + PAD, to: p.to }]));
    }
    out.push(...parts.filter((p) => p.to - p.from >= min));
  }
  return mergeRanges(out);
}

/**
 * Makes the Khmer voices while the translation is being checked, so they are (partly) there when "Generate Khmer voice"
 * is pressed: Microsoft's service refuses many requests, and a film's voices take minutes of mostly waiting. Each line
 * is kept with the text, voice, speed and pitch it was made from (ttsAll): dub() makes a line changed since again.
 */
export async function voicesAhead(jd: string, opts: Opts, meta: Meta) {
  // a copy of the settings: they can be changed in the editor meanwhile, and a line must match what it is kept with
  await ttsAll(loadSegments(jd), structuredClone(opts), meta.duration, path.join(jd, "tts"), () => {});
}

/** A line as the editor sends it: `was` is its number in the saved lines, none for a new one (made by splitting). */
export type LineIn = Segment & { was?: number };
const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
/** The editor's lines, checked; a message when they can't be used. */
export function parseLines(v: unknown, count: number, duration: number): LineIn[] | string {
  if (!Array.isArray(v) || !v.length || v.length > 50_000) return "Bad request";
  const seen = new Set<number>(), out: LineIn[] = [];
  let at = -1;
  for (const x of v as Partial<Record<keyof LineIn, unknown>>[]) {
    const start = Number(x?.start), end = Number(x?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || start > duration + 1) return `Line ${out.length + 1} has times that can't be used`;
    if (start < at) return `Line ${out.length + 1} starts before the line above it`;
    at = start;
    const was = Number.isInteger(x.was) && (x.was as number) >= 0 && (x.was as number) < count ? x.was as number : undefined;
    if (was !== undefined && seen.has(was)) return "Bad request";
    if (was !== undefined) seen.add(was);
    const n = (q: unknown) => (typeof q === "number" && Number.isFinite(q) ? q : undefined);
    out.push({ start, end, text: str(x.text, 4000), km: str(x.km, 4000).trim(), was,
      ...(n(x.f0) !== undefined && { f0: n(x.f0) }), ...(n(x.db) !== undefined && { db: n(x.db) }),
      ...((x.voice === "male" || x.voice === "female") && { voice: x.voice }), ...(str(x.who, 40).trim() && { who: str(x.who, 40).trim() }) });
  }
  return out;
}

/** Whether lines were split, joined or taken out (the voice files are kept by line number, so they have to move along). */
export const renumbered = (lines: LineIn[], count: number) => lines.length !== count || lines.some((l, i) => l.was !== i);

/** Saves the editor's lines. Each voice already made goes with its line; ttsAll makes only those that no longer fit. */
export async function saveLines(jd: string, lines: LineIn[]) {
  const old = loadSegments(jd);
  if (renumbered(lines, old.length)) {
    const dir = path.join(jd, "tts"), tmp = path.join(jd, "tts.moving");
    // copied aside under the new numbers, then swapped in: a crash half-way must not leave voices at the wrong lines
    await fsp.rm(tmp, { recursive: true, force: true });
    if (fs.existsSync(dir)) {
      await fsp.mkdir(tmp, { recursive: true });
      const move = lines.flatMap((l, i) => (l.was === undefined ? [] : [
        [path.join(dir, `${l.was}.mp3`), path.join(tmp, `${i}.mp3`)], [path.join(dir, `${l.was}.pcm`), path.join(tmp, `${i}.pcm`)], [path.join(dir, `${l.was}.key`), path.join(tmp, `${i}.key`)]]));
      await mapLimit(move, 16, async ([a, b]) => {
        if (!fs.existsSync(a)) return;
        await fsp.link(a, b).catch(() => fsp.copyFile(a, b)); // (a link keeps its time, which what is made from a voice remembers)
      });
      try { // the finished clips stay finished (placeClips): the name in `src` follows
        const made = JSON.parse(await fsp.readFile(path.join(dir, "clips.json"), "utf8")) as Record<number, Made>;
        await fsp.writeFile(path.join(tmp, "clips.json"), JSON.stringify(Object.fromEntries(lines.flatMap((l, i) => {
          const m = l.was === undefined ? undefined : made[l.was];
          return m ? [[i, { ...m, src: m.src.replace(/^\d+/, String(i)) }]] : [];
        }))), "utf8");
      } catch { /* none, or unreadable: the clips are made again */ }
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
      saveSegments(jd, lines.map(({ was: _, ...s }) => s));
      await fsp.rename(tmp, dir);
    }
  }
  const segs = lines.map(({ was: _, ...s }) => s);
  saveSegments(jd, segs);
  writeSrt(path.join(jd, "original.srt"), segs.map((s) => [s.start, s.end, s.text]));
}

/** Who says each line, by the sound of the voices: "Person 1" is the one who talks most ("" when it can't be told). */
export async function findPeople(jd: string, meta: Meta): Promise<string[]> {
  if (!peopleAvailable()) throw new Error("Telling people apart is not installed - close the app and run start.cmd (setup installs it)");
  const segs = loadSegments(jd), voices = path.join(jd, VOCALS);
  // (the voices without the music when they are there: clearer)
  const wav = stemsReady(jd, meta.duration) ? voices : path.join(jd, "audio16k.wav");
  if (!fs.existsSync(wav)) throw new Error("This project's sound is not there any more");
  const { who } = await people(jd, wav, segs.map((s) => [s.start, s.end]));
  return who.map((n) => (n === null ? "" : `Person ${n + 1}`));
}

/** Makes the voices (`only`: of these lines) and the layers; returns a warning when some lines could not be voiced. */
export async function dub(jd: string, opts: Opts, meta: Meta, report: Report, only?: number[]): Promise<string | undefined> {
  const segs = loadSegments(jd);
  if (segs.some((s) => !s.voice) && fs.existsSync(path.join(jd, "audio16k.wav"))) { // jobs from before analysis
    await analyzeSpeakers(jd, segs, report);
    saveSegments(jd, segs);
  }
  const ttsDir = path.join(jd, "tts");
  const wanted = segs.map((_, i) => i).filter((i) => !only || only.includes(i));
  const { failed, reason } = await ttsAll(segs, opts, meta.duration, ttsDir, report, only && wanted);
  // the voices apart from the music are made in the background (the editor asks for them), not here
  await layers(jd, segs, opts, meta, report, false);
  if (failed.length) {
    const shown = failed.slice(0, 6).map((i) => i + 1).join(", ");
    return `No Khmer voice for ${failed.length > 6 ? `${failed.length} lines (${shown}, ...)` : `line${failed.length > 1 ? "s" : ""} ${shown}`}`
      + `: ${reason || "nothing to say in it"}`;
  }
  return undefined;
}

/**
 * The separate layers the editor previews live: the Khmer voice track, subtitles timed to it and, when asked for,
 * the original voices apart from the music. Nothing is merged here - that is export's job.
 */
async function layers(jd: string, segs: Segment[], opts: Opts, meta: Meta, report: Report, stems = true): Promise<Clip[]> {
  const src = path.join(jd, meta.input);
  if (stems && wantsStems(opts)) await separateVoices(jd, meta, report); // done once per video, then kept
  const clips = await placeClips(segs, path.join(jd, "tts"), segs.map((_, i) => path.join(jd, "tts", `${i}.mp3`)), meta.duration, opts.match !== false, report);
  await writeVoiceTrack(jd, clips, meta.duration); // the clips stay for the next export (placeClips)
  writeSubs(jd, timedSubs(segs, clips, meta.duration));
  return clips;
}

/**
 * Whether the original voices are to be handled apart from the music (removed or at their own level). Without the
 * voice tools they can't be separated: the original sound is then only lowered under the Khmer.
 */
const wantsStems = (opts: Opts) => parseMix(opts.mix).split && opts.bgMode === "duck" && separationAvailable();

/** Splits the original sound into voices and music & effects (vocals.wav, background.wav); kept once made. */
export async function separateVoices(jd: string, meta: Pick<Meta, "input" | "duration">, report: Report) {
  if (!separationAvailable()) throw new Error("Separating voices from music is not installed - close the app and run start.cmd again (setup installs it)");
  if (!(await hasAudio(path.join(jd, meta.input)))) throw new Error("This video has no sound track - there are no voices to separate");
  report("separate", 0, "Separating voices from music");
  await separate(jd, path.join(jd, meta.input), meta.duration,
    (f) => report("separate", f, `Separating voices from music ${Math.round(f * 100)}%`));
}

/** Export: merge every layer, with the settings chosen in the editor, into one video. */
export async function remix(jd: string, opts: Opts, meta: Meta, report: Report) {
  if (!editOnly(opts) && !fs.existsSync(path.join(jd, "tts"))) throw new Error("Generate the Khmer voice first");
  await finish(jd, editOnly(opts) ? [] : loadSegments(jd), opts, meta, report);
}

async function finish(jd: string, segs: Segment[], opts: Opts, meta: Meta, report: Report) {
  const src = path.join(jd, meta.input);
  // a project only edited: no voice layers, the mix is the video's own sound (levels, noise reduction, music)
  const clips = editOnly(opts) ? [] : await layers(jd, segs, opts, meta, report);
  await mix(jd, src, segs, clips, meta.duration, opts, report);
  await mux(jd, src, opts, meta.duration, report);
  await moreShapes(jd, opts, meta, report);
}

/** Khmer subtitles follow the dubbed speech, held until the original line ends. */
function timedSubs(segs: Segment[], clips: Clip[], duration: number): Sub[] {

  const placed = new Map<number, [number, number]>(clips.map((c) => [c.i, [c.pos / SR, (c.pos + c.len) / SR]]));
  return segs.map((s, i) => {
    const [a, b] = placed.get(i) ?? [s.start, s.start];
    let nxt = duration;
    for (let j = i + 1; j < segs.length; j++) {
      const p = placed.get(j);
      if (p) { nxt = p[0]; break; }
    }
    return [a, Math.min(Math.max(b, s.end, a + 1), Math.max(nxt - 0.02, b)), s.km, s.text, b];
  });
}
