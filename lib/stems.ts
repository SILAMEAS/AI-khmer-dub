/**
 * Bridge to the Python workers, installed by: npm run setup (start.cmd).
 * scripts/separate.py takes the original voices apart from the music and effects, so the dub can remove or lower
 * them on their own; scripts/listen.py recognises speech, faster than whisper.cpp; scripts/speak.py says the Khmer lines in
 * the actors' own voices; scripts/like.py makes a Khmer line sound like the actor, quickly, and tells people apart.
 */
import { fs, fsp, path } from "./rt";
import { orStop } from "./stop";
import { MODELS_DIR, ROOT, run, tool } from "./tools";

const PY_DIR = path.join(ROOT, "py");
const PYTHON = path.join(PY_DIR, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const SCRIPT = path.join(ROOT, "scripts", "separate.py"), LISTEN = path.join(ROOT, "scripts", "listen.py");
const SPEAK = path.join(ROOT, "scripts", "speak.py"), LIKE = path.join(ROOT, "scripts", "like.py");

// .packages.json: written by setup only once the packages installed and load (a half-finished install has none)
export const separationAvailable = () =>
  fs.existsSync(PYTHON) && fs.existsSync(path.join(PY_DIR, "venv", ".packages.json")) && fs.existsSync(SCRIPT);

// models/listen/.ready: written by setup only once its packages and files are there, whole, and load
export const listenAvailable = () => fs.existsSync(PYTHON) && fs.existsSync(LISTEN)
  && fs.existsSync(path.join(MODELS_DIR, "listen", ".ready")) && fs.existsSync(path.join(PY_DIR, "listen"));

/** Recognises the speech of a 16 kHz mono WAV; the answer looks like whisper.cpp's JSON. */
export const listen = <T>(jd: string, wav: string, language: string, onProgress: (f: number) => void) =>
  worker<T>("listen", jd, { wav, language }, onProgress, LISTEN, false);

// models/like/.ready: written by setup only once its files are there, whole, and work
export const likeAvailable = () => separationAvailable() && fs.existsSync(LIKE) && fs.existsSync(path.join(MODELS_DIR, "like", ".ready"));

// models/speak/.ready: written by setup only once the voice program and its models are there, whole, and it spoke
export const speakAvailable = () => separationAvailable() && fs.existsSync(SPEAK)
  && fs.existsSync(path.join(MODELS_DIR, "speak", ".ready")) && fs.existsSync(path.join(PY_DIR, "listen"));

/** How much each phrase and the next one sound like the same person (null: can't be told). */
export const turns = (jd: string, wav: string, phrases: [number, number][], onProgress: (f: number) => void) =>
  worker<{ same: (number | null)[] }>("turns", jd, { wav, phrases }, onProgress, LIKE, false);

export type LikeItem = { n: number; src: string; out: string };
/** Made Khmer lines (`src`) changed to the sound of the person who says line `n` (vocals.wav has to be there). */
export const soundLike = (jd: string, lines: [number, number, string][], items: LikeItem[], onProgress: (f: number) => void, onLine: (n: number) => void) =>
  worker<object>("like", jd, { vocals: path.join(jd, VOCALS), lines, items }, onProgress, LIKE, false, (l) => {
    const m = l.match(/^DONE (\d+)/);
    if (m) onLine(+m[1]);
  });

export type SpeakItem = { text: string; start: number; end: number; out: string; seed: number };
/** Khmer lines in the actors' own voices (vocals.wav has to be there); `onLine`: a line is made, or stayed unclear. */
export const speak = (jd: string, items: SpeakItem[], onLine: (n: number, clear: boolean) => void) =>
  worker<{ unclear: number[] }>("speak", jd, { vocals: path.join(jd, VOCALS), items }, () => {}, SPEAK, true, (l) => {
    const m = l.match(/^(DONE|UNCLEAR) (\d+)/);
    if (m) onLine(+m[2], m[1] === "DONE");
  });

/** The words said in short sounds (16-bit mono files), "" for a laugh, a cry or a gasp. */
export const wordsIn = (jd: string, clips: string[], rate: number, language: string, onProgress: (f: number) => void) =>
  worker<{ words: string[] }>("words", jd, { clips, rate, language }, onProgress, LISTEN, false);

/** Runs one worker command; `onProgress` gets 0..1. Request and result travel as JSON files in the job folder. */
async function worker<T>(cmd: string, jd: string, req: object, onProgress: (frac: number) => void, script = SCRIPT,
                         background = true, onLine?: (line: string) => void): Promise<T> {
  if (script === SCRIPT && !separationAvailable()) {
    throw new Error("Separating voices from music is not installed - close the app and run start.cmd again (setup installs it)");
  }
  const reqFile = path.join(jd, `py_${cmd}.json`), resFile = path.join(jd, `py_${cmd}.result.json`);
  await fsp.writeFile(reqFile, JSON.stringify(req), "utf8");
  await fsp.rm(resFile, { force: true });
  const tmp = path.join(PY_DIR, "tmp"); // keep big temp files next to the models, not on the system drive
  await fsp.mkdir(tmp, { recursive: true });
  // without the PC's own Python settings (e.g. Anaconda's PYTHONPATH): they would load other versions of the packages
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE)$/i.test(k)) delete env[k];
  await run(PYTHON, ["-u", script, cmd, reqFile, resFile], {
    // the separation runs while the editor, the voices or the next video are worked on: at normal priority it took most of the
    // processor from them (mixing a 99-minute film took 95-177 s instead of about 20 s)
    background,
    env: { ...env, TMP: tmp, TEMP: tmp, PYTHONIOENCODING: "utf-8", PYTHONNOUSERSITE: "1" },
    onLine: (l) => {
      const m = l.match(/^PROGRESS (\d+) (\d+)/);
      if (m && +m[2] > 0) onProgress(+m[1] / +m[2]);
      else onLine?.(l);
    },
  });
  const res = JSON.parse(await fsp.readFile(resFile, "utf8")) as T;
  await fsp.rm(reqFile, { force: true });
  await fsp.rm(resFile, { force: true });
  return res;
}

export const VOCALS = "vocals.wav", BACKGROUND = "background.wav";

const STEM_SR = 44100; // the worker writes 16-bit WAV at this rate: voices mono, music & effects stereo

/**
 * Whether both tracks are there and complete. A track cut short (the app closed while separating, before files
 * were written under a temporary name) or holding only a WAV header does not count: it is made again.
 */
export function stemsReady(jd: string, duration: number) {
  const size = (f: string) => { try { return fs.statSync(path.join(jd, f)).size; } catch { return 0; } };
  const want = (channels: number) => Math.max(4096, duration * STEM_SR * 2 * channels * 0.9);
  return size(VOCALS) >= want(1) && size(BACKGROUND) >= want(2);
}

/** Voices and music/effects as separate tracks (for a dub without the old voices). */
export function separate(jd: string, input: string, duration: number, onProgress: (f: number) => void): Promise<void> {
  // asked for again while it runs (the background task, then an export): wait for the same run, never two at once
  const busy = (g.__khmerSeparating ??= new Map());
  const now = busy.get(jd);
  if (now) { now.listeners.add(onProgress); return orStop(now.done); }
  const listeners = new Set([onProgress]);
  const done = separateOnce(jd, input, duration, (f) => listeners.forEach((l) => l(f))).finally(() => busy.delete(jd));
  busy.set(jd, { done, listeners });
  return done;
}
const g = globalThis as unknown as { __khmerSeparating?: Map<string, { done: Promise<void>; listeners: Set<(f: number) => void> }> };

async function separateOnce(jd: string, input: string, duration: number, onProgress: (f: number) => void) {
  if (stemsReady(jd, duration)) return;
  // written under temporary names and renamed only when complete, so an interrupted run never looks finished
  const part = (f: string) => path.join(jd, f.replace(".wav", ".part.wav"));
  try {
    await worker("separate", jd, {
      input, duration, ffmpeg: tool("ffmpeg"), vocals: part(VOCALS), background: part(BACKGROUND),
    }, onProgress);
    for (const f of [VOCALS, BACKGROUND]) {
      await fsp.rm(path.join(jd, f), { force: true });
      await fsp.rename(part(f), path.join(jd, f));
    }
    if (!stemsReady(jd, duration)) throw new Error("Separating voices from music gave too little sound - does the video have an audio track?");
  } catch (e) {
    for (const f of [VOCALS, BACKGROUND]) await fsp.rm(path.join(jd, f), { force: true });
    throw e;
  } finally {
    for (const f of [VOCALS, BACKGROUND]) await fsp.rm(part(f), { force: true });
  }
}
