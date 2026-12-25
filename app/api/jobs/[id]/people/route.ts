import { jobDir, jobs } from "@/lib/jobs";
import { findPeople } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const busy = new Set<string>();

/** Finds who says each line ({who: ["Person 1", "", ...]}). Nothing is saved here: the editor puts it in, so undo works. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const job = jobs.get((await params).id);
  if (!job?.meta || job.opts.mode === "edit") return Response.json({ detail: "Job not found" }, { status: 404 });
  if (busy.has(job.id)) return Response.json({ detail: "Already looking for the characters" }, { status: 409 });
  busy.add(job.id);
  try { return Response.json({ who: await findPeople(jobDir(job.id), job.meta) }); }
  catch (e) { return Response.json({ detail: e instanceof Error ? e.message : String(e) }, { status: 500 }); }
  finally { busy.delete(job.id); }
}
