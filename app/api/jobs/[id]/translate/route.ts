import { jobDir, jobs } from "@/lib/jobs";
import { jsonBody, badRequest } from "@/lib/limits";
import { translateAgain, translateLine } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Translates one line again ({text}) and returns it ({km}). Nothing is saved here: the editor puts it in the line like
 * text you typed, so undo works and its voice is made the same way. {all: true}: every line, by Gemini ({km: [...], done}).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const job = jobs.get((await params).id);
  if (!job?.meta) return Response.json({ detail: "Job not found" }, { status: 404 });
  const b = await jsonBody<{ text?: unknown; all?: unknown }>(req);
  if (b?.all === true) {
    try { return Response.json(await translateAgain(jobDir(job.id), job.meta.language)); }
    catch (e) { return Response.json({ detail: e instanceof Error ? e.message : String(e) }, { status: 502 }); }
  }
  if (!b || typeof b.text !== "string" || !b.text.trim() || b.text.length > 4000) return badRequest();
  try {
    return Response.json({ km: await translateLine(b.text, job.meta.language) });
  } catch (e) {
    return Response.json({ detail: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
