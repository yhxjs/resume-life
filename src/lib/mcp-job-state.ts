import { isMcpProcessAlive } from "./mcp-work-leases";

export type McpJobStatus = "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type McpJobState = {
  status: McpJobStatus;
  error_code: string | null;
  generation: string;
  owner_pid: number;
  lease_expires_at: string;
  deadline_at: string;
  created_at: string;
  updated_at: string;
};

/** A verified commit takes precedence over the deadline and the worker's lease. */
export function resolveMcpJobState(row: McpJobState, generation: string, receipt?: { created_at: string }, at = new Date().toISOString()) {
  const state = { status: row.status, error_code: row.error_code, updated_at: row.updated_at };
  if (row.generation !== generation) return state;
  if ((row.status === "running" || row.status === "interrupted") && receipt) {
    return { status: "succeeded" as const, error_code: null, updated_at: receipt.created_at > row.created_at ? receipt.created_at : row.created_at };
  }
  // Once both timestamps have passed, the earlier one still determines the outcome.
  // A tie is a timeout because the lease covered the entire execution window.
  if (row.status === "running" && row.deadline_at <= at && row.deadline_at <= row.lease_expires_at) {
    return { status: "failed" as const, error_code: "TIMEOUT", updated_at: row.deadline_at };
  }
  if (row.status === "running" && (row.lease_expires_at <= at || !isMcpProcessAlive(row.owner_pid))) {
    // The exact process exit time is unknown. Keep its last recorded heartbeat.
    return { ...state, status: "interrupted" as const, error_code: "CANCELLED" };
  }
  return state;
}

// Before either timestamp expires, interruption depends on observing a dead PID.
// Persist it before releasing the slot or reporting it: the OS can reuse the PID.
export function observedOwnerExit(row: McpJobState, status: McpJobStatus, at: string) {
  return row.status === "running" && status === "interrupted" && at < row.deadline_at && at < row.lease_expires_at;
}
