import { jobs, stopJob } from "@/lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Stops what the project is doing (or takes it out of the queue). Finished work is kept: it can go on later. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const job = jobs.get((await params).id);
  if (!job) return Response.json({ detail: "Job not found" }, { status: 404 });
  await stopJob(job);
  return Response.json(job);
}
