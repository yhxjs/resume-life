import { createHash } from "node:crypto";

/** @param {string} operation @param {string} key */
export const operationResourceId = (operation, key) => createHash("sha256").update(JSON.stringify([operation, key])).digest("hex");
export const JOB_NOT_FOUND = "任务不存在";
export const JOB_RUNNING = "任务仍在运行，请稍后查询";
export const JOB_ARGUMENTS_REQUIRED = "任务结果与原参数无法核对，请以原参数重发 start_mcp_job 验证";
export const ARTIFACT_UNCOMMITTED = "产物尚未提交或已失效";

/** Shared by the stdio registrar and the CLI before it starts any workflow step. */
export const MCP_JOB_OPERATIONS = Object.freeze({
  extract_uploaded_file: ["get_mcp_upload", "get_file_extraction"],
  export_resume: ["get_resume", "get_resume_export_context"],
  export_portfolio: ["get_resume", "get_project", "get_portfolio_context"],
  capture_project_repository: ["get_project", "list_project_materials", "get_project_material_context", "get_repository_catalog"],
});

/**
 * @param {keyof typeof MCP_JOB_OPERATIONS} operation
 * @param {Record<string, unknown>} input
 * @returns {(keyof typeof import('./config.mjs').toolAccess)[]}
 */
export function jobRequiredTools(operation, input) {
  const required = [...MCP_JOB_OPERATIONS[operation]];
  if (operation === "capture_project_repository" && input.baselineCaptureKey !== undefined) required.push("get_repository_capture");
  return required;
}
