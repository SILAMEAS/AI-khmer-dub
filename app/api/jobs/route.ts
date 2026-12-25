import { fs, path } from "@/lib/rt";
import { randomUUID } from "node:crypto";
import { jobDir, jobs, startJob, type Job } from "@/lib/jobs";
import { parseFx, parseLogo, parseOut, parseSubStyle } from "@/lib/branding";
import { extractUrl } from "@/lib/download";
import { defaultVoice, parseMix, parseTrim, voiceError, type Opts } from "@/lib/pipeline";
import { OWN_FILE } from "@/lib/captions";
import { JOBS_DIR } from "@/lib/tools";
import { forbidden } from "@/lib/guard";
import { badRequest, GB, jsonBody, saveBody, uploadFailed } from "@/lib/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VIDEO_EXT = new Set([".mp4", ".mkv", ".mov", ".avi", ".webm", ".flv", ".wmv", ".m4v", ".ts", ".mpg", ".mpeg"]);
const bad = (msg: string, status = 400) => Response.json({ detail: msg }, { status });
// a whole film in 4K can be tens of GB: in practice the free disk space is the limit (checked as it comes in)
const MAX_VIDEO = 200 * GB;

export function GET(req: Request) {
  const denied = forbidden(req); // checked here, not in proxy.ts (lib/guard.ts)
  if (denied) return denied;
  return Response.json([...jobs.values()].sort((a, b) => b.created - a.created).slice(0, 30));
}

/**
 * Two ways in:
 *  - JSON body {url, ...options}                  for a video link
 *  - raw file body, options in the query string   for uploads (streamed to disk, any size)
 */
export async function POST(req: Request) {
  const denied = forbidden(req); // checked here, not in proxy.ts (lib/guard.ts)
  if (denied) return denied;
  const q = new URL(req.url).searchParams;
  const isJson = (req.headers.get("content-type") || "").includes("application/json");
  const p = isJson ? await jsonBody<Record<string, string>>(req) : Object.fromEntries(q);
  if (!p) return badRequest();
  // style and logo come as objects in JSON, or as JSON text in the query string of an upload
  const obj = (v: unknown) => { try { return typeof v === "string" ? JSON.parse(v) : v; } catch { return undefined; } };

  const voice = (p.voice || defaultVoice()) as Opts["voice"];
  const voiceErr = voiceError(voice);
  if (voiceErr) return bad(voiceErr);
  let trim: Opts["trim"];
  try { trim = parseTrim(obj(p.trim)); } catch (e) { return bad((e as Error).message); }
  const opts: Opts = {
    url: isJson ? extractUrl(String(p.url || "")) ?? "" : "", // the link out of a pasted share text
    sourceLang: (["zh", "en"].includes(p.sourceLang) ? p.sourceLang : "auto") as Opts["sourceLang"],
    textFrom: p.textFrom === "listen" ? "listen" : "auto",
    quality: p.quality || "best",
    voice,
    match: String(p.match) !== "false",
    rate: Math.max(-50, Math.min(50, Number(p.rate) || 0)),
    bgMode: p.bgMode === "none" ? "none" : "duck",
    burn: String(p.burn) === "true",
    review: String(p.review) !== "false",
    sub: parseSubStyle(obj(p.sub)),
    logo: parseLogo(obj(p.logo)),
    out: parseOut(obj(p.out)),
    fx: parseFx(obj(p.fx)),
    mix: parseMix(obj(p.mix)),
    mode: p.mode === "edit" ? "edit" : "dub", // edit: no voices, straight to the editor
    autoExport: String(p.autoExport) === "true", // batch: all the way to the exported video
    ...(trim && { trim }),
  };

  // a subtitle file given with the video (put aside by /api/subtitles)
  const subs = /^[\da-f-]{36}$/.test(p.subs ?? "") ? path.join(JOBS_DIR, "_subs", `${p.subs}.srt`) : "";
  if (subs && !fs.existsSync(subs)) return bad("The subtitle file is not there any more - choose it again");

  const id = randomUUID().slice(0, 10);
  const jd = jobDir(id);
  if (isJson) {
    if (!opts.url) return bad("No video link found in what was pasted - copy the link of the video page (https://...)");
    fs.mkdirSync(jd, { recursive: true });
  } else {
    const name = q.get("name") || "";
    const ext = path.extname(name).toLowerCase();
    if (!VIDEO_EXT.has(ext)) return bad(`Unsupported file type ${ext || "(none)"}`);
    if (!req.body) return bad("Empty upload");
    fs.mkdirSync(jd, { recursive: true });
    opts.inputName = "input" + ext;
    opts.title = path.basename(name, ext);
    try {
      await saveBody(req, path.join(jd, opts.inputName), MAX_VIDEO, "The video");
    } catch (e) {
      fs.rmSync(jd, { recursive: true, force: true });
      return uploadFailed(e);
    }
  }

  if (subs) fs.copyFileSync(subs, path.join(jd, OWN_FILE));
  const job: Job = { id, status: "queued", stage: "queued", progress: 0, message: "Waiting in queue",
    opts, title: opts.title || opts.url, created: Date.now() };
  startJob(job);
  return Response.json(job);
}
