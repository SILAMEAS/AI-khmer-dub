import { peopleAvailable, readAvailable, separationAvailable } from "@/lib/stems";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What this install can do, so the page only offers removing the original voices when that is set up. */
export function GET() {
  return Response.json({ separate: separationAvailable(), people: peopleAvailable(), read: readAvailable() });
}
