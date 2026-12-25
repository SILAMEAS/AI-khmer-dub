import { forgetGemini, geminiState, saveGemini } from "@/lib/gemini";
import { badRequest, jsonBody } from "@/lib/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The free Gemini key for translating: whether there is one (never the key itself), a new one, or none any more. */
export function GET() {
  return Response.json(geminiState());
}

export async function POST(req: Request) {
  const b = await jsonBody<{ key?: unknown }>(req);
  if (!b || typeof b.key !== "string") return badRequest();
  try { await saveGemini(b.key); } catch (e) { return Response.json({ detail: e instanceof Error ? e.message : String(e) }, { status: 400 }); }
  return Response.json(geminiState());
}

export function DELETE() {
  forgetGemini();
  return Response.json(geminiState());
}
