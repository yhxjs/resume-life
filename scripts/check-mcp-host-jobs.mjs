import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mcpPresets } from "../src/mcp/config.mjs";
import { waitForJob } from "../examples/mcp/helpers.mjs";

/** A killed owner's PID can remain observable until its lease expires. */
export async function waitForKilledJob(call, jobId, owner, { graceMs = 5000, intervalMs = 500 } = {}) {
  const observations = [];
  try {
    const { job } = await waitForJob(async (name, args) => {
      const observed = await call(name, args);
      observations.push({ status: observed.status, at: new Date().toISOString() });
      assert.ok(["running", "interrupted"].includes(observed.status), "Killed job reached an unexpected terminal state");
      return observed;
    }, jobId, { timeoutMs: Math.max(1, Date.parse(owner.lease_expires_at) + graceMs - Date.now()), intervalMs });
    assert.equal(job.status, "interrupted");
    assert.equal(job.resultAvailable, false);
    return job;
  } catch (error) {
    throw new Error(`Killed job recovery failed: ${JSON.stringify({ jobId, owner, observations })}; ${error.message}`, { cause: error });
  }
}

/** Fixture leases make pre-commit cancellation deterministic without changing production code. */
export async function checkInspectorJobs({ invoke, data, env, root, launcher, saved, era }) {
  const db = new DatabaseSync(path.join(env.RESUME_LIFE_DATA_DIR, "resume-life.db"));
  db.exec("PRAGMA busy_timeout=5000");
  const generation = db.prepare("SELECT data_generation FROM runtime_state WHERE id=1").get()?.data_generation ?? "initial";
  const tokens = [0, 1].map(n => `host-fixture-${era}-${n}`);
  const reserve = () => {
    for (const token of tokens) db.prepare("INSERT OR REPLACE INTO mcp_work_leases(token,resource,generation,owner_pid,expires_at) VALUES(?,'render',?,?,?)")
      .run(token, generation, process.pid, new Date(Date.now() + 300_000).toISOString());
  };
  const release = () => { for (const token of tokens) db.prepare("DELETE FROM mcp_work_leases WHERE token=?").run(token); };
  const call = async (name, args) => data(await invoke("tools/call", name, args));
  const client = new Client({ name: "host-job-owner-fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [launcher], cwd: root, stderr: "ignore",
    env: { ...env, RESUME_LIFE_MCP_WRITE_ENABLED: "true", RESUME_LIFE_MCP_ALLOWED_TOOLS: mcpPresets.collaboration.tools.join(",") } });
  const start = async suffix => {
    reserve();
    const args = { ...saved.exportArgs, idempotencyKey: `host-${era}:${suffix}` };
    const input = { operation: "export_resume", arguments: args, timeoutMs: 120_000 };
    const job = data(await client.callTool({ name: "start_mcp_job", arguments: input }));
    assert.equal(job.status, "running");
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      const row = db.prepare("SELECT phase FROM mcp_job_progress WHERE job_id=?").get(job.jobId);
      if (row?.phase === "waiting_resource") return { job, input, key: args.idempotencyKey };
      await delay(50);
    }
    throw new Error("Job did not reach the controlled pre-commit resource wait");
  };
  const noReceipt = key => assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='export_resume' AND request_key=?").get(key).n, 0);
  try {
    await client.connect(transport);
    const cancelled = await start("cancel");
    assert.equal((await call("get_mcp_job", { jobId: cancelled.job.jobId })).progress.phase, "waiting_resource");
    assert.equal((await call("cancel_mcp_job", { jobId: cancelled.job.jobId })).status, "cancelled");
    release();
    assert.equal((await call("start_mcp_job", cancelled.input)).status, "cancelled");
    noReceipt(cancelled.key);
    // Release the render lease while the independent canceller is starting. Either
    // ordering is valid, but the receipt, replay and terminal state must agree.
    const contested = await start("release-race");
    const cancel = call("cancel_mcp_job", { jobId: contested.job.jobId });
    release();
    const raced = await cancel;
    assert.ok(["cancelled", "succeeded"].includes(raced.status));
    const racedReplay = await call("start_mcp_job", contested.input);
    assert.equal(racedReplay.jobId, contested.job.jobId);
    assert.equal(racedReplay.status, raced.status);
    assert.equal(racedReplay.resultAvailable, raced.status === "succeeded");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='export_resume' AND request_key=?").get(contested.key).n, Number(raced.status === "succeeded"));
    const killed = await start("kill");
    const pid = transport.pid;
    assert.ok(Number.isInteger(pid) && pid > 0);
    const owner = db.prepare("SELECT owner_pid,lease_expires_at FROM mcp_jobs WHERE job_id=?").get(killed.job.jobId);
    assert.equal(owner.owner_pid, pid, "Killed job must belong to the fixture transport");
    const closed = new Promise(resolve => {
      const onclose = transport.onclose;
      transport.onclose = () => { onclose?.(); resolve(); };
    });
    process.kill(pid, "SIGKILL");
    await client.close();
    await closed;
    await waitForKilledJob(call, killed.job.jobId, owner);
    release();
    const replay = await call("start_mcp_job", killed.input);
    assert.equal(replay.jobId, killed.job.jobId);
    assert.equal(replay.status, "interrupted", "Killed job replay must preserve the observed interruption");
    noReceipt(killed.key);
    // The opposite side of the commit boundary must keep its committed artifact.
    const completed = await call("cancel_mcp_job", { jobId: saved.jobId });
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.resultAvailable, true);
    return { passed: true, owner: "SDK stdio fixture", observerAndCanceller: "Inspector CLI",
      preCommitResourceBarrier: true, crossClientCancellation: true, concurrentReleaseCancellation: raced.status, killedRunningServer: true,
      interruptedReplayDoesNotRelaunch: true, noCancelledOrKilledReceipts: true, completedCancellationPreservesResult: true };
  } finally { release(); await client.close(); db.close(); }
}
