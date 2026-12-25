// Installs everything the app needs, in one go. Safe to run again: finished steps are skipped.
//
//   npm run setup                       everything, incl. removing the original voices from the music
//   npm run setup -- --no-separation    without it (no Python, ~5 GB less): the original voices can only be lowered,
//                                       and speech recognition takes twice as long
//   npm run setup -- --all              also the medium + small Whisper models
//   npm run setup -- --no-build         don't build the app at the end
//   npm run setup -- --clean            reinstall programs and packages from scratch (keeps the downloaded models)
//
// It also repairs itself: a program that no longer starts is downloaded again, a broken Node or Python
// install is rebuilt, and leftovers of interrupted runs and files the app does not use are removed.
//
// Everything stays inside this folder (bin/, models/, py/), on whatever drive the project is on - nothing is
// installed on the system drive: ffmpeg goes to bin/, a portable Python to py/python (downloaded when missing).
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cleanUnused, MODELS, OLD_BEST, sizeText } from "./clean.mjs";

const root = path.resolve(import.meta.dirname, "..");
const bin = path.join(root, "bin");
const models = path.join(root, "models");
const args = process.argv.slice(2);
// (--no-clone: its old name, still in .setup-done.json of installs from when the app also cloned voices)
const wantSeparation = !args.includes("--no-separation") && !args.includes("--no-clone");
// Without the PC's own Python, pip and model-folder settings (for every program setup runs): Anaconda's
// PYTHONPATH would mix other versions of the packages in (PYTHONHOME even stops the venv from starting), a
// PIP_TARGET / PIP_USER / PIP_PREFIX would install outside py/venv, and HF_HUB_CACHE & co. would put the
// models in another folder.
for (const k of Object.keys(process.env)) {
  if (/^(PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PIP_TARGET|PIP_USER|PIP_PREFIX|PIP_REQUIRE_VIRTUALENV|HF_HUB_CACHE|HUGGINGFACE_HUB_CACHE|TRANSFORMERS_CACHE|HF_HUB_OFFLINE)$/i.test(k)) {
    delete process.env[k];
  }
}
process.env.PYTHONNOUSERSITE = "1";
// (--no-actors: from when the app copied the actors' own voices; now it changes nothing)
const known = ["--no-separation", "--no-actors", "--no-clone", "--all", "--no-build", "--clean"];
for (const a of args) if (!known.includes(a)) console.warn(`  ! Unknown option ${a} (known: ${known.join(" ")})`);
const win = process.platform === "win32";

let stepNo = 0;
const TOTAL = wantSeparation ? 8 : 6;
const step = (title) => console.log(`\n[${++stepNo}/${TOTAL}] ${title}`);
const ok = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => { console.error(`\n✗ ${msg}`); process.exit(1); };
// a part that could not be updated (e.g. no internet) but still works: the app starts, setup runs again next time
let incomplete = false;

// One setup at a time: a second one (start.cmd opened twice during the first install) would delete the first
// one's half-finished downloads and install the same packages at the same time.
const lockFile = path.join(root, ".setup.lock");
const otherPid = fs.existsSync(lockFile) ? Number(fs.readFileSync(lockFile, "utf8")) : 0;
if (otherPid && otherPid !== process.pid) {
  let alive = true;
  try { process.kill(otherPid, 0); } catch (e) { alive = e.code === "EPERM"; } // ESRCH: that setup is gone
  if (alive) fail(`Setup is already running in another window (process ${otherPid}) - wait for it to finish.`);
}
fs.writeFileSync(lockFile, String(process.pid));
process.on("exit", () => { try { if (fs.readFileSync(lockFile, "utf8") === String(process.pid)) fs.rmSync(lockFile); } catch { /* gone */ } });

// ---------------------------------------------------------------- helpers

// Behind a proxy (start.ps1 puts Windows' proxy in HTTPS_PROXY) Node's fetch() can't get out - it ignores
// proxies. Windows' own curl.exe follows HTTPS_PROXY, so downloads go through it then.
const proxied = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
const curlExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe");
const viaCurl = proxied && win && fs.existsSync(curlExe);
if (viaCurl) console.log(`Downloading through the proxy ${process.env.HTTPS_PROXY || process.env.HTTP_PROXY}`);

/** The text at an address (JSON of the GitHub API, etc.); null when it can't be reached. */
async function getText(url, timeoutMs = 30_000) {
  if (viaCurl) {
    try {
      return execFileSync(curlExe, ["-sSL", "--fail", "-m", String(timeoutMs / 1000), "-A", "khmer-dubber", url],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, maxBuffer: 64 << 20 });
    } catch { return null; }
  }
  try {
    const res = await fetch(url, { headers: { "User-Agent": "khmer-dubber" }, signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.text() : null;
  } catch { return null; }
}

// A file only gets its final name once it is complete, so a file that is there is a whole one.
// A dropped connection or a cut-short file is tried again (3 times).
async function download(url, dest, label) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return ok(`${label} already present`);
  const tmp = dest + ".part";
  for (let attempt = 1; ; attempt++) {
    try {
      if (viaCurl) {
        console.log(`    ${label}...`);
        execFileSync(curlExe, ["-L", "--fail", "-sS", "--retry", "2", "-A", "khmer-dubber", "-o", tmp, url], { stdio: "inherit", windowsHide: true });
        fs.renameSync(tmp, dest);
        return ok(label);
      }
      const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": "khmer-dubber" } });
      if (!res.ok) throw new Error(`${label}: HTTP ${res.status} for ${url}`);
      const total = Number(res.headers.get("content-length")) || 0;
      let got = 0, last = 0;
      const body = Readable.fromWeb(res.body);
      body.on("data", (c) => {
        got += c.length;
        const pct = total ? Math.floor((got / total) * 100) : 0;
        if (pct >= last + 10) { last = pct; console.log(`    ${label} ${pct}%`); }
      });
      await pipeline(body, fs.createWriteStream(tmp));
      if (total && fs.statSync(tmp).size !== total) throw new Error(`${label}: download was cut short`);
      fs.renameSync(tmp, dest);
      return ok(label);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (attempt >= 3) throw e;
      console.log(`    ${label}: ${e.message} - trying again (${attempt + 1}/3)`);
    }
  }
}

/** Whether a program starts and exits normally (it is there, whole, and its DLLs are found). */
function healthy(exe, cmdArgs = ["--version"]) {
  if (!fs.existsSync(exe)) return false;
  try {
    execFileSync(exe, cmdArgs, { stdio: "ignore", windowsHide: true, timeout: 60_000 });
    return true;
  } catch { return false; }
}

/** Deletes a program that no longer starts, so the step below downloads it again. */
function dropIfBroken(exe, cmdArgs, label) {
  if (fs.existsSync(exe) && !healthy(exe, cmdArgs)) {
    console.log(`  ${label} does not start - downloading it again`);
    fs.rmSync(exe, { force: true });
  }
}

function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = findFile(p, name); if (r) return r; }
    else if (e.name.toLowerCase() === name) return p;
  }
  return null;
}

// Windows' own bsdtar unpacks zips; Git's GNU tar (often first on PATH) cannot.
function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const winTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  execFileSync(fs.existsSync(winTar) ? winTar : "tar", ["-xf", zip, "-C", dest]);
}

/** Runs a program; returns its trimmed output, or null if it is missing or fails. */
function tryRun(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  } catch { return null; }
}

// ---------------------------------------------------------------- 1. checks + node packages

step("Checking this PC and installing Node packages");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 9)) fail(`Node.js 20.9 or newer is needed (this is ${process.version}). Get it from https://nodejs.org`);
ok(`Node.js ${process.version}`);
try {
  const s = fs.statfsSync(root);
  const freeGb = (s.bavail * s.bsize) / 1e9;
  const needGb = wantSeparation ? 9 : 3;
  const drive = path.parse(root).root;
  if (freeGb < needGb) console.warn(`  ! Only ${freeGb.toFixed(1)} GB free on ${drive} - about ${needGb} GB is needed`);
  else ok(`${freeGb.toFixed(0)} GB free on ${drive} (everything is installed inside ${root})`);
} catch { /* statfs is not available everywhere */ }

// --clean: programs and packages from scratch; the big model downloads (models/) are kept
if (args.includes("--clean")) {
  console.log("  --clean: removing installed programs and packages (models are kept)");
  for (const d of ["node_modules", ".next", "bin/whisper", "bin/speak", "py/venv", "py/cache"]) {
    fs.rmSync(path.join(root, d), { recursive: true, force: true });
  }
  for (const n of ["ffmpeg", "ffprobe", "yt-dlp", "deno", "aria2c"]) fs.rmSync(path.join(bin, n + (win ? ".exe" : "")), { force: true });
}

// leftovers of an interrupted run: half-downloaded files, unpacked archives, temporary folders
const appRunning = await fetch("http://127.0.0.1:5000/api/capabilities", { signal: AbortSignal.timeout(1500) })
  .then(() => true, () => false);
for (const dir of [bin, models, path.join(root, "py")]) {
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    if (/\.part$|-tmp$|^(ffmpeg\.(zip|7z)|whisper\.zip|speak\.zip|deno\.zip|aria2\.zip|python\.nupkg|7zr\.exe)$/.test(name)) {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  }
}
if (!appRunning) { // the running app may be using its temporary files
  for (const dir of [path.join(root, "tmp"), path.join(root, "py", "tmp")]) {
    if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}
ok("leftovers of earlier runs cleaned up");

// whisper.cpp and PyTorch are built with Microsoft's C++ compiler and need its runtime DLLs. Most PCs have them;
// a fresh Windows does not, and then speech recognition fails with "code 3221225781" (a DLL is missing).
if (win) {
  const sys32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const vcDlls = ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll", "vcomp140.dll"];
  const vcMissing = () => vcDlls.filter((d) => !fs.existsSync(path.join(sys32, d)));
  if (vcMissing().length) {
    console.log(`  Microsoft Visual C++ runtime is missing (${vcMissing().join(", ")}) - installing it`);
    console.log("  (Windows asks for permission: click Yes)");
    const tmpDir = path.join(root, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const exe = path.join(tmpDir, "vc_redist.x64.exe");
    await download("https://aka.ms/vs/17/release/vc_redist.x64.exe", exe, "Visual C++ runtime");
    try {
      execFileSync(exe, ["/install", "/passive", "/norestart"], { stdio: "ignore" });
    } catch (e) { // 3010: installed, restart wanted; 1638: a newer one is already there
      if (![3010, 1638].includes(e.status)) console.warn(`  ! Visual C++ runtime installer ended with code ${e.status}`);
    }
    fs.rmSync(exe, { force: true });
    if (vcMissing().length) {
      fail("The Microsoft Visual C++ runtime could not be installed. Install it from "
        + "https://aka.ms/vs/17/release/vc_redist.x64.exe, then run start.cmd again.");
    }
  }
  ok("Microsoft Visual C++ runtime");
}

// Node packages: exactly those in package-lock.json (npm ci; npm install could rewrite the lock file, and git
// pull then refuses to update it). Installed again when the lock file's content changed (git pull) or when
// node_modules is broken (an interrupted install, or copied from another PC).
const lockHash = createHash("sha256").update(fs.readFileSync(path.join(root, "package-lock.json"), "utf8").replace(/\r/g, "")).digest("hex");
const lockMark = path.join(root, "node_modules", ".installed-lock");
const nextOk = () => healthy(process.execPath, [path.join(root, "node_modules", "next", "dist", "bin", "next"), "--version"]);
if (!nextOk() || !fs.existsSync(lockMark) || fs.readFileSync(lockMark, "utf8") !== lockHash) {
  execSync("npm ci --prefer-offline --no-audit --no-fund", { cwd: root, stdio: "inherit" });
  if (!nextOk()) fail("The Node packages could not be installed - see the message above.");
  fs.writeFileSync(lockMark, lockHash);
}
ok("Node packages");

// ---------------------------------------------------------------- 2. ffmpeg

step("ffmpeg (audio and video processing)");
function findFfmpeg() {
  const exe = win ? "ffmpeg.exe" : "ffmpeg";
  const dirs = [bin, ...(process.env.PATH || process.env.Path || "").split(path.delimiter)];
  const wingetDir = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages");
  if (fs.existsSync(wingetDir)) {
    for (const pkg of fs.readdirSync(wingetDir).filter((d) => d.startsWith("Gyan.FFmpeg"))) {
      for (const build of fs.readdirSync(path.join(wingetDir, pkg))) dirs.push(path.join(wingetDir, pkg, build, "bin"));
    }
  }
  return dirs.map((d) => d && path.join(d, exe)).find((p) => p && fs.existsSync(p)) || null;
}
const inBin = (name) => path.join(bin, win ? `${name}.exe` : name);
fs.mkdirSync(bin, { recursive: true });
if (!healthy(inBin("ffmpeg"), ["-version"]) || !healthy(inBin("ffprobe"), ["-version"])) {
  for (const n of ["ffmpeg", "ffprobe"]) fs.rmSync(inBin(n), { force: true }); // a broken or half copy
}
let ffmpeg = fs.existsSync(inBin("ffmpeg")) && fs.existsSync(inBin("ffprobe")) ? inBin("ffmpeg") : null;
if (!ffmpeg) {
  const elsewhere = findFfmpeg();
  // on Windows only a gyan.dev build is copied: other builds tested do not draw Khmer subtitles correctly
  const usable = elsewhere && fs.existsSync(path.join(path.dirname(elsewhere), win ? "ffprobe.exe" : "ffprobe"))
    && (!win || (tryRun(elsewhere, ["-hide_banner", "-version"]) ?? "").includes("gyan.dev"));
  if (usable) {
    // installed somewhere else (e.g. by winget on the system drive): keep a copy here
    for (const n of ["ffmpeg", "ffprobe"]) fs.copyFileSync(path.join(path.dirname(elsewhere), path.basename(inBin(n))), inBin(n));
    ok(`ffmpeg copied into ./bin (from ${path.dirname(elsewhere)})`);
  } else if (win) {
    // gyan.dev's full build, straight into ./bin: it has rubberband, and its subtitle renderer shapes Khmer
    // correctly (other builds tested draw subscript consonants and vowels out of place). The same build is on
    // GitHub as a .zip (faster, and every Windows can unpack it), pinned to the version tested with Khmer
    // subtitles - every PC gets the same one. gyan.dev's own .7z (its newest) is the fallback.
    const FFMPEG_VERSION = "9.0.2";
    const sources = [
      [`https://github.com/GyanD/codexffmpeg/releases/download/${FFMPEG_VERSION}/ffmpeg-${FFMPEG_VERSION}-full_build.zip`, ".zip"],
      ["https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-full.7z", ".7z"],
    ];
    let archive = "";
    const tmpDir = path.join(bin, "ffmpeg-tmp");
    for (const [url, ext] of sources) {
      archive = path.join(bin, "ffmpeg" + ext);
      try { await download(url, archive, `ffmpeg ${ext === ".zip" ? FFMPEG_VERSION : "(newest)"}`); break; }
      catch (e) { if (ext === ".7z") throw e; console.log(`    GitHub not reachable (${e.message}) - trying gyan.dev`); }
    }
    try {
      unzip(archive, tmpDir); // Windows' tar reads .zip (and .7z on Windows 11)
    } catch { // a .7z on older Windows: 7-Zip's own small command-line extractor
      const sevenZip = path.join(bin, "7zr.exe");
      await download("https://www.7-zip.org/a/7zr.exe", sevenZip, "7-Zip extractor");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      execFileSync(sevenZip, ["x", archive, `-o${tmpDir}`, "-y"], { stdio: "ignore", windowsHide: true });
    }
    for (const n of ["ffmpeg.exe", "ffprobe.exe"]) {
      const f = findFile(tmpDir, n);
      if (!f) fail(`${n} was not found in the ffmpeg download`);
      fs.copyFileSync(f, path.join(bin, n));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
  } else {
    fail("ffmpeg is missing: install it (e.g. sudo apt install ffmpeg), then run npm run setup again.");
  }
  ffmpeg = inBin("ffmpeg");
}
ok(`ffmpeg: ${ffmpeg}`);
const filters = tryRun(ffmpeg, ["-hide_banner", "-filters"]) || "";
if (!/\srubberband\s/.test(filters)) {
  console.log("  (this ffmpeg has no rubberband filter: long lines are sped up with atempo instead - works, slightly less smooth)");
}

// ---------------------------------------------------------------- 3. whisper.cpp + yt-dlp

step("Speech recognition (whisper.cpp) and video downloader (yt-dlp)");
fs.mkdirSync(bin, { recursive: true });
const whisperDir = path.join(bin, "whisper");
const whisperCli = path.join(whisperDir, "Release", "whisper-cli.exe"); // where lib/tools.ts looks for it
// Every file the app needs of it. whisper-cli starting is not enough: with the speech finder gone the app recognised
// far worse, and without the ggml-cpu file for its processor another PC recognises nothing (an antivirus can take
// single files away).
const WHISPER_FILES = ["whisper-cli.exe", "whisper-vad-speech-segments.exe", "whisper.dll", "ggml.dll", "ggml-base.dll",
  ...["alderlake", "cannonlake", "cascadelake", "haswell", "icelake", "sandybridge", "skylakex", "sse42", "x64"].map((c) => `ggml-cpu-${c}.dll`)];
const whisperMissing = () => WHISPER_FILES.filter((f) => !fs.existsSync(path.join(path.dirname(whisperCli), f)));
if (fs.existsSync(whisperDir) && (whisperMissing().length || !healthy(whisperCli, ["--help"]))) {
  console.log(`  whisper.cpp is not complete or does not start - downloading it again ${whisperMissing().join(", ")}`);
  fs.rmSync(whisperDir, { recursive: true, force: true });
}
// The build this app was tested with: every PC gets the same one (a newer one may need other files, or behave
// differently), and no GitHub API call is needed (it allows only 60 calls an hour per internet address).
const WHISPER_BUILD = "b5454";
if (!fs.existsSync(whisperCli)) {
  const rel = { tag_name: WHISPER_BUILD };
  const zip = path.join(bin, "whisper.zip");
  await download(`https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_BUILD}/whisper-bin-x64.zip`, zip,
    `whisper.cpp ${rel.tag_name}`);
  unzip(zip, whisperDir);
  fs.unlinkSync(zip);
  const found = findFile(whisperDir, "whisper-cli.exe"); // a release laid out differently: move it into Release/
  if (found && path.dirname(found) !== path.dirname(whisperCli)) {
    const moved = path.join(bin, "whisper-moving");
    fs.renameSync(path.dirname(found), moved);
    fs.rmSync(whisperDir, { recursive: true, force: true });
    fs.mkdirSync(whisperDir);
    fs.renameSync(moved, path.dirname(whisperCli));
  }
  if (!healthy(whisperCli, ["--help"])) fail(`whisper.cpp ${rel.tag_name} does not start on this PC (${whisperCli})`);
  ok(`whisper.cpp ${rel.tag_name}`);
} else ok("whisper.cpp already present");
// The download also has demos, tests, a chat program and other speech models (~40 files): only the two programs
// the app runs (lib/pipeline.ts) and the libraries they load are kept. (ggml-cpu-*.dll: one per CPU generation,
// the fitting one is picked at start.)
for (const d of fs.readdirSync(whisperDir)) {
  if (d !== "Release") fs.rmSync(path.join(whisperDir, d), { recursive: true, force: true });
}
for (const f of fs.readdirSync(path.dirname(whisperCli))) {
  if (!/^(whisper-cli\.exe|whisper-vad-speech-segments\.exe|whisper\.dll|ggml[\w-]*\.dll)$/i.test(f)) fs.rmSync(path.join(path.dirname(whisperCli), f), { recursive: true, force: true });
}
// still starting without the removed files? (otherwise the next run downloads it whole again)
if (!healthy(whisperCli, ["--help"])) {
  fs.rmSync(whisperDir, { recursive: true, force: true });
  fail("whisper.cpp needs a file that was removed - run start.cmd again (it is downloaded again).");
}
if (whisperMissing().length) {
  fail(`Files of the speech recognition are missing right after installing it: ${whisperMissing().join(", ")}.\n`
    + `  An antivirus program probably removed them: allow the folder ${root} in it, then run start.cmd again.`);
}
dropIfBroken(path.join(bin, "yt-dlp.exe"), ["--version"], "yt-dlp");
dropIfBroken(path.join(bin, "deno.exe"), ["--version"], "Deno");
dropIfBroken(path.join(bin, "aria2c.exe"), ["--version"], "aria2c");
await download("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe", path.join(bin, "yt-dlp.exe"), "yt-dlp");
// YouTube only gives its videos to a downloader that runs its JavaScript; yt-dlp needs Deno for that
// (the Node.js running this app is often too old for it). Without it: 480p at most, or "not a bot" errors.
if (!fs.existsSync(path.join(bin, "deno.exe"))) {
  const zip = path.join(bin, "deno.zip");
  await download("https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip", zip, "Deno (for YouTube)");
  unzip(zip, bin);
  fs.unlinkSync(zip);
} else ok("Deno already present");
// aria2c: downloads each file over 8 connections - many times faster where each connection is slowed down
if (!fs.existsSync(path.join(bin, "aria2c.exe"))) {
  const zip = path.join(bin, "aria2.zip"), tmpDir = path.join(bin, "aria2-tmp");
  await download("https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip", zip, "aria2c (faster downloads)");
  unzip(zip, tmpDir);
  fs.renameSync(findFile(tmpDir, "aria2c.exe"), path.join(bin, "aria2c.exe"));
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.unlinkSync(zip);
} else ok("aria2c already present");

// ---------------------------------------------------------------- 4. whisper models

step("Speech recognition models");
fs.mkdirSync(models, { recursive: true });
const HF = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";
await download("https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin",
  path.join(models, "ggml-silero-v5.1.2.bin"), "VAD model (skips music and silence)");
for (const m of args.includes("--all") ? Object.values(MODELS) : [MODELS.best]) {
  try { await download(`${HF}/${m}`, path.join(models, m), m); } catch (e) {
    // the version used before does the same work, only slower: the app goes on with it, and it is tried again whenever setup runs
    if (m !== MODELS.best || !fs.existsSync(path.join(models, OLD_BEST))) throw e;
    console.log(`  ${m} could not be downloaded (${e.message}) - using ${OLD_BEST} for now`);
  }
}

// ---------------------------------------------------------------- 5-6. removing the original voices (Python)

if (wantSeparation) {
  step("Python for removing the original voices from the music");
  const py = path.join(root, "py");
  const tmp = path.join(py, "tmp"); // big temp files go here, not on the system drive
  fs.mkdirSync(tmp, { recursive: true });
  const env = { ...process.env, TMP: tmp, TEMP: tmp, PIP_CACHE_DIR: path.join(py, "cache", "pip"),
    HF_HOME: path.join(models, "hf"), TORCH_HOME: path.join(models, "torch"), PYTHONIOENCODING: "utf-8",
    PIP_DISABLE_PIP_VERSION_CHECK: "1" };
  const sh = (cmd, cmdArgs) => execFileSync(cmd, cmdArgs, { stdio: "inherit", env });
  const venvPy = path.join(py, "venv", win ? "Scripts/python.exe" : "bin/python");

  /** The portable Python kept in ./py/python (3.12, the version the pinned packages were tested with). */
  const ownPython = path.join(py, "python", win ? "python.exe" : "bin/python3");
  async function portablePython() {
    if (fs.existsSync(ownPython)) return ownPython;
    if (!win) return null;
    // the "python" NuGet package is a complete Python (venv and pip included) that needs no installer
    const pkg = path.join(py, "python.nupkg"), tmpDir = path.join(py, "python-tmp");
    await download("https://www.nuget.org/api/v2/package/python/3.12.10", pkg, "Python 3.12 (portable)");
    unzip(pkg, tmpDir);
    fs.renameSync(path.join(tmpDir, "tools"), path.join(py, "python"));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(pkg, { force: true });
    return fs.existsSync(ownPython) ? ownPython : null;
  }

  /** A Python 3.11 or 3.12 on this PC (the versions the pinned packages were tested with). */
  function findPython() {
    const ask = "import sys; print(sys.executable); print('%d.%d' % sys.version_info[:2])";
    const tries = [
      ...(process.env.PYTHON ? [[process.env.PYTHON, []]] : []),
      ["py", ["-3.12"]], ["py", ["-3.11"]], ["python", []], ["python3", []],
      ...["Python312", "Python311"].map((v) => [path.join(process.env.LOCALAPPDATA || "", "Programs", "Python", v, "python.exe"), []]),
    ];
    for (const [cmd, pre] of tries) {
      const out = tryRun(cmd, [...pre, "-c", ask]);
      if (!out) continue;
      const [exe, ver] = out.split(/\r?\n/);
      if (["3.11", "3.12"].includes(ver)) return exe;
    }
    return null;
  }

  // A venv made from a Python outside this folder (e.g. on the system drive): copy that Python into
  // ./py/python and point the venv at it, so everything lives here (the packages stay as they are).
  const cfgFile = path.join(py, "venv", "pyvenv.cfg");
  // a portable Python that does not start (half unpacked, or damaged): unpacked again below
  if (fs.existsSync(ownPython) && tryRun(ownPython, ["-c", "print(1)"]) !== "1") {
    console.log("  The portable Python does not start - downloading it again");
    fs.rmSync(path.join(py, "python"), { recursive: true, force: true });
    fs.rmSync(path.join(py, "venv"), { recursive: true, force: true });
  }
  // The project folder was moved or copied (another drive, another PC): the venv still names the old
  // folder's Python. Point it at this folder's own copy.
  if (win && fs.existsSync(cfgFile) && fs.existsSync(ownPython)) {
    const home = (fs.readFileSync(cfgFile, "utf8").match(/^home\s*=\s*(.+)$/m) ?? [])[1]?.trim();
    const own = path.dirname(ownPython);
    // compared as real paths: the same folder reached through a link (junction) is not a move
    const real = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return null; } };
    if (home && real(home) !== real(own)) {
      console.log(`  The project folder was moved: pointing the Python environment at ${own}`);
      fs.writeFileSync(cfgFile, fs.readFileSync(cfgFile, "utf8").split(home).join(own));
    }
  }
  if (win && fs.existsSync(cfgFile) && !fs.existsSync(ownPython)) {
    const home = (fs.readFileSync(cfgFile, "utf8").match(/^home\s*=\s*(.+)$/m) ?? [])[1]?.trim();
    if (home && fs.existsSync(path.join(home, "python.exe")) && !path.resolve(home).startsWith(root)) {
      console.log(`  Moving the Python this app uses into ./py/python (from ${home})`);
      fs.cpSync(home, path.join(py, "python"), { recursive: true });
      fs.writeFileSync(cfgFile, fs.readFileSync(cfgFile, "utf8").split(home).join(path.join(py, "python")));
    }
  }
  // a venv whose base Python was removed no longer starts: build a new one
  if (fs.existsSync(venvPy) && tryRun(venvPy, ["-c", "print(1)"]) !== "1") {
    console.log("  The Python environment is broken (its Python was removed) - rebuilding it");
    fs.rmSync(path.join(py, "venv"), { recursive: true, force: true });
  }
  async function makeVenv() {
    let base = process.env.PYTHON ? findPython() : await portablePython();
    if (!base) base = findPython(); // not Windows: the system's python3.11 / 3.12
    if (!base) throw new Error("Python 3.11 or 3.12 is needed - install it, or set PYTHON to its python.exe");
    ok(`Python: ${base}`);
    sh(base, ["-m", "venv", path.join(py, "venv")]);
  }
  // Removing the original voices is optional: when a part of it cannot be installed, the app still starts (the
  // original voices can then only be lowered), and setup tries again next time.
  let sepBroken = false;
  const sepFailed = (e) => {
    sepBroken = true; incomplete = true;
    console.warn(`
  ! Removing the original voices could not be installed: ${e.message ?? e}`);
    console.warn("    The app works without it (they are lowered instead). Setup tries again the next time start.cmd runs.");
  };
  try {
    if (!fs.existsSync(venvPy)) await makeVenv();
    ok("Python environment in ./py/venv");
  } catch (e) { sepFailed(e); }

  step("Voice separation packages and models (~2 GB, takes a while the first time)");
  const pip = (...a) => sh(venvPy, ["-m", "pip", "install", "--quiet", ...a]);
  // An interrupted pip leaves half-removed packages behind as "~name" folders ("Ignoring invalid distribution")
  const sitePackages = win ? path.join(py, "venv", "Lib", "site-packages") : null;
  // and two versions of one package (two "name-1.2.dist-info" folders) confuse pip and Python: the newest
  // stays, and the pinned installs below put the tested version back where it is not that one
  function removeBrokenPackages() {
    if (!sitePackages || !fs.existsSync(sitePackages)) return;
    for (const d of fs.readdirSync(sitePackages).filter((d) => d.startsWith("~"))) {
      fs.rmSync(path.join(sitePackages, d), { recursive: true, force: true });
    }
    const byName = {};
    for (const d of fs.readdirSync(sitePackages)) {
      const m = /^(.+?)-\d[^-]*\.dist-info$/i.exec(d);
      if (m) (byName[m[1].toLowerCase().replace(/[-_.]+/g, "_")] ??= []).push(d);
    }
    for (const dirs of Object.values(byName).filter((d) => d.length > 1)) {
      const newest = dirs.sort((a, b) => fs.statSync(path.join(sitePackages, b)).mtimeMs - fs.statSync(path.join(sitePackages, a)).mtimeMs)[0];
      for (const d of dirs.slice(1)) {
        console.log(`  - duplicate package ${d} (keeping ${newest})`);
        fs.rmSync(path.join(sitePackages, d), { recursive: true, force: true });
      }
    }
  }
  // versions this app was tested with (scripts/separate.py uses these; demucs brings what it needs itself)
  const PACKAGES = [
    ["PyTorch (CPU)", "torch==2.14.1", "torchaudio==2.11.0", "--index-url", "https://download.pytorch.org/whl/cpu"],
    ["Voice separation packages", "numpy==2.5.3", "soundfile==0.14.0", "demucs==4.1.0", "huggingface_hub==0.36.2",
      "einops==0.8.2", "pyyaml==6.0.3", "openvino==2026.4.1"], // openvino: separation on Intel graphics and CPUs
  ];
  // installed is not enough: they have to load (a missing DLL or a mix of versions shows up only here)
  const packagesLoad = () => tryRun(venvPy, ["-c",
    "import torch, torchaudio, numpy, soundfile, demucs.pretrained, openvino; print('ok')"]) === "ok";
  // Everything else in the environment is left from older versions of the app (voice cloning brought
  // transformers, librosa, matplotlib, ... ~1 GB): what the packages above need is followed through their
  // requirements, the rest is uninstalled.
  function removeUnusedPackages() {
    const roots = PACKAGES.flatMap(([, ...p]) => p.filter((x) => !x.startsWith("-") && !x.startsWith("http")).map((x) => x.split("==")[0]));
    const walk = [
      "import importlib.metadata as md, json, sys",
      "from pip._vendor.packaging.requirements import Requirement",
      "from pip._vendor.packaging.utils import canonicalize_name as c",
      "dists = {c(d.metadata['Name']): d for d in md.distributions() if d.metadata['Name']}",
      "need, todo = set(), [c(r) for r in json.loads(sys.argv[1])] + ['pip', 'setuptools', 'wheel']",
      "while todo:",
      "    n = todo.pop()",
      "    if n in need or n not in dists: continue",
      "    need.add(n)",
      "    for r in dists[n].requires or []:",
      "        q = Requirement(r)",
      "        if q.marker is None or q.marker.evaluate({'extra': ''}): todo.append(c(q.name))",
      "print(json.dumps(sorted(set(dists) - need)))",
    ].join("\n");
    const out = tryRun(venvPy, ["-c", walk, JSON.stringify(roots)]);
    const extra = out ? JSON.parse(out) : [];
    if (!extra.length) return;
    console.log(`  Removing ${extra.length} Python packages the app no longer uses (${extra.slice(0, 6).join(", ")}${extra.length > 6 ? ", ..." : ""})`);
    sh(venvPy, ["-m", "pip", "uninstall", "-y", "--quiet", ...extra]);
  }
  // the package list installed last time: the same list, still loading, needs no pip (fast, and works offline)
  const installedMark = path.join(py, "venv", ".packages.json"), wanted = JSON.stringify(PACKAGES);
  function installPackages() {
    removeBrokenPackages();
    try { pip("--upgrade", "pip"); } catch { console.log("  (pip could not update itself - carrying on with this one)"); }
    for (const [label, ...pkgs] of PACKAGES) { console.log(`  ${label}...`); pip(...pkgs); }
    removeUnusedPackages();
    if (!packagesLoad()) throw new Error("the Python packages are installed but do not load");
    fs.writeFileSync(installedMark, wanted);
  }
  if (sepBroken) { /* no Python environment */ }
  else if (fs.existsSync(installedMark) && fs.readFileSync(installedMark, "utf8") === wanted && packagesLoad()) {
    ok("Python packages already installed");
  } else {
    try {
      installPackages();
    } catch (e) {
      const online = (await getText("https://pypi.org/simple/pip/", 15_000)) !== null;
      if (!online) {
        // never take a working environment apart because the internet is down
        if (packagesLoad()) { console.warn("  ! No internet: the Python packages could not be updated - using the installed ones"); incomplete = true; }
        else sepFailed(new Error("no connection to pypi.org to download the Python packages (nothing was removed)"));
      } else {
        // a damaged environment (an interrupted install, packages of different versions): build it again, once
        console.log(`\n  The Python packages are broken (${e.message}) - rebuilding the Python environment from scratch`);
        fs.rmSync(path.join(py, "venv"), { recursive: true, force: true });
        try { await makeVenv(); installPackages(); } catch (e2) { sepFailed(e2); }
      }
    }
    if (!sepBroken) ok("Python packages");
  }
  // A current OpenCL.dll for the separation on Intel graphics, used by it alone (see OPENCL in scripts/separate.py):
  // the one in Windows can be years old, whatever the graphics driver's age. Without it the CPU does the work.
  if (process.platform === "win32" && process.arch === "x64" && !sepBroken) {
    const V = "v2026.12.21", SUM = "841b4cbdeb0933a41563cdf52dc36147b89abb713c11f5ba6248d7b03f891537";
    const dir = path.join(py, "opencl"), dll = path.join(dir, "OpenCL.dll");
    if (!fs.existsSync(dll)) {
      const zip = path.join(py, "opencl.zip"), out = path.join(py, "opencl.tmp");
      try {
        await download(`https://github.com/KhronosGroup/OpenCL-SDK/releases/download/${V}/OpenCL-SDK-${V}-Win-x64.zip`, zip, "OpenCL (Intel graphics)");
        if (createHash("sha256").update(fs.readFileSync(zip)).digest("hex") !== SUM) throw new Error("the download is damaged");
        fs.rmSync(out, { recursive: true, force: true });
        fs.mkdirSync(out, { recursive: true });
        unzip(zip, out);
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(path.join(out, `OpenCL-SDK-${V}-Win-x64`, "bin", "OpenCL.dll"), dll);
        ok("OpenCL for Intel graphics");
      } catch (e) { console.warn(`  ! No OpenCL (${e.message}): voices are separated on the CPU, which is slower`); }
      for (const p of [zip, out]) fs.rmSync(p, { recursive: true, force: true });
    }
  }
  // Fast speech recognition (scripts/listen.py): twice as fast as whisper.cpp, which does the work without it. Its
  // packages have a folder of their own, so nothing it needs can get in the way of the voice separation.
  if (!sepBroken) {
    const PKGS = ["faster-whisper==1.2.1", "ctranslate2==4.9.4", "av==19.1.0", "tokenizers==0.23.3"];
    const words = "https://huggingface.co/dropbox-dash/faster-whisper-large-v3-turbo/resolve/0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf";
    const encoder = "https://huggingface.co/OpenVINO/whisper-large-v3-turbo-int8-ov/resolve/b568445dd5dc8c695bde596f8acbb4694fd6ba64";
    const FILES = [ // address, name, sha256
      [words, "config.json", "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e"],
      [words, "preprocessor_config.json", "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711"],
      [words, "tokenizer.json", "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd"],
      [words, "vocabulary.json", "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1"],
      [words, "model.bin", "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"],
      [encoder, "openvino_encoder_model.xml", "60713d4ed3a8ac8ee020e11c4737ec276d14cabc6a082537bddf2c00ba6ce070"],
      [encoder, "openvino_encoder_model.bin", "0590a8f35f96d57801c55990028d917821ac721026e34b7f3f59d7561fc908e6"],
    ];
    const dir = path.join(models, "listen"), pkgs = path.join(py, "listen"), ready = path.join(dir, ".ready");
    const mark = JSON.stringify([PKGS, FILES.map((f) => f[2])]);
    const works = () => tryRun(venvPy, [path.join(root, "scripts", "listen.py"), "check", "-", "-"]) === "ok";
    if (fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === mark && works()) ok("fast speech recognition already installed");
    else {
      fs.rmSync(ready, { force: true }); // the app uses whisper.cpp until all of it is there
      let got = false;
      try {
        console.log("  Fast speech recognition (~2.3 GB, takes a while the first time)...");
        const sum = async (f) => { const h = createHash("sha256"); await pipeline(fs.createReadStream(f), h); return h.digest("hex"); };
        fs.mkdirSync(dir, { recursive: true });
        for (const [from, name, want] of FILES) {
          const f = path.join(dir, name);
          if (fs.existsSync(f) && await sum(f) !== want) fs.rmSync(f, { force: true }); // damaged, or another version
          await download(`${from}/${name}`, f, `speech: ${name}`);
          if (await sum(f) !== want) { fs.rmSync(f, { force: true }); throw new Error(`${name} arrived damaged`); }
        }
        fs.rmSync(pkgs, { recursive: true, force: true });
        pip("--no-deps", "--target", pkgs, ...PKGS);
        got = true;
      } catch (e) {
        incomplete = true; // tried again at the next start
        console.warn(`  ! Fast speech recognition could not be installed (${e.message ?? e}): whisper.cpp is used, which is slower`);
      }
      if (got && works()) { fs.writeFileSync(ready, mark); ok("fast speech recognition"); }
      else if (got) console.warn("  ! Fast speech recognition does not run on this PC: whisper.cpp is used, which is slower");
    }
  }
  // Chinese speech: SenseVoice Small (FunAudioLLM, Alibaba Group; FunASR Model License 1.1), fewer mistakes than Whisper in a
  // quarter of the time. Without it Whisper listens.
  if (!sepBroken) {
    const PKGS = ["sherpa-onnx==2.0.4", "sherpa-onnx-core==2.0.4"];
    const from = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main";
    const FILES = [ // name, sha256
      ["model.int8.onnx", "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"],
      ["tokens.txt", "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"],
    ];
    const dir = path.join(models, "sense"), pkgs = path.join(py, "sense"), ready = path.join(dir, ".ready");
    const mark = JSON.stringify([PKGS, FILES.map((f) => f[1])]);
    const works = () => tryRun(venvPy, [path.join(root, "scripts", "listen.py"), "sense", "-", "-"]) === "ok";
    if (fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === mark && works()) ok("Chinese speech recognition already installed");
    else {
      fs.rmSync(ready, { force: true });
      try {
        const sum = async (f) => { const h = createHash("sha256"); await pipeline(fs.createReadStream(f), h); return h.digest("hex"); };
        fs.mkdirSync(dir, { recursive: true });
        for (const [name, want] of FILES) {
          const f = path.join(dir, name);
          if (fs.existsSync(f) && await sum(f) !== want) fs.rmSync(f, { force: true });
          await download(`${from}/${name}`, f, `Chinese speech: ${name}`);
          if (await sum(f) !== want) { fs.rmSync(f, { force: true }); throw new Error(`${name} arrived damaged`); }
        }
        fs.rmSync(pkgs, { recursive: true, force: true });
        pip("--no-deps", "--target", pkgs, ...PKGS);
        if (works()) { fs.writeFileSync(ready, mark); ok("Chinese speech recognition"); }
        else console.warn("  ! The Chinese speech recognition does not run on this PC: Whisper is used, which is slower");
      } catch (e) {
        incomplete = true; // tried again at the next start
        console.warn(`  ! The Chinese speech recognition could not be installed (${e.message ?? e}): Whisper is used, which is slower`);
      }
    }
  }
  // English, Spanish and 23 more European languages: Parakeet TDT 0.6B v3 (NVIDIA, CC-BY-4.0), a quarter of Whisper's time.
  // Whisper still listens to all others, and where this one hears no words.
  if (!sepBroken) {
    const from = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/1b9656b62082e659d631466eedad15e7fa75b2e0";
    const FILES = [ // name, sha256
      ["encoder.int8.onnx", "75746d7d8c3c386eb12e4a853f97bc821c577f2635aba078777ed3466c5dfd2f"],
      ["decoder.int8.onnx", "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5"],
      ["joiner.int8.onnx", "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"],
      ["tokens.txt", "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"],
    ];
    const dir = path.join(models, "europe"), ready = path.join(dir, ".ready"), mark = JSON.stringify(FILES.map((f) => f[1]));
    const works = () => tryRun(venvPy, [path.join(root, "scripts", "listen.py"), "europe", "-", "-"]) === "ok"; // (runs on SenseVoice's packages)
    if (fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === mark && works()) ok("European speech recognition already installed");
    else {
      fs.rmSync(ready, { force: true });
      try {
        const sum = async (f) => { const h = createHash("sha256"); await pipeline(fs.createReadStream(f), h); return h.digest("hex"); };
        fs.mkdirSync(dir, { recursive: true });
        for (const [name, want] of FILES) {
          const f = path.join(dir, name);
          if (fs.existsSync(f) && await sum(f) !== want) fs.rmSync(f, { force: true });
          await download(`${from}/${name}`, f, `European speech: ${name}`);
          if (await sum(f) !== want) { fs.rmSync(f, { force: true }); throw new Error(`${name} arrived damaged`); }
        }
        if (works()) { fs.writeFileSync(ready, mark); ok("European speech recognition"); }
        else console.warn("  ! The European speech recognition does not run on this PC: Whisper is used, which is slower");
      } catch (e) {
        incomplete = true; // tried again at the next start
        console.warn(`  ! The European speech recognition could not be installed (${e.message ?? e}): Whisper is used, which is slower`);
      }
    }
  }
  // Reads subtitles that are part of the picture (scripts/read.py): PaddleOCR's PP-OCRv6 (Apache-2.0), as packed by RapidOCR.
  if (!sepBroken) {
    const WHEEL = "https://files.pythonhosted.org/packages/95/6b/9867b4316ef83931a631470c9a79145a4f1206866085363b012b7bf58c75/rapidocr-3.10.1-py3-none-any.whl";
    const FILES = [ // name in the package, name here, sha256
      ["PP-OCRv6_rec_small.onnx", "rec.onnx", "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884"],
      ["PP-OCRv6_det_small.onnx", "det.onnx", "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f"],
    ];
    const dir = path.join(models, "read"), ready = path.join(dir, ".ready"), mark = JSON.stringify(FILES.map((f) => f[2]));
    const whole = () => FILES.every(([, name, want]) => {
      const f = path.join(dir, name);
      return fs.existsSync(f) && createHash("sha256").update(fs.readFileSync(f)).digest("hex") === want;
    });
    const works = () => whole() && tryRun(venvPy, [path.join(root, "scripts", "read.py"), "check", "-", "-"]) === "ok";
    if (fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === mark && works()) ok("subtitle reader already installed");
    else {
      fs.rmSync(ready, { force: true });
      const zip = path.join(dir, "reader.zip"), out = path.join(dir, "unpacked");
      try {
        fs.mkdirSync(dir, { recursive: true });
        if (!whole()) {
          await download(WHEEL, zip, "subtitle reader (27 MB)");
          unzip(zip, out);
          for (const [from, name] of FILES) fs.copyFileSync(path.join(out, "rapidocr", "models", from), path.join(dir, name));
          if (!whole()) throw new Error("the download is damaged");
        }
        if (works()) { fs.writeFileSync(ready, mark); ok("subtitle reader"); }
        else console.warn("  ! The subtitle reader does not run on this PC: videos with subtitles in the picture are listened to instead");
      } catch (e) {
        incomplete = true; // tried again at the next start
        console.warn(`  ! The subtitle reader could not be installed (${e.message ?? e}): speech is listened to instead`);
      }
      for (const p of [zip, out]) fs.rmSync(p, { recursive: true, force: true });
    }
  }
  // Who speaks (scripts/like.py): CAMPPlus voice prints (Apache-2.0).
  const lk = path.join(models, "like"), lkReady = path.join(lk, ".ready");
  if (!sepBroken) {
    const PRINT = ["https://huggingface.co/FunAudioLLM/CosyVoice2-0.5B/resolve/eec1ae6c79877dbd9379285cf8789c9e0879293d/campplus.onnx", "a6ac6a63997761ae2997373e2ee1c47040854b4b759ea41ec48e4e42df0f4d73"];
    const script = path.join(root, "scripts", "like.py"), mark = JSON.stringify([2, PRINT[1]]);
    const works = () => tryRun(venvPy, [script, "check", "-", "-"]) === "ok";
    if (fs.existsSync(lkReady) && fs.readFileSync(lkReady, "utf8") === mark && works()) ok("telling people apart already installed");
    else {
      fs.rmSync(lkReady, { force: true });
      let got = false;
      try {
        const sum = async (f) => { const h = createHash("sha256"); await pipeline(fs.createReadStream(f), h); return h.digest("hex"); };
        const fetchWhole = async ([url, want], f, label) => {
          if (fs.existsSync(f) && await sum(f) !== want) fs.rmSync(f, { force: true }); // damaged, or another version
          await download(url, f, label);
          if (await sum(f) !== want) { fs.rmSync(f, { force: true }); throw new Error(`${path.basename(f)} arrived damaged`); }
        };
        fs.mkdirSync(lk, { recursive: true });
        await fetchWhole(PRINT, path.join(lk, "campplus.onnx"), "telling people apart");
        got = true;
      } catch (e) {
        incomplete = true; // tried again at the next start
        console.warn(`  ! Telling people apart could not be installed (${e.message ?? e}): lines are joined without it`);
      }
      if (got && works()) { fs.writeFileSync(lkReady, mark); ok("telling people apart"); }
      else if (got) console.warn("  ! Telling people apart does not run on this PC: lines are joined without it");
    }
  } else fs.rmSync(lkReady, { force: true });
  if (!sepBroken) try {
    console.log("  Separation models (MDX-Net Kim Vocal 2, Demucs)...");
    sh(venvPy, [path.join(root, "scripts", "separate.py"), "download", "-", "-"]);
    // pip's copies of the downloaded packages (~0.4 GB) are not needed once they are installed
    fs.rmSync(path.join(py, "cache"), { recursive: true, force: true });
    // OpenVINO's compiled copy of the separation model (~1.6 GB, makes loading 7 s -> 0.4 s) is made for one
    // OpenVINO version: after an upgrade a new one is made beside the old one. Start it afresh then.
    const ovCache = path.join(models, "mdx", "cache"), ovMark = path.join(ovCache, ".openvino-version");
    const ovVersion = tryRun(venvPy, ["-c", "import openvino; print(openvino.__version__)"]);
    if (ovVersion && fs.existsSync(ovCache)) {
      const was = fs.existsSync(ovMark) ? fs.readFileSync(ovMark, "utf8").trim() : null;
      if (was && was !== ovVersion) { // (no mark yet: the cache was made by this version)
        console.log(`  OpenVINO changed (${was} -> ${ovVersion}): removing its old compiled models`);
        for (const f of fs.readdirSync(ovCache)) {
          try { // OpenVINO makes them read-only
            fs.chmodSync(path.join(ovCache, f), 0o666);
            fs.rmSync(path.join(ovCache, f), { recursive: true, force: true });
          } catch { /* in use by the running app: next time */ }
        }
      }
      fs.writeFileSync(ovMark, ovVersion);
      // Another graphics driver or OpenCL.dll makes a new copy too (1.6 GB each): only the newest one is of use.
      const big = fs.readdirSync(ovCache).map((n) => path.join(ovCache, n)).filter((f) => f.endsWith(".blob") && fs.statSync(f).size > 1e9)
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const f of big.slice(1)) {
        try { fs.chmodSync(f, 0o666); fs.rmSync(f, { force: true }); console.log("  - removed an old compiled separation model (1.6 GB)"); } catch { /* in use: next time */ }
      }
    }
    ok("removing the original voices ready");
  } catch (e) { sepFailed(e); }
}

// ---------------------------------------------------------------- 7. duplicates and unused files

// Only what the app uses is kept (scripts/clean.mjs, which start.cmd also runs at every start). Not while the app
// runs: it may be downloading a model or updating yt-dlp right now.
step("Removing duplicates and files the app does not use");
const freed = appRunning ? 0 : cleanUnused(root, { separation: wantSeparation, downloads: true });

// Node packages that are not in package-lock.json (left from an older version of the app)
const lockPkgs = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")).packages ?? {};
const nm = path.join(root, "node_modules");
for (const name of fs.existsSync(nm) ? fs.readdirSync(nm).filter((n) => !n.startsWith(".")) : []) {
  const names = name.startsWith("@") ? fs.readdirSync(path.join(nm, name)).map((s) => `${name}/${s}`) : [name];
  for (const n of names) if (!lockPkgs[`node_modules/${n}`]) {
    console.log(`  - node_modules/${n}  (not used any more)`);
    fs.rmSync(path.join(nm, n), { recursive: true, force: true });
  }
}
ok(freed ? `${sizeText(freed)} freed` : "no old models or programs left");

// ---------------------------------------------------------------- 8. build

step("Building the app");
if (args.includes("--no-build")) ok("skipped (--no-build)");
else {
  execSync("npm run build", { cwd: root, stdio: "inherit" });
  ok("built");
}

// The Khmer text and voices come from online services: say now when this PC can't use them, not in the middle of
// a video. Only a warning: the internet may be back later, and there is nothing to install that would fix it.
console.log("\nChecking the online services (Khmer text and voice)");
let servicesOk = true;
try {
  execFileSync(process.execPath, [path.join(root, "scripts", "check.mjs")], { cwd: root, stdio: "inherit", timeout: 90_000 });
} catch {
  servicesOk = false;
  console.warn("  ! Dubbing will not work on this PC until the services marked with ✗ do. Check the internet connection,");
  console.warn("    VPN and firewall, then try again with: npm run check");
}

// once more at the end: an antivirus takes files away a while after they were installed
if (whisperMissing().length) {
  fail(`Files of the speech recognition were removed during setup: ${whisperMissing().join(", ")}.\n`
    + `  An antivirus program probably did it: allow the folder ${root} in it, then run start.cmd again.`);
}

// start.ps1 runs setup again only when this fingerprint no longer matches (installer or packages changed)
// (line endings ignored: git may check the same file out with CRLF or LF; and a byte-order mark, which
// start.ps1's reading drops - an editor may save one)
const fingerprint = ["scripts/setup.mjs", "package-lock.json"].map((f) => createHash("sha256")
  .update(fs.readFileSync(path.join(root, f), "utf8").replace(/^\uFEFF/, "").replace(/\r/g, ""), "utf8")
  .digest("hex").toUpperCase()).join("");
// something could not be updated (no internet) but works: not marked done, so the next start tries again
if (!incomplete) {
  fs.writeFileSync(path.join(root, ".setup-done.json"),
    JSON.stringify({ fingerprint, args: args.filter((a) => a !== "--no-build" && a !== "--clean"), at: new Date().toISOString() }, null, 1));
}

console.log(`
Setup complete${incomplete ? " (some parts could not be updated - setup tries again next time)" : ""}.
${servicesOk ? "" : "  ! An online service could not be used - see above.\n"}  Start the app:  start.cmd   ->  http://127.0.0.1:5000
${wantSeparation ? "" : "  Removing the original voices was left out (--no-separation); add it later with: npm run setup\n"}`);
