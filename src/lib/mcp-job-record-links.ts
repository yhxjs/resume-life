import { getDb } from "./db";
import { getMcpJobReceipt } from "./mcp-job-receipts";

export { operationResourceId as mcpJobId } from "@/mcp/job-policy.mjs";
type Kind = "resume" | "version" | "project" | "material";
const tables: Record<Kind, string> = { resume: "resumes", version: "resume_versions", project: "projects", material: "project_materials" };
const object = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

function matchesExtractionReceipt(id: string, readOnly = false) {
  const job = getDb().prepare("SELECT 1 FROM mcp_jobs WHERE job_id=? AND operation='extract_uploaded_file'").get(id);
  // Synchronous imports may precede job creation, which validates the existing receipt.
  // Older failed jobs can share a key with a different successful extraction.
  return !job || getMcpJobReceipt(id, { metadataOnly: readOnly }) !== undefined;
}

// Call inside the transaction that creates the job or actually saves an import.
export function rememberJobRecord(id: string, kind: Kind, recordId: unknown) {
  if (typeof recordId === "number" && Number.isSafeInteger(recordId) && recordId > 0 && matchesExtractionReceipt(id)) {
    getDb().prepare(`INSERT OR IGNORE INTO mcp_job_record_links(job_id,kind,record_id)
      SELECT ?,?,id FROM ${tables[kind]} WHERE id=?`).run(id, kind, recordId);
  }
}
export function rememberJobSources(id: string, operation: string, args: Record<string, unknown>) {
  if (operation === "capture_project_repository") rememberJobRecord(id, "project", args.projectId);
  if (operation !== "export_resume" && operation !== "export_portfolio") return;
  const source = object(operation === "export_resume" ? args.source : args.options);
  rememberJobRecord(id, "resume", source.resumeId);
  if (typeof source.versionId === "number" && Number.isSafeInteger(source.versionId) &&
    typeof source.resumeId === "number" && Number.isSafeInteger(source.resumeId) &&
    getDb().prepare("SELECT 1 FROM resume_versions WHERE id=? AND resume_id=?").get(source.versionId, source.resumeId)) {
    rememberJobRecord(id, "version", source.versionId);
  }
  if (Array.isArray(source.selectedProjects)) for (const item of source.selectedProjects) rememberJobRecord(id, "project", object(item).projectId);
}
// Only return still-existing formal records. Never infer imported records from similar titles.
export function jobRecordLinks(id: string) {
  if (!matchesExtractionReceipt(id, true)) return [];
  const rows = getDb().prepare(`SELECT l.kind, l.record_id AS id, COALESCE(v.resume_id, m.project_id) AS parent
    FROM mcp_job_record_links l
    LEFT JOIN resumes r ON l.kind='resume' AND r.id=l.record_id
    LEFT JOIN resume_versions v ON l.kind='version' AND v.id=l.record_id
    LEFT JOIN projects p ON l.kind='project' AND p.id=l.record_id
    LEFT JOIN project_materials m ON l.kind='material' AND m.id=l.record_id
    WHERE l.job_id=? AND COALESCE(r.id,v.id,p.id,m.id) IS NOT NULL ORDER BY l.kind,l.record_id`).all(id) as { kind: Kind; id: number; parent: number | null }[];
  return rows.map(row => {
    const key = `${row.kind}:${row.id}`;
    switch (row.kind) {
      case "resume": return { key, href: `/resumes/${row.id}`, label: `查看简历 #${row.id}` };
      case "version": return { key, href: `/resumes/${row.parent}/versions?version=${row.id}`, label: `查看简历发布版 #${row.id}` };
      case "project": return { key, href: `/knowledge/${row.id}`, label: `查看项目 #${row.id}` };
      case "material": return { key, href: `/knowledge/${row.parent}`, label: `查看材料 #${row.id} 所在项目` };
    }
  });
}

// A deleted material's association survives, but its original project ID does not.
export function hasDeletedJobMaterial(id: string) {
  return !!getDb().prepare(`SELECT 1 FROM mcp_job_record_links l WHERE l.job_id=? AND l.kind='material'
    AND NOT EXISTS (SELECT 1 FROM project_materials m WHERE m.id=l.record_id) LIMIT 1`).get(id);
}
