import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./db";

/** Read both values in one snapshot so a concurrent restore cannot mix generations. */
export function readWorkspaceIdentity(db: DatabaseSync = getDb()) {
  const row = db.prepare(`
    SELECT i.instance_id, s.data_generation FROM mcp_runtime_identity i
    LEFT JOIN runtime_state s ON s.id=i.id WHERE i.id=1
  `).get() as { instance_id: string; data_generation: string | null } | undefined;
  if (!row) throw new Error("MCP runtime identity is missing");
  const binding = createHash("sha256").update(JSON.stringify([row.instance_id, row.data_generation])).digest("hex");
  return { binding, generation: row.data_generation };
}

/** Stable within this database instance and generation, never a credential or a local path. */
export function mcpWorkspaceBinding(db: DatabaseSync = getDb()): string {
  return readWorkspaceIdentity(db).binding;
}
