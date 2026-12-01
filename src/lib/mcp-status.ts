import { CURRENT_DB_VERSION, dataGeneration, getDb } from "./db";
import { mcpWorkspaceBinding } from "./mcp-runtime";
import { getMcpCacheUsage } from "./mcp-cache";
import { isMcpProcessAlive } from "./mcp-work-leases";
import { matchingJobReceiptFingerprint } from "./mcp-job-receipts";
import { observedOwnerExit, resolveMcpJobState, type McpJobState } from "./mcp-job-state";
import { getMcpJobMetadata } from "./mcp-jobs";

/** 只返回运行状态计数；不读取或传输资料正文和模型凭证。 */
export function getMcpStatus(permits: (tool: string) => boolean = () => true) {
  const db = getDb();
  const drafts = db.prepare("SELECT COUNT(*) AS total,COALESCE(SUM(expires_at > ?),0) AS available FROM mcp_drafts").get(new Date().toISOString()) as { total: number; available: number };
  const requests = db.prepare("SELECT CASE WHEN status='pending' AND lease_expires_at <= ? THEN 'interrupted' ELSE status END AS status,COUNT(*) AS count FROM mcp_generation_requests WHERE generation=? GROUP BY 1")
    .all(new Date().toISOString(), dataGeneration() ?? "initial") as { status: string; count: number }[];
  const count = (status: string) => requests.find(row => row.status === status)?.count ?? 0;
  const logs = db.prepare("SELECT COUNT(*) AS count FROM mcp_operation_logs").get() as { count: number };
  const jobs = { running: 0, waiting: 0, interrupted: 0, succeeded: 0, failed: 0, cancelled: 0, invalidated: 0 };
  const at = new Date().toISOString(), generation = dataGeneration() ?? "initial";
  const tasks = db.prepare(`SELECT j.job_id,j.status,j.error_code,j.created_at,j.updated_at,j.operation,j.request_key,j.input_hash,r.input_hash AS receipt_hash,r.created_at AS receipt_created_at,
    json_extract(o.result_json,'$.uploadId') AS upload_id,
    CASE WHEN r.tool IS NOT NULL AND j.input_hash NOT LIKE 'operation:%' THEN j.payload_json END AS payload_json,
    j.required_tools,j.generation,j.owner_pid,j.lease_expires_at,j.deadline_at,p.phase FROM mcp_jobs j
    LEFT JOIN mcp_job_progress p ON p.job_id=j.job_id
    LEFT JOIN mcp_creation_receipts r ON j.status IN ('running','interrupted') AND r.tool=j.operation
      AND r.request_key=j.request_key AND r.generation=j.generation
    LEFT JOIN mcp_operation_results o ON o.tool=r.tool AND o.request_key=r.request_key
      AND j.operation='extract_uploaded_file' AND j.payload_json IS NULL AND j.input_hash NOT LIKE 'operation:%'`).iterate();
  const exited: string[] = [];
  for (const row of tasks) {
    if (!(JSON.parse(String(row.required_tools)) as string[]).every(permits)) continue;
    const committed = typeof row.receipt_hash === "string" && matchingJobReceiptFingerprint({
      operation: String(row.operation), request_key: String(row.request_key),
      input_hash: String(row.input_hash), payload_json: row.payload_json as string | null,
    }, row.receipt_hash, row.upload_id) !== undefined;
    const state = row.generation !== generation ? "invalidated" : resolveMcpJobState(row as McpJobState, generation,
      committed ? { created_at: String(row.receipt_created_at) } : undefined, at).status;
    if (state !== "invalidated" && observedOwnerExit(row as McpJobState, state, at)) {
      exited.push(String(row.job_id));
      continue;
    }
    if (Object.hasOwn(jobs, state)) jobs[state as keyof typeof jobs]++;
    if (state === "running" && row.phase === "waiting_resource") jobs.waiting++;
  }
  // Close the SQLite read cursor before recovering a newly observed exit.
  for (const id of exited) {
    const job = getMcpJobMetadata(id, permits, at);
    jobs[job.status as keyof typeof jobs]++;
    if (job.status === "running" && job.progress?.phase === "waiting_resource") jobs.waiting++;
  }
  const leaseRows = db.prepare("SELECT resource,owner_pid FROM mcp_work_leases WHERE generation=? AND expires_at>?").all(generation, at) as { resource: "render" | "capture" | "parse"; owner_pid: number }[];
  const leases = (["render", "capture", "parse"] as const).map(resource => ({ resource, active: leaseRows.filter(row => row.resource === resource && isMcpProcessAlive(row.owner_pid)).length }));
  const cache = getMcpCacheUsage();
  return { databaseVersion: CURRENT_DB_VERSION, workspaceBinding: mcpWorkspaceBinding(), drafts: { total: drafts.total, available: drafts.available, expired: drafts.total - drafts.available },
    jobs, leases, cache: { totalBytes: cache.totalBytes, maxBytes: cache.policy.maxBytes, ttlHours: cache.policy.ttlHours },
    generationRequests: { pending: count("pending"), interrupted: count("interrupted"), succeeded: count("succeeded"), failed: count("failed") }, operationLogCount: logs.count };
}
