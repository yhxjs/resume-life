import { dataGeneration, getDb, inTransaction } from "./db";
import { getMcpJob, getMcpJobMetadata, cancelMcpJob } from "./mcp-jobs";
import { recoverJobResult } from "./mcp-job-recovery";
import { downloadMcpArtifact, verifyMcpArtifact, recoverMcpArtifact } from "./mcp-artifacts";
import { hasDeletedJobMaterial, jobRecordLinks } from "./mcp-job-record-links";
import { getMcpJobReceipt } from "./mcp-job-receipts";
import { mcpCacheExpiresAt, previewMcpCache, maintainMcpCache } from "./mcp-cache";
import { McpOperationError } from "./mcp-errors";
import { mcpWorkspaceBinding } from "./mcp-runtime";
import { WORKSPACE_BINDING_QUERY } from "./data-generation-contract";

// The logged-in local application owner can manage local jobs. This does not expand any Agent allowlist.
const owner = () => true;
export const MCP_MANAGEMENT_STATUSES = ["running", "succeeded", "failed", "cancelled", "interrupted", "invalidated"] as const;
type Status = typeof MCP_MANAGEMENT_STATUSES[number];
const unavailable = (message: string): never => { throw new McpOperationError("NOT_FOUND", message); };
export class ManagementWorkspaceConflictError extends McpOperationError {
  constructor() { super("CONFLICT", "工作区已切换或数据已恢复，请刷新任务列表后重试"); }
}
function assertWorkspaceBinding(binding: string) {
  if (mcpWorkspaceBinding() !== binding) {
    throw new ManagementWorkspaceConflictError();
  }
}

function inspectManagementJob(id: string) {
  const binding = mcpWorkspaceBinding();
  while (true) {
    const summary = getMcpJobMetadata(id, owner);
    // A synchronous call can commit the same request after its background job ends.
    const receipt = summary.status === "invalidated" ? undefined : getMcpJobReceipt(id, { metadataOnly: true });
    // The persisted result descriptor can expire independently of the underlying export or snapshot.
    const expiresAt = receipt ? new Date(mcpCacheExpiresAt(summary.operation, summary.idempotencyKey, receipt.created_at)).toISOString() : null;
    let resultState = summary.status === "invalidated" ? "invalidated"
      : expiresAt ? Date.parse(expiresAt) <= Date.now() ? "expired" : "available"
        : summary.status === "succeeded" ? "unavailable" : "not_completed";
    let result: NonNullable<ReturnType<typeof recoverJobResult>> | null = null, resultError: string | null = null;
    if (resultState === "available") {
      try {
        const recovered = recoverJobResult(summary.operation, summary.idempotencyKey) ?? unavailable("任务的提交回执不可用");
        if ("artifactId" in recovered) verifyMcpArtifact(recovered.artifactId);
        result = recovered;
      } catch (error) {
        if (!(error instanceof McpOperationError) || !["NOT_FOUND", "CONFLICT", "INVALID_ARGUMENT"].includes(error.code)) throw error;
        resultState = "unavailable";
        resultError = error.message;
      }
    }
    // Read and verify cached bodies before job recovery takes its short write lock.
    // Without a verified receipt, leave pending recovery payloads intact.
    const job = getMcpJob(id, owner, result || resultState === "expired" ? () => result ?? undefined : undefined);
    assertWorkspaceBinding(binding);
    // An unchanged job's receipt may have appeared during inspection. Retry the
    // body read without taking a write lock, just as for pending recovery below.
    if (summary.status !== "invalidated" && !receipt && getMcpJobReceipt(id, { metadataOnly: true })) continue;
    const workspaceQuery = new URLSearchParams({ [WORKSPACE_BINDING_QUERY]: binding });
    const record = job.operation === "export_resume" || job.operation === "export_portfolio"
      ? { href: `/resumes?${workspaceQuery}`, label: "查看正式简历列表" } : job.operation === "capture_project_repository"
        ? { href: `/knowledge?${workspaceQuery}`, label: "查看正式项目列表" } : null;
    return { result, resultError, job: { ...job, expiresAt, resultState, record,
      guidance: job.status === "invalidated" ? "备份恢复后旧任务失效；重新读取正式资料，不复用旧修订或幂等键。"
        : receipt ? "相同请求已有已提交结果。请按结果状态读取或下载。缓存过期后先核对正式资料，确需新产物时重新读取来源并使用新幂等键。"
        : job.status === "running" ? "等待实际进度；取消仅阻止尚未提交的结果，不会撤销已完成操作。"
        : job.status === "interrupted" ? "执行进程退出或租约失效，原键不会自动重启。请先核对结果回执。"
        : job.errorCode === "TIMEOUT" ? "执行已超时。核对回执，再决定是否缩小任务范围后重新提交。"
        : job.errorCode === "CONFIGURATION" ? "本机配置不完整。请在接入向导核对依赖和目录后再提交。"
        : job.errorCode === "CONFLICT" ? "来源或修订已变化。请重新读取当前版本并核对差异。"
        : job.errorCode === "BUSY" ? "本机资源或缓存空间不足。检查占用及清理预览后再提交。"
        : job.status === "cancelled" ? "已取消，旧键不会再启动此任务。"
        : job.status === "succeeded" ? "无法确认结果属于此任务。请让原 Agent 以原参数重新提交任务进行验证。"
        : "先核对原请求和正式资料。原键不会自动重启；确认需要重新执行后，重新读取来源并使用新幂等键。" } };
  }
}
export function managementJob(id: string) {
  const binding = mcpWorkspaceBinding(), job = inspectManagementJob(id).job;
  assertWorkspaceBinding(binding);
  return job;
}
export function listManagementJobs(input: { limit: number; cursor: number | null; status?: Status }) {
  const binding = mcpWorkspaceBinding();
  const generation = dataGeneration() ?? "initial", status = input.status ?? null;
  const exact = status === null || status === "invalidated" || status === "cancelled";
  const scanLimit = exact ? input.limit : Math.max(64, input.limit);
  const params = { before: input.cursor ?? Number.MAX_SAFE_INTEGER, take: scanLimit + 1 };
  let candidates: { id: number; job_id: string; eligible: number }[];
  if (exact) {
    const condition = status === "invalidated" ? " AND invalidated=1"
      : status === "cancelled" ? " AND generation=:generation AND status='cancelled'" : "";
    candidates = getDb().prepare(`SELECT rowid AS id, job_id, 1 AS eligible FROM mcp_jobs
      WHERE rowid < :before${condition} ORDER BY rowid DESC LIMIT :take`)
      .all(status === "cancelled" ? { ...params, generation } : params) as typeof candidates;
  } else {
    // Bound the rowid window before checking leases, processes and receipt identity.
    candidates = getDb().prepare(`SELECT rowid AS id, job_id, generation=:generation AND (
      status=:status OR (status='running' AND :status<>'succeeded') OR
      (:status='succeeded' AND status IN ('running','interrupted') AND EXISTS (
        SELECT 1 FROM mcp_creation_receipts r WHERE r.tool=mcp_jobs.operation
          AND r.request_key=mcp_jobs.request_key AND r.generation=mcp_jobs.generation))
    ) AS eligible FROM mcp_jobs WHERE rowid < :before ORDER BY rowid DESC LIMIT :take`)
      .all({ ...params, status, generation }) as typeof candidates;
  }
  const items: ReturnType<typeof getMcpJobMetadata>[] = [];
  let nextCursor: string | null = null;
  for (const [index, row] of candidates.entries()) {
    if (index === scanLimit || (row.eligible && items.length === input.limit)) {
      nextCursor = String(candidates[index - 1]!.id);
      break;
    }
    if (!row.eligible) continue;
    const job = getMcpJobMetadata(row.job_id, owner);
    if (status === null || job.status === status) items.push(job);
  }
  assertWorkspaceBinding(binding);
  return { binding, items, nextCursor };
}
export function managementJobDetail(id: string, expectedBinding?: string) {
  if (expectedBinding !== undefined) assertWorkspaceBinding(expectedBinding);
  const binding = mcpWorkspaceBinding();
  const { job, result, resultError } = inspectManagementJob(id);
  const download = result && "artifactId" in result
    ? { href: `/api/settings/mcp/manage?${new URLSearchParams({ view: "download", jobId: id, binding })}`, filename: result.filename, byteLength: result.byteLength }
    : null;
  const records = job.status === "invalidated" ? [] : jobRecordLinks(id).map(record => ({
    label: record.label,
    href: `/api/settings/mcp/manage?${new URLSearchParams({ view: "record", jobId: id, binding, target: record.href, record: record.key })}`,
  }));
  assertWorkspaceBinding(binding);
  return { binding, job, records, result, resultError, download };
}
export function managementJobRecord(id: string, binding: string, target: string, recordKey?: string) {
  assertWorkspaceBinding(binding);
  if (getMcpJobMetadata(id, owner).status === "invalidated") {
    throw new McpOperationError("CONFLICT", "数据已恢复，请刷新任务详情后重新打开正式资料");
  }
  const matches = jobRecordLinks(id).filter(record => record.href === target && (recordKey === undefined || record.key === recordKey));
  const record = matches[0] ?? unavailable("任务关联的正式资料已不存在");
  // Older project links carried only the destination, shared by all its materials.
  if (recordKey === undefined && target.startsWith("/knowledge/") && (matches.length > 1 || hasDeletedJobMaterial(id))) {
    throw new McpOperationError("CONFLICT", "旧链接无法确定所选资料，请刷新任务详情后重新打开");
  }
  const destination = new URL(record.href, "http://localhost");
  destination.searchParams.set(WORKSPACE_BINDING_QUERY, binding);
  assertWorkspaceBinding(binding);
  return destination.pathname + destination.search;
}
export function managementJobDownload(id: string, binding: string) {
  assertWorkspaceBinding(binding);
  const job = managementJob(id);
  if (job.resultState !== "available") unavailable("任务没有可下载的结果");
  if (job.operation !== "export_resume" && job.operation !== "export_portfolio") return unavailable("该任务不是文件导出；请查看结果中的读取入口");
  const result = recoverMcpArtifact(job.operation, job.idempotencyKey) ?? unavailable("任务的导出回执不可用");
  const download = downloadMcpArtifact(result.artifactId);
  assertWorkspaceBinding(binding);
  return download;
}
export function cancelManagementJob(id: string, binding: string) {
  assertWorkspaceBinding(binding);
  const inspected = inspectManagementJob(id);
  inTransaction(() => {
    assertWorkspaceBinding(binding);
    // Completion may have committed since inspection. Its result is recovered
    // by managementJob below after releasing the cancellation lock.
    if (getMcpJobMetadata(id, owner).status !== "succeeded") {
      cancelMcpJob(id, owner, inspected.result ? () => inspected.result! : undefined);
    }
  });
  const job = managementJob(id);
  assertWorkspaceBinding(binding);
  return job;
}
export const previewManagementCache = () => previewMcpCache(100);
export const cleanupManagementCache = (token: string) => maintainMcpCache(100, token);
