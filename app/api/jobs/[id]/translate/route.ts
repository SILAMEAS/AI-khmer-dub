import { jobs } from "@/lib/jobs";
import { jsonBody, badRequest } from "@/lib/limits";
import { translateLine } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Translates one line again ({text}) and returns it ({km}). Nothing is saved here: the editor puts it in the line like
 * text you typed, so undo works and its voice is made the same way.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const job = jobs.get((await params).id);
  if (!job?.meta) return Response.json({ detail: "Job not found" }, { status: 404 });
  const b = await jsonBody<{ text?: unknown }>(req);
  if (!b || typeof b.text !== "string" || !b.text.trim() || b.text.length > 4000) return badRequest();
  try {
    return Response.json({ km: await translateLine(b.text, job.meta.language) });
  } catch (e) {
    return Response.json({ detail: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
