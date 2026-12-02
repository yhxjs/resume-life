import type { DatabaseSync } from "node:sqlite";

export function dropMcpRuntimeV18(db: DatabaseSync) {
  db.exec("DROP TABLE IF EXISTS application_sources");
  db.exec(`DROP INDEX IF EXISTS idx_mcp_jobs_cancelled; DROP INDEX IF EXISTS idx_mcp_jobs_invalidated;
    DROP TRIGGER IF EXISTS mcp_job_filter_insert; DROP TRIGGER IF EXISTS mcp_job_filter_generation;
    DROP TRIGGER IF EXISTS mcp_job_filter_restore_insert; DROP TRIGGER IF EXISTS mcp_job_filter_restore_update;
    DROP TRIGGER IF EXISTS mcp_job_filter_restore_delete; ALTER TABLE mcp_jobs DROP COLUMN invalidated`);
}

/** Remove v17 runtime additions when constructing an older database fixture. */
export function dropMcpRuntimeV17(db: DatabaseSync) {
  dropMcpRuntimeV18(db);
  db.exec("DROP TABLE IF EXISTS mcp_operation_result_chunks; ALTER TABLE mcp_jobs DROP COLUMN last_heartbeat_at");
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'mcp_search_epoch_project_material_project_material_table_provenance_*'").all() as { name: string }[]) {
    db.exec('DROP TRIGGER "' + row.name.replaceAll('"', '""') + '"');
  }
}

/** Model an actual pre-v14 database, including absence of its local runtime triggers. */
export function dropMcpRuntimeV14(db: DatabaseSync) {
  dropMcpRuntimeV17(db);
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'mcp_search_epoch_*'").all() as { name: string }[]) {
    db.exec('DROP TRIGGER "' + row.name.replaceAll('"', '""') + '"');
  }
  db.exec("DROP TABLE IF EXISTS mcp_cache_retention; DROP TABLE IF EXISTS mcp_job_record_links; DROP TABLE IF EXISTS mcp_job_progress; DROP TABLE IF EXISTS mcp_search_epochs; DROP TABLE IF EXISTS mcp_runtime_identity");
}
