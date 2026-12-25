import { randomUUID } from "node:crypto";
import { fs, fsp, path } from "@/lib/rt";
import { subtitleLanguage } from "@/lib/captions";
import { badRequest } from "@/lib/limits";
import { parseSubs, subtitleText } from "@/lib/srt";
import { JOBS_DIR } from "@/lib/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX = 8 * 1024 * 1024; // (a request through proxy.ts is cut at 10 MB)

/** A subtitle file for the next project: checked and put aside; the project takes it by the id given back. */
export async function POST(req: Request) {
  const bytes = new Uint8Array(await req.arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (!bytes.length) return badRequest();
  if (bytes.length > MAX) return Response.json({ detail: "This file is too big to be subtitles" }, { status: 413 });
  const cues = parseSubs(subtitleText(bytes)), language = subtitleLanguage(cues);
  if (!cues.length) return Response.json({ detail: "No subtitles found in this file - it should be an .srt or .vtt file" }, { status: 400 });
  if (!language) return Response.json({ detail: "The subtitles are not in Khmer, Chinese or English" }, { status: 400 });
  const dir = path.join(JOBS_DIR, "_subs"), id = randomUUID();
  fs.mkdirSync(dir, { recursive: true });
  for (const n of await fsp.readdir(dir)) { // those never used
    const f = path.join(dir, n), s = await fsp.stat(f).catch(() => null);
    if (s && Date.now() - s.mtimeMs > 24 * 3600_000) await fsp.rm(f, { force: true });
  }
  await fsp.writeFile(path.join(dir, id + ".srt"), bytes);
  return Response.json({ id, language, lines: cues.length });
}
