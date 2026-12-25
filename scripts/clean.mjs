// Removes models and programs of older versions of the app that nothing uses any more. start.cmd runs it at every
// start, before anything is downloaded (a PC that pulls new code gets its space back first), and setup at its end.
// Only bin/, models/ and py/ are looked at: never the projects (jobs/), the logo or the keys (branding/).
// A new model must be added to the lists below, or it is removed again.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODELS = { best: "ggml-large-v3-turbo-q8_0.bin", balanced: "ggml-medium-q5_0.bin", fast: "ggml-small-q5_1.bin" };
export const OLD_BEST = "ggml-large-v3-turbo-q5_0.bin"; // replaced by the q8 version: faster and more accurate
const VAD = "ggml-silero-v5.1.2.bin";
const DEMUCS = "models--adefossez--HTDemucs"; // the only model the app takes from Hugging Face's cache

/** `separation`: false = installed without removing the voices, its models go too. `downloads`: also unfinished ones. */
export function cleanUnused(root, { separation = true, downloads = false } = {}) {
  const bin = path.join(root, "bin"), models = path.join(root, "models"), py = path.join(root, "py");
  let freed = 0;
  const sizeOf = (p) => {
    try {
      const s = fs.lstatSync(p);
      return s.isDirectory() ? fs.readdirSync(p).reduce((n, e) => n + sizeOf(path.join(p, e)), 0) : s.size;
    } catch { return 0; }
  };
  const remove = (p, why) => {
    const n = sizeOf(p);
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 });
    } catch (e) { return console.log(`  ! could not remove ${path.relative(root, p)} (${e.code}): in use? next time then`); }
    freed += n;
    console.log(`  - ${path.relative(root, p)}  (${why}, ${(n / 1e6).toFixed(0)} MB)`);
  };
  /** Removes everything in dir that is not named in keep. */
  const keepOnly = (dir, keep, why = "not used by the app") => {
    if (!fs.existsSync(dir)) return;
    const k = keep.map((n) => n.toLowerCase());
    for (const name of fs.readdirSync(dir)) if (!k.includes(name.toLowerCase())) remove(path.join(dir, name), why);
  };

  const exe = process.platform === "win32" ? ".exe" : "";
  keepOnly(bin, [...["ffmpeg", "ffprobe", "yt-dlp", "deno", "aria2c"].map((n) => n + exe), "whisper", "node", ".yt-dlp-checked"]);

  const hub = path.join(models, "hf", "hub");
  // Demucs' older place (models/torch) is still its spare one until the copy in hf/ is there
  const snapshots = path.join(hub, DEMUCS, "snapshots");
  const demucs = fs.existsSync(snapshots) && fs.readdirSync(snapshots, { recursive: true }).some((f) => /\.(safetensors|th)$/.test(f)
    && fs.existsSync(path.join(snapshots, f)));
  keepOnly(models, [...Object.values(MODELS), ...(fs.existsSync(path.join(models, MODELS.best)) ? [] : [OLD_BEST]), VAD,
    "hf", "mdx", "listen", ...(demucs ? [] : ["torch"]), ...(separation ? ["like", "read", "sense", "europe"] : [])]);
  keepOnly(path.join(models, "mdx"), ["Kim_Vocal_2.onnx", "cache"]);
  keepOnly(path.join(models, "like"), [".ready", "campplus.onnx"]); // (the others: voices similar to the actors, removed)
  keepOnly(py, ["python", "venv", "tmp", "cache", "opencl", "listen", "sense"]); // (src/: voice cloning's code)

  if (fs.existsSync(hub)) {
    for (const repo of fs.readdirSync(hub).filter((d) => d.startsWith("models--") && d !== DEMUCS)) { // voice cloning's
      remove(path.join(hub, repo), "model not used by the app any more");
      fs.rmSync(path.join(hub, ".locks", repo), { recursive: true, force: true });
    }
    // when a model is updated, the old version stays next to the new one
    const dir = path.join(hub, DEMUCS), refs = path.join(dir, "refs"), blobs = path.join(dir, "blobs");
    const current = fs.existsSync(refs) && fs.existsSync(snapshots)
      ? fs.readdirSync(refs, { withFileTypes: true }).filter((r) => r.isFile()) // (refs/pr/ is a folder)
        .map((r) => fs.readFileSync(path.join(refs, r.name), "utf8").trim()) : [];
    if (current.length) keepOnly(snapshots, current, "older version of HTDemucs");
    if (current.length && downloads && fs.existsSync(blobs)) {
      // with symbolic links the files live in blobs/: keep the ones the current version links to
      const used = [];
      const walk = (p) => {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          const f = path.join(p, e.name);
          if (e.isSymbolicLink()) used.push(path.basename(fs.readlinkSync(f)));
          else if (e.isDirectory()) walk(f);
        }
      };
      walk(snapshots);
      keepOnly(blobs, used, "older version or unfinished download");
    }
  }
  return freed;
}

export const sizeText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.ceil(n / 1e6)} MB`);

// run by itself (start.ps1); trouble here must never stop the app from starting
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = path.resolve(import.meta.dirname, ".."), lock = path.join(root, ".setup.lock");
    // (setup busy in another window: its half-finished downloads are not old files)
    let busy = false;
    try { process.kill(Number(fs.readFileSync(lock, "utf8")) || -1, 0); busy = true; } catch (e) { busy = e.code === "EPERM"; }
    const freed = busy ? 0 : cleanUnused(root);
    if (freed) console.log(`Old models and programs the app does not use were removed: ${sizeText(freed)} freed\n`);
  } catch (e) { console.warn(`  ! Old files could not be cleaned up (${e.message}) - next time then`); }
}
