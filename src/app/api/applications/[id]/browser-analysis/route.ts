import { withRouteErrorHandling } from "@/lib/api-route";
import { parseCanonicalPositiveId } from "@/lib/id-parsing";
import { getBrowserApplicationAnalysis } from "@/lib/application-browser-analysis";

async function handleGet(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = parseCanonicalPositiveId((await params).id);
  if (!Number.isSafeInteger(id)) return Response.json({ error: "无效的投递 ID" }, { status: 400 });
  const result = getBrowserApplicationAnalysis(id);
  return result ? Response.json(result) : Response.json({ error: "投递不存在" }, { status: 404 });
}

export const GET = withRouteErrorHandling("GET /api/applications/[id]/browser-analysis", handleGet);
