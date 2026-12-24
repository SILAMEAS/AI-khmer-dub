import { fs, fsp, path } from "@/lib/rt";
import { jobDir, jobs, stopJob } from "@/lib/jobs";
import { stemsReady } from "@/lib/stems";
import { downloadActive } from "@/lib/download";
import { shapeFile, SHAPES } from "@/lib/branding";
import { lineIssues } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

/** The job, plus which tracks the editor's live preview can play. */
export async function GET(_req: Request, { params }: Ctx) {
  const job = jobs.get((await params).id);
  if (!job) return Response.json({ detail: "Job not found" }, { status: 404 });
  const has = (f: string) => fs.existsSync(path.join(jobDir(job.id), f));
  // looked up only when the project rests: it reads a small file per line
  const issues = (job.status === "done" || job.status === "review") && job.opts.mode !== "edit"
    ? lineIssues(jobDir(job.id), job.status === "done") : [];
  return Response.json({ ...job, issues, tracks: {
    voice: has("voice_track.m4a"), vocals: !!job.meta && stemsReady(jobDir(job.id), job.meta.duration), output: has("output.mp4"),
    shapes: SHAPES.filter((a) => has(shapeFile(a))), thumbnail: has("thumbnail.jpg"),
  } });
}

/** Deletes a project; one that is still working (or stuck) is stopped first. */
export async function DELETE(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const job = jobs.get(id);
  if (!job) return Response.json({ detail: "Job not found" }, { status: 404 });
  await stopJob(job, true);
  // a link's picture can still be coming down after the job ended: the downloader would write into a deleted folder
  for (let i = 0; i < 40 && downloadActive(jobDir(id)); i++) await new Promise((r) => setTimeout(r, 250));
  if (downloadActive(jobDir(id))) {
    return Response.json({ detail: "The video is still being downloaded or stopped - try again in a moment" }, { status: 409 });
  }
  try { // files first: if one is in use (open in a player or Explorer) the job stays listed
    await fsp.rm(jobDir(id), { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch {
    return Response.json({ detail: "Some files of this job are in use - close them (video player, Explorer) and try again" },
      { status: 409 });
  }
  jobs.delete(id);
  return Response.json({ ok: true });
}
