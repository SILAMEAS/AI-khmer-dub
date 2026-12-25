import { fs, path } from "./rt";
import { dub, editOnly, knownVoice, loadSegments, prepare, remix, render, renumbered, saveLines, separateVoices, voicesAhead, type LineIn, type Meta, type Opts } from "./pipeline";
import { checkStop, stoppable, stopSignal } from "./stop";
import { JOBS_DIR } from "./tools";
import { setMaxListeners } from "node:events";

export type Job = {
  id: string;
  status: "queued" | "running" | "review" | "done" | "error";
  stage: string;
  progress: number;
  message: string;
  error?: string;
  opts: Opts;
  meta?: Meta;
  title: string;
  created: number;
  version?: number;
  exported?: number; // the version output.mp4 was made at; older than `version` when the voices changed since
  // a background task that leaves the job as it is (the editor stays usable), e.g. separating voices from music
  task?: { name: "separate"; progress: number; message: string };
  taskError?: string;
  action?: "prepare" | "voices" | "export"; // what it did last: "Try again" does that once more
  voiceWarning?: string; // some lines have no Khmer voice: the editor offers to make only those
  timings?: Record<string, number>; // seconds spent per stage
  words?: "subtitles" | "speech"; // where its words come from, once that is known
};

// Kept on globalThis so all route bundles (and dev hot reloads) share one queue.
// bg: separating voices from music in the background has its own lane - in the main queue a 2-hour film's
// separation (~20 min) kept "Generate Khmer voice" waiting with nothing to show, though the voice comes from
// Microsoft's servers and hardly needs this PC.
// work: what each job has queued or running, so it can be stopped.
type Work = { ctl: AbortController; started: boolean; done: Promise<void>; end: () => void; kind: "main" | "separate" | "ahead" };
type Store = { jobs: Map<string, Job>; queue: Promise<void>; bg?: Promise<void>; ahead?: Promise<void>; work?: Map<string, Set<Work>>;
  anew?: string[] }; // finished with a voice removed since: voiced again with the normal ones
const g = globalThis as unknown as { __khmerDub?: Store };

function init(): Store {
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  const jobs = new Map<string, Job>(), anew: string[] = [];
  for (const id of fs.readdirSync(JOBS_DIR)) {
    const f = path.join(JOBS_DIR, id, "job.json");
    if (!fs.existsSync(f)) continue;
    let job: Job;
    try {
      // (without a byte-order mark: Notepad or PowerShell put one in front of a file they save)
      job = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) { // a damaged project must not stop the app: it is left out (its files stay)
      console.error(`Skipping project ${id}: its job.json cannot be read`, e);
      continue;
    }
    job.task = undefined; // a background task does not survive a restart; it is started again when needed
    if ((job.opts.voice as string) === "like" && job.status === "done") anew.push(job.id);
    for (const old of ["like", "real"]) fs.rmSync(path.join(JOBS_DIR, id, "tts", old), { recursive: true, force: true }); // that choice's sound files
    job.opts.voice = knownVoice(job.opts.voice); // made when voice cloning was a choice: boy or girl voices now
    if (job.status === "queued" || job.status === "running") {
      Object.assign(job, { status: "error", error: "Server restarted while this job was running" });
    }
    jobs.set(job.id, job);
  }
  return { jobs, queue: Promise.resolve(), anew };
}

const store = (g.__khmerDub ??= init());
export const jobs = store.jobs;
export const jobDir = (id: string) => path.join(JOBS_DIR, id);

/** Written whole or not at all (a crash or power cut mid-write would otherwise leave a broken job.json). */
export function save(job: Job) {
  const dir = jobDir(job.id);
  if (!fs.existsSync(dir)) return; // deleted meanwhile (e.g. while separating in the background)
  const f = path.join(dir, "job.json");
  fs.writeFileSync(f + ".tmp", JSON.stringify(job, null, 1), "utf8");
  fs.renameSync(f + ".tmp", f);
}

/** Progress updates; also adds up how many seconds each stage took (job.timings). */
const reporter = (job: Job) => {
  let current = "", since = Date.now();
  job.timings ??= {};
  return (stage: string, frac: number, message: string) => {
    const now = Date.now();
    if (current) job.timings![current] = Math.round(((job.timings![current] ?? 0) + (now - since) / 1000) * 10) / 10;
    current = stage;
    since = now;
    Object.assign(job, { stage, progress: Math.round(frac * 1000) / 1000, message });
    if (stage === "transcribe") {
      if (/^Looking for subtitles/.test(message)) job.words = undefined;
      else if (/^(Reading|Using) .*subtitle/.test(message)) job.words = "subtitles";
      else if (/^(Finding where people|Recognising|Listening)/.test(message)) job.words = "speech";
    }
  };
};

function fail(job: Job, e: unknown) {
  if (stopSignal()?.aborted) { markStopped(job); return; } // stopped on purpose: not an error to report
  console.error(e);
  Object.assign(job, { status: "error", error: e instanceof Error ? e.message : String(e), message: "Failed" });
  save(job);
}

/** Stopped by the user: shown like a failed step, so it can be tried again (finished work is kept) or deleted. */
function markStopped(job: Job) {
  Object.assign(job, { status: "error", message: "Stopped", error: "You stopped this project. Finished work is kept." });
  save(job);
}

/** Batch: the project goes on to the exported video by itself, once (afterwards it is edited like any other). */
async function autoExport(job: Job, report: ReturnType<typeof reporter>) {
  if (!job.opts.autoExport) return;
  job.opts.autoExport = false;
  job.action = "export";
  save(job);
  await remix(jobDir(job.id), job.opts, job.meta!, report);
  report("done", 1, "Done");
  job.exported = job.version;
  Object.assign(job, { message: "Exported" });
  save(job);
}

async function runDub(job: Job, only?: number[]) {
  try {
    Object.assign(job, { status: "running", error: undefined, action: "voices" });
    save(job);
    const report = reporter(job);
    const warning = await dub(jobDir(job.id), job.opts, job.meta!, report, only);
    job.voiceWarning = warning;
    report("done", 1, "Done"); // closes the last stage's timing
    job.version = (job.version ?? 0) + 1;
    await autoExport(job, report);
    Object.assign(job, { status: "done", stage: "done", progress: 1, message: warning ?? (job.exported === job.version ? "Exported" : "Ready to edit and export") });
    save(job);
  } catch (e) { fail(job, e); }
}

async function runPrepare(job: Job) {
  try {
    job.status = "running";
    save(job);
    const report = reporter(job);
    job.meta = await prepare(jobDir(job.id), job.opts, report, (of) => startSeparate(job, of));
    checkStop();
    report("review", 1, "");
    if (editOnly(job.opts)) { // nothing to voice: straight to the editor
      job.version = (job.version ?? 0) + 1;
      await autoExport(job, report);
      Object.assign(job, { status: "done", stage: "done", progress: 1, message: job.exported === job.version ? "Exported" : "Ready to edit" });
      save(job);
      return;
    }
    if (job.opts.review && !job.opts.autoExport) {
      Object.assign(job, { status: "review", stage: "review", progress: 1,
        message: "Check the Khmer translation, then generate the voice" });
      save(job);
      startAhead(job);
      return;
    }
  } catch (e) {
    if (stopSignal()?.aborted) void stopWork(job, (w) => w.kind === "separate"); // started along the way: stops with it
    fail(job, e);
    return;
  }
  await runDub(job);
}

/** What a queued job waits for, in words (a long wait with only "Waiting in queue" looks like a freeze). */
function waiting(job: Job) {
  const ahead = [...jobs.values()].filter((j) => j !== job && (j.status === "running" || j.status === "queued"));
  const now = ahead.find((j) => j.status === "running");
  if (!now) return "Waiting in queue";
  const name = (now.meta?.title || now.title || "another video").slice(0, 40);
  return `Waiting for "${name}" (${now.message.slice(0, 40)})${ahead.length > 1 ? ` and ${ahead.length - 1} more` : ""}`;
}

/** Work that does not end this long after it was stopped is left behind, so the projects waiting go on. */
const STOP_GRACE = 15_000;
const workOf = (id: string) => {
  const all = (store.work ??= new Map());
  let set = all.get(id);
  if (!set) all.set(id, (set = new Set()));
  return set;
};

/** `fn` as a piece of work of this job that stopJob() can end, also while it still waits for its turn. */
function stoppableWork(job: Job, fn: () => Promise<void>, kind: Work["kind"] = "main"): () => Promise<void> {
  const ctl = new AbortController();
  setMaxListeners(0, ctl.signal); // a job runs many programs at once, each listening
  let ended!: () => void;
  const done = new Promise<void>((r) => (ended = r));
  const mine = workOf(job.id);
  const work: Work = { ctl, started: false, done, kind, end: () => { mine.delete(work); ended(); } };
  mine.add(work);
  return async () => {
    if (ctl.signal.aborted) return;
    work.started = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<void>((r) => ctl.signal.addEventListener("abort", () => {
      timer = setTimeout(() => { if (kind === "main") markStopped(job); r(); }, STOP_GRACE);
    }, { once: true }));
    try { await Promise.race([stoppable(ctl.signal, fn), gaveUp]); } catch (e) { console.error(e); } finally {
      clearTimeout(timer);
      work.end();
    }
  };
}

/**
 * Stops what a job is doing, or takes it out of the queue, and resolves once its programs have ended (after
 * STOP_GRACE at the latest). `everything`: also what it does in the background (before it is deleted).
 */
export const stopJob = (job: Job, everything = false) => stopWork(job, (w) => everything || w.kind === "main");

async function stopWork(job: Job, which: (w: Work) => boolean) {
  const stopping = [...workOf(job.id)].filter(which);
  for (const w of stopping) {
    if (w.kind === "main") job.message = "Stopping…";
    w.ctl.abort("stopped by the user");
    if (w.started) continue;
    w.end(); // still waiting for its turn: nothing to wait for
    if (w.kind === "separate") job.task = undefined; else if (w.kind === "main") markStopped(job);
  }
  await Promise.all(stopping.map((w) => w.done));
}

// One heavy job at a time: whisper and ffmpeg already use every CPU core.
const enqueue = (job: Job, fn: () => Promise<void>) => {
  const work = stoppableWork(job, fn);
  store.queue = store.queue.then(work, work);
};

export function startJob(job: Job) {
  job.action = "prepare";
  jobs.set(job.id, job);
  save(job);
  enqueue(job, () => runPrepare(job));
}

/** The first step failed (e.g. the PC ran out of memory): run it again; a downloaded video is used again. */
export function retryPrepare(job: Job) {
  Object.assign(job, { status: "queued", stage: "queued", progress: 0, message: waiting(job), error: undefined });
  startJob(job);
}

/**
 * Rebuild only the video picture (new subtitle style, logo or format); voices and audio stay as they are.
 * With `sound`, the Khmer lines already made are also mixed again (new sound levels).
 */
export function startRender(job: Job, sound = false) {
  Object.assign(job, { action: "export", status: "queued", stage: "queued", progress: 0, message: waiting(job), error: undefined });
  save(job);
  enqueue(job, async () => {
    try {
      Object.assign(job, { status: "running" });
      save(job);
      const report = reporter(job);
      await (sound ? remix : render)(jobDir(job.id), job.opts, job.meta!, report);
      report("done", 1, "Done");
      const version = (job.version ?? 0) + 1;
      Object.assign(job, { status: "done", stage: "done", progress: 1, message: "Exported", version, exported: version });
      save(job);
    } catch (e) { fail(job, e); }
  });
}

/** Separate the original voices from the music, without touching the job's state (the editor keeps working). */
export function startSeparate(job: Job, of: Pick<Meta, "input" | "duration"> = job.meta!) {
  if (job.task) return;
  Object.assign(job, { task: { name: "separate", progress: 0, message: "Waiting to separate voices from music" }, taskError: undefined });
  save(job);
  const lane = (fn: () => Promise<void>) => { store.bg = (store.bg ?? Promise.resolve()).then(fn, fn); };
  lane(stoppableWork(job, async () => {
    try {
      await separateVoices(jobDir(job.id), of, (_stage, progress, message) => (job.task = { name: "separate", progress, message }));
    } catch (e) {
      console.error(e);
      if (!stopSignal()?.aborted) job.taskError = e instanceof Error ? e.message : String(e);
    } finally {
      job.task = undefined;
      save(job);
    }
  }, "separate"));
}

/** The voices while the translation is checked (voicesAhead), in a lane of its own: it is waiting, not computing. */
function startAhead(job: Job) {
  const work = stoppableWork(job, async () => {
    // left out when it fails: the voices are then made when asked for, and the reason is shown there
    try { await voicesAhead(jobDir(job.id), job.opts, job.meta!); } catch (e) { if (!stopSignal()?.aborted) console.error(e); }
  }, "ahead");
  store.ahead = (store.ahead ?? Promise.resolve()).then(work, work);
}

/** Saves the editor's lines. When their numbers change, voices being made ahead stop first (they are kept by number) and go on after. */
export async function storeLines(job: Job, lines: LineIn[]) {
  const moved = renumbered(lines, loadSegments(jobDir(job.id)).length);
  if (moved) await stopWork(job, (w) => w.kind === "ahead");
  await saveLines(jobDir(job.id), lines);
  if (job.meta) job.meta.segments = lines.length;
  save(job);
  if (moved && job.status === "review") startAhead(job);
}

/** `only`: the voices of just these lines (one that failed, retried on its own). */
export function startDub(job: Job, only?: number[], lines?: LineIn[]) {
  // the voices made ahead end here (two at once would write the same files); the lines finished so far are kept
  const ahead = stopWork(job, (w) => w.kind === "ahead");
  Object.assign(job, { action: "voices", status: "queued", stage: "queued", progress: 0, message: waiting(job), error: undefined });
  save(job);
  // the lines are saved now, not when its turn comes: they must not be lost when it is stopped while it waits
  const stored = (async () => {
    if (!lines) return;
    if (renumbered(lines, loadSegments(jobDir(job.id)).length)) await ahead;
    await saveLines(jobDir(job.id), lines);
    job.meta!.segments = lines.length;
  })();
  stored.catch(() => {}); // told below and by the caller
  enqueue(job, async () => {
    await ahead;
    try { await stored; } catch (e) { fail(job, e); return; }
    await runDub(job, only);
  });
  return stored;
}

// (once, at the start of the server; not while the app is being built)
if (store.anew?.length && process.env.NEXT_PHASE !== "phase-production-build") {
  for (const id of store.anew.splice(0)) startDub(jobs.get(id)!);
}
