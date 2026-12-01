import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { assertOwned, distribution, domains, now, round } from "./benchmark-mcp-search-common.mjs";

// Deliberately a separate OS process, not a reader-thread barrier. No query hook or Atomics.wait.
const config = JSON.parse(process.argv[2]);
assert.ok(process.send, "Writer requires a private IPC channel");
assert.ok(Number.isInteger(config.durationMs) && config.durationMs >= 200 && config.durationMs <= 60_000);
assert.ok(Number.isInteger(config.writeIntervalMs) && config.writeIntervalMs >= 1 && config.writeIntervalMs <= 1000);
const db = new DatabaseSync(assertOwned(config));
db.exec("PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON");
const updates = [
  "UPDATE resume_modules SET updated_at=? WHERE resume_id=?",
  "UPDATE projects SET updated_at=? WHERE id=?",
  "UPDATE project_materials SET created_at=? WHERE id=?",
  "UPDATE applications SET updated_at=? WHERE id=?",
  "UPDATE interviews SET report=? WHERE id=?",
  "UPDATE bank_entries SET direction=? WHERE id=?",
  "UPDATE notebook_notes SET updated_at=? WHERE notebook_id=?",
].map(sql => db.prepare(sql));
let running = false;
async function run() {
  const startedAtMs = now(), deadline = startedAtMs + config.durationMs;
  const operations = [], committedByDomain = Object.fromEntries(domains.map(domain => [domain, 0]));
  let scheduledAtMs = startedAtMs, attempt = 0;
  process.send({ kind: "started", pid: process.pid, startedAtMs });
  while (now() < deadline) {
    if (now() < scheduledAtMs) await delay(scheduledAtMs - now());
    if (now() >= deadline) break;
    const started = now(), domain = attempt % domains.length, id = 1 + (attempt * 97) % config.rows;
    let status = "committed", errorCode = null;
    try { assert.equal(Number(updates[domain].run(`synthetic-write-${attempt}`, id).changes), 1); committedByDomain[domains[domain]]++; }
    catch (error) {
      if (![5, 6].includes(error.errcode & 255) && !/busy|locked/i.test(error.message)) throw error;
      status = "busy"; errorCode = error.errcode;
    }
    const endedAtMs = now();
    operations.push({ domain: domains[domain], id, status, errorCode, startedAtMs: started, endedAtMs, latencyMs: endedAtMs - started, schedulingLagMs: Math.max(0, started - scheduledAtMs) });
    attempt++;
    // No burst catch-up after lock stalls; lag and effective throughput are explicit.
    scheduledAtMs = Math.max(scheduledAtMs + config.writeIntervalMs, endedAtMs);
  }
  const endedAtMs = now(), commits = operations.filter(op => op.status === "committed"), busy = operations.filter(op => op.status === "busy");
  process.send({ kind: "complete", ok: true, pid: process.pid, startedAtMs, endedAtMs, elapsedMs: round(endedAtMs - startedAtMs), attempts: operations.length,
    committed: commits.length, busy: busy.length, committedByDomain, commitsPerSecond: round(commits.length * 1000 / (endedAtMs - startedAtMs)),
    writeLatency: distribution(commits.map(op => op.latencyMs)), busyLatency: distribution(busy.map(op => op.latencyMs)), schedulingLag: distribution(operations.map(op => op.schedulingLagMs)), operations });
}
process.on("message", async message => {
  if (running || message !== "start") return;
  running = true;
  try { await run(); } catch (error) { process.send({ kind: "complete", ok: false, error: error.message }); process.exitCode = 1; }
  finally { db.close(); process.disconnect(); }
});
process.on("disconnect", () => { if (!running) db.close(); });
process.send({ kind: "ready", pid: process.pid, journalMode: db.prepare("PRAGMA journal_mode").get().journal_mode, busyTimeoutMs: 50 });
