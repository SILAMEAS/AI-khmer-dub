import { jsonBody } from "@/lib/limits";
import { cleanUp, storage } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** How much space the projects and the speed cache take. */
export async function GET() {
  return Response.json(await storage());
}

/** Frees what is made again when needed ({keep}: the open project, left alone). Videos, texts and voices all stay. */
export async function POST(req: Request) {
  const b = await jsonBody<{ keep?: unknown }>(req);
  const freed = await cleanUp(typeof b?.keep === "string" ? b.keep : undefined);
  return Response.json({ freed, ...await storage() });
}
