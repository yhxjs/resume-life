import * as z from "zod/v4";
import { withRouteErrorHandling } from "@/lib/api-route";
import { validateMutationOrigin } from "@/lib/api-origin";
import { parsePaginationParams } from "@/lib/cursor-pagination";
import { readJsonBody, RequestFormatError, RequestTooLargeError } from "@/lib/request-limits";
import { McpOperationError } from "@/lib/mcp-errors";
import { WORKSPACE_BINDING_CONFLICT_CODE, WORKSPACE_BINDING_CONFLICT_MESSAGE, WORKSPACE_BINDING_HEADER } from "@/lib/data-generation-contract";
import { ManagementWorkspaceConflictError, MCP_MANAGEMENT_STATUSES, listManagementJobs, managementJobDetail, managementJobRecord, managementJobDownload, cancelManagementJob, previewManagementCache, cleanupManagementCache } from "@/lib/mcp-management";

export const runtime = "nodejs";
const id = z.string().regex(/^[a-f0-9]{64}$/);
const mutation = z.discriminatedUnion("action", [z.strictObject({ action: z.literal("cancel"), jobId: id, binding: id }), z.strictObject({ action: z.literal("cleanup"), previewToken: id })]);
function rejectOrigin(request: Request) {
  if (!validateMutationOrigin(new Request(request.url, { method: "POST", headers: request.headers })).ok || request.headers.get("sec-fetch-site") === "cross-site") {
    return Response.json({ error: "拒绝跨站任务管理请求" }, { status: 403 });
  }
}
function failure(error: unknown, request: Request): Response {
  if (error instanceof RequestTooLargeError) return Response.json({ error: "请求体超过 1024 字节" }, { status: 413 });
  if (error instanceof RequestFormatError || error instanceof z.ZodError) return Response.json({ error: "任务管理参数无效" }, { status: 400 });
  if (error instanceof ManagementWorkspaceConflictError && request.headers.has(WORKSPACE_BINDING_HEADER)) {
    return Response.json({ error: WORKSPACE_BINDING_CONFLICT_MESSAGE, code: WORKSPACE_BINDING_CONFLICT_CODE }, { status: 409 });
  }
  if (error instanceof McpOperationError) {
    const status = { INVALID_ARGUMENT: 400, NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, BUSY: 409, TIMEOUT: 408, CANCELLED: 409, CONFIGURATION: 422, MODEL_OUTPUT: 422, INTERNAL: 500 }[error.code];
    if (status !== 500) return Response.json({ error: error.message, code: error.code }, { status });
  }
  throw error;
}
export const GET = withRouteErrorHandling("GET /api/settings/mcp/manage", request => {
  const rejected = rejectOrigin(request); if (rejected) return rejected;
  try {
    const query = new URL(request.url).searchParams, view = query.get("view") ?? "jobs";
    if (view === "cache") return Response.json(previewManagementCache());
    if (view === "detail" || view === "download" || view === "record") {
      const jobId = id.parse(query.get("jobId"));
      if (view === "detail") return Response.json(managementJobDetail(jobId, query.has("binding") ? id.parse(query.get("binding")) : undefined));
      if (view === "record") {
        const recordKey = query.has("record") ? z.string().min(1).max(64).parse(query.get("record")) : undefined;
        const target = managementJobRecord(jobId, id.parse(query.get("binding")), z.string().min(1).max(512).parse(query.get("target")), recordKey);
        return new Response(null, { status: 303, headers: { Location: target } });
      }
      const result = managementJobDownload(jobId, id.parse(query.get("binding")));
      return new Response(new Uint8Array(result.bytes), { headers: { "Content-Type": result.mimeType,
        "Content-Disposition": `attachment; filename="mcp-export"; filename*=UTF-8''${encodeURIComponent(result.filename).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`,
        "X-Content-Type-Options": "nosniff", "Content-Length": String(result.bytes.length) } });
    }
    if (view !== "jobs") return Response.json({ error: "任务管理视图无效" }, { status: 400 });
    const paging = parsePaginationParams(query); if (!paging.ok) return paging.response;
    const status = query.has("status") ? z.enum(MCP_MANAGEMENT_STATUSES).parse(query.get("status")) : undefined;
    return Response.json(listManagementJobs({ limit: paging.limit, cursor: paging.idCursor, status }));
  } catch (error) { return failure(error, request); }
});
export const POST = withRouteErrorHandling("POST /api/settings/mcp/manage", async request => {
  const rejected = rejectOrigin(request); if (rejected) return rejected;
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return Response.json({ error: "Content-Type 必须为 application/json" }, { status: 415 });
  try {
    const input = mutation.parse(await readJsonBody(request, 1024));
    return Response.json(input.action === "cancel" ? cancelManagementJob(input.jobId, input.binding) : cleanupManagementCache(input.previewToken));
  } catch (error) { return failure(error, request); }
});
