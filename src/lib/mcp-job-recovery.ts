import { recoverMcpArtifact } from "./mcp-artifacts";
import type { DatabaseSync } from "node:sqlite";
import { recoverRepositoryCaptureReceipt } from "./mcp-project-materials";
import { recoverFileExtraction } from "./mcp-file-import";

/** Shared by the stdio adapter and authenticated local management UI; never relaunches a job. */
export function recoverJobResult(operation: string, key: string, db?: DatabaseSync) {
  if (operation === "extract_uploaded_file") return recoverFileExtraction(key, db);
  if (operation === "export_resume" || operation === "export_portfolio") return recoverMcpArtifact(operation, key, db);
  if (operation === "capture_project_repository") return recoverRepositoryCaptureReceipt(key, db);
  return undefined;
}
