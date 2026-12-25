import { fs, path } from "@/lib/rt";
import { jobDir, jobs, storeLines } from "@/lib/jobs";
import { badRequest, jsonBody } from "@/lib/limits";
import { loadSegments, parseLines } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!jobs.has(id)) return Response.json({ detail: "Job not found" }, { status: 404 });
  if (!fs.existsSync(path.join(jobDir(id), "segments.json"))) {
    return Response.json({ detail: "Transcription not finished yet" }, { status: 409 });
  }
  return Response.json(loadSegments(jobDir(id)));
}

/** Saves the editor's lines ({lines}) without making voices: while the translation is checked, and who says a line. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const job = jobs.get((await params).id);
  if (!job?.meta) return Response.json({ detail: "Job not found" }, { status: 404 });
  const b = await jsonBody<{ lines?: unknown }>(req);
  if (!b) return badRequest();
  if (job.status !== "review" && job.status !== "done") return Response.json({ detail: "The project is still working" }, { status: 409 });
  const lines = parseLines(b.lines, loadSegments(jobDir(job.id)).length, job.meta.duration);
  if (typeof lines === "string") return Response.json({ detail: lines }, { status: 400 });
  await storeLines(job, lines);
  return Response.json({ ok: true });
}
