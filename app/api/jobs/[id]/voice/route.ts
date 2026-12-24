import { jobDir, jobs, startDub } from "@/lib/jobs";
import { jsonBody, badRequest } from "@/lib/limits";
import { loadSegments } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Makes the Khmer voice of the given lines once more ({lines: [10, 47]}, from 0); every other line stays as it is. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const job = jobs.get((await params).id);
  if (!job) return Response.json({ detail: "Job not found" }, { status: 404 });
  const b = await jsonBody<{ lines?: unknown }>(req);
  if (!b || !Array.isArray(b.lines)) return badRequest();
  // checked after the body is read, with no waiting until it is queued: two quick clicks cannot both start it
  if (job.status !== "done" || !job.meta || job.opts.mode === "edit") {
    return Response.json({ detail: "The project is still working - try again when it is ready" }, { status: 409 });
  }
  const count = loadSegments(jobDir(job.id)).length;
  const lines = [...new Set(b.lines)].filter((i): i is number => Number.isInteger(i) && i >= 0 && i < count);
  if (!lines.length) return badRequest();
  startDub(job, lines);
  return Response.json(job);
}
