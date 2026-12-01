import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Console } from "node:console";
import { fork } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { assertOwned, distribution, domains, queries, now, round } from "./benchmark-mcp-search-common.mjs";

const config = JSON.parse(process.argv[2]), databasePath = assertOwned(config);
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
const options = { tsconfig: path.join(config.root, "tsconfig.json") };
(await import("tsx/esm/api")).register(options); (await import("tsx/cjs/api")).register(options);
const { getDb, CURRENT_DB_VERSION } = await import(pathToFileURL(path.join(config.root, "src/lib/db.ts")).href);
const { searchRecordsPage } = await import(pathToFileURL(path.join(config.root, "src/lib/mcp-search.ts")).href);
const db = getDb(), stamp = "2026-11-26T00:00:00.000Z";
let client;

function seed() {
  const started = now();
  const statements = {
    resume: db.prepare("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(?,?,?,?)"),
    module: db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,content,updated_at) VALUES(?,'summary','summary',?,?)"),
    project: db.prepare("INSERT INTO projects(id,name,summary,created_at,updated_at) VALUES(?,?,?,?,?)"),
    material: db.prepare("INSERT INTO project_materials(id,project_id,title,content,created_at) VALUES(?,?,?,?,?)"),
    application: db.prepare("INSERT INTO applications(id,company,role,stage,jd,created_at,updated_at) VALUES(?,?,'Developer','applied',?,?,?)"),
    interview: db.prepare("INSERT INTO interviews(id,resume_id,jd,created_at) VALUES(?,?,'',?)"),
    turn: db.prepare("INSERT INTO interview_turns(interview_id,idx,question,answer) VALUES(?,0,'Synthetic question',?)"),
    bank: db.prepare("INSERT INTO bank_entries(id,kind,question,created_at) VALUES(?,'tech',?,?)"),
    notebook: db.prepare("INSERT INTO notebook_entries(id,source,source_id,question,created_at,updated_at) VALUES(?,'drill',?,?,?,?)"),
    note: db.prepare("INSERT INTO notebook_notes(notebook_id,content,created_at,updated_at) VALUES(?,?,?,?)"),
  };
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM resumes").get().n, 0, "Never seed user data");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let id = 1; id <= config.rows; id++) {
      const suffix = " " + queries.filter(query => query.divisor && id % query.divisor === 0).map(query => query.query).join(" ");
      const prefix = `Synthetic ${String(id).padStart(8, "0")} `;
      const body = prefix + "长文 context ".repeat(config.bodyChars).slice(0, config.bodyChars - prefix.length - suffix.length) + suffix;
      assert.equal(body.length, config.bodyChars);
      const title = `Synthetic title ${id}`;
      statements.resume.run(id, title, stamp, stamp); statements.module.run(id, JSON.stringify({ text: body }), stamp);
      statements.project.run(id, title, JSON.stringify({ summary: body }), stamp, stamp);
      statements.material.run(id, id, title, body, stamp);
      statements.application.run(id, title, body, stamp, stamp);
      statements.interview.run(id, id, stamp); statements.turn.run(id, body);
      statements.bank.run(id, body, stamp);
      statements.notebook.run(id, id, title, stamp, stamp); statements.note.run(id, body, stamp, stamp);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  db.exec("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)");
  return { elapsedMs: round(now() - started), recordsPerDomain: config.rows, searchRecords: config.rows * domains.length,
    physicalSeedRows: config.rows * 10, bodyUtf16Units: config.bodyChars, markerPosition: "end of body; titles without markers except bank question", databaseBytes: fs.statSync(databasePath).size,
    sources: { resume: "resume_modules.content JSON text", project: "projects.summary JSON text", project_material: "content", application: "jd", interview: "joined resume + interview_turns.answer", bank_entry: "question", notebook: "notebook_notes.content" } };
}

// Expected sequences are computed from fixture arithmetic, never by querying the implementation under test.
function verifier(query) {
  const expectedPerDomain = query.divisor ? Math.floor(config.rows / query.divisor) : 0;
  const expectedTotal = expectedPerDomain * domains.length;
  const seen = new Map(domains.map(domain => [domain, new Set()])), hashes = new Map(domains.map(domain => [domain, createHash("sha256")]));
  const combined = createHash("sha256");
  let received = 0, duplicates = 0, outOfOrder = 0, unexpected = 0;
  return {
    accept(page) {
      assert.equal(page.total, expectedTotal); assert.deepEqual(page.domains, domains);
      for (const row of page.items) {
        const domainIndex = expectedPerDomain ? Math.floor(received / expectedPerDomain) : -1;
        const expectedId = expectedPerDomain ? (expectedPerDomain - received % expectedPerDomain) * query.divisor : -1;
        if (row.domain !== domains[domainIndex] || row.id !== expectedId) outOfOrder++;
        if (!seen.has(row.domain) || !Number.isSafeInteger(row.id) || row.id < 1 || row.id > config.rows || !query.divisor || row.id % query.divisor !== 0) unexpected++;
        else {
          if (seen.get(row.domain).has(row.id)) duplicates++;
          seen.get(row.domain).add(row.id); hashes.get(row.domain).update(`${row.domain}:${row.id}\n`);
        }
        assert.ok(row.snippet.includes(query.query), "Long-body end marker was not found");
        combined.update(`${row.domain}:${row.id}\n`); received++;
      }
    },
    finish() {
      const expectedCombined = createHash("sha256"), perDomain = {};
      for (const domain of domains) {
        const expected = createHash("sha256");
        for (let index = expectedPerDomain; index > 0; index--) { const line = `${domain}:${index * query.divisor}\n`; expected.update(line); expectedCombined.update(line); }
        perDomain[domain] = { received: seen.get(domain).size, expected: expectedPerDomain, missing: expectedPerDomain - seen.get(domain).size, actualIdsSha256: hashes.get(domain).digest("hex"), expectedIdsSha256: expected.digest("hex") };
        assert.equal(perDomain[domain].actualIdsSha256, perDomain[domain].expectedIdsSha256);
      }
      const missing = expectedTotal - [...seen.values()].reduce((sum, ids) => sum + ids.size, 0);
      assert.equal(received, expectedTotal); assert.equal(duplicates, 0); assert.equal(outOfOrder, 0); assert.equal(unexpected, 0); assert.equal(missing, 0);
      const actualIdsSha256 = combined.digest("hex"), expectedIdsSha256 = expectedCombined.digest("hex"); assert.equal(actualIdsSha256, expectedIdsSha256);
      return { fullTraversal: true, received, expected: expectedTotal, missing, duplicates, outOfOrder, unexpected, actualIdsSha256, expectedIdsSha256, perDomain };
    },
  };
}
async function walk(read, query) {
  const input = { query: query.query, domains, limit: config.limit }, validate = verifier(query), times = [], cursorSet = new Set();
  let cursor, first, maxResponseUtf16 = 0;
  const started = now();
  do {
    const callStarted = now(), page = await read({ ...input, ...(cursor ? { cursor } : {}) }); times.push(now() - callStarted);
    first ??= page;
    assert.equal(page.revision, first.revision); validate.accept(page); maxResponseUtf16 = Math.max(maxResponseUtf16, JSON.stringify(page).length);
    cursor = page.nextCursor;
    if (cursor) { assert.ok(!cursorSet.has(cursor)); cursorSet.add(cursor); assert.ok(page.items.length > 0); }
    assert.ok(times.length <= config.rows * domains.length + 1);
  } while (cursor);
  const traversalMs = now() - started, correctness = validate.finish(), warm = [], continuation = [];
  for (let sample = 0; sample < config.samples; sample++) {
    let start = now(); await read(input); warm.push(now() - start);
    if (first.nextCursor) { start = now(); await read({ ...input, cursor: first.nextCursor }); continuation.push(now() - start); }
  }
  return { name: query.name, query: query.query, exactMatchRate: query.divisor ? Math.floor(config.rows / query.divisor) / config.rows : 0,
    firstPageMs: round(times[0]), warmFirstPage: distribution(warm), continuationPage: distribution(continuation), allPages: distribution(times), pages: times.length,
    totalTraversalMs: round(traversalMs), maxResponseUtf16, ...correctness };
}

function spawnWriter() {
  const child = fork(path.join(config.root, "scripts/benchmark-mcp-search-load-writer.mjs"), [JSON.stringify(config)], {
    cwd: config.root, windowsHide: true, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env },
  });
  let readyResolve, completeResolve, rejectReady, rejectComplete;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; rejectReady = reject; });
  const complete = new Promise((resolve, reject) => { completeResolve = resolve; rejectComplete = reject; });
  ready.catch(() => {}); complete.catch(() => {});
  let stderr = "", finished = false;
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.on("message", message => {
    if (message.kind === "ready") readyResolve(message);
    if (message.kind === "complete") { finished = true; if (message.ok) completeResolve(message); else rejectComplete(new Error(message.error)); }
  });
  const exited = new Promise(resolve => child.once("close", code => {
    if (!finished) { const error = new Error(`Writer exited ${code}: ${stderr}`); rejectReady(error); rejectComplete(error); } resolve(code);
  }));
  child.once("error", error => { rejectReady(error); rejectComplete(error); });
  return { child, ready, complete, exited };
}

// Isolated single-domain queries have different revisions from the seven-domain traversals.
// Instrument only this diagnostic pass; timings for the actual stdio calls remain uninstrumented.
function profileColdDomains(direct) {
  const profiles = [], prepare = DatabaseSync.prototype.prepare;
  for (const query of queries) for (const domain of domains) {
    let countMs = 0, probeMs = 0, countCalls = 0, pageStatements = 0;
    try {
      DatabaseSync.prototype.prepare = function (sql) {
        const stmt = prepare.call(this, sql);
        if (/SELECT COUNT\(\*\) AS count/.test(sql)) {
          const get = stmt.get;
          stmt.get = function (...args) { const t = now(); try { return get.apply(this, args); } finally { countCalls++; countMs += now() - t; } };
        } else if (sql.includes(" MATCH :term")) {
          const all = stmt.all;
          stmt.all = function (...args) { const t = now(); try { return all.apply(this, args); } finally { probeMs += now() - t; } };
        } else if (sql.startsWith("WITH documents")) pageStatements++;
        return stmt;
      };
      const start = now(), page = direct({ query: query.query, domains: [domain], limit: config.limit }), elapsed = now() - start;
      assert.equal(page.total, query.divisor ? Math.floor(config.rows / query.divisor) : 0); assert.equal(countCalls, 1);
      profiles.push({ name: query.name, domain, total: page.total, elapsedMs: round(elapsed), countMs: round(countMs), probeMs: round(probeMs),
        pageStatements, pageAndOverheadMs: round(elapsed - countMs - probeMs) });
    } finally { DatabaseSync.prototype.prepare = prepare; }
  }
  return profiles;
}

async function measureColdStdio(wire) {
  // Change one authorized epoch without changing any result. No process/OS cache reset is implied.
  const invalidate = db.prepare("UPDATE bank_entries SET created_at=created_at WHERE id=1");
  const times = new Map(queries.map(q => [q.name, []]));
  for (let sample = 0; sample < Math.min(5, config.samples); sample++) {
    assert.equal(invalidate.run().changes, 1);
    for (let index = 0; index < queries.length; index++) {
      const q = queries[(sample + index) % queries.length], start = now();
      const page = await wire({ query: q.query, domains, limit: config.limit });
      times.get(q.name).push(now() - start);
      assert.equal(page.total, q.divisor ? Math.floor(config.rows / q.divisor) * domains.length : 0);
    }
  }
  return Object.fromEntries([...times].map(([name, values]) => [name, distribution(values)]));
}

async function load(read, transport) {
  const writer = spawnWriter(); let done = false;
  const timeout = setTimeout(() => writer.child.kill(), config.durationMs + 30_000);
  try {
    const ready = await writer.ready; assert.notEqual(ready.pid, process.pid); assert.equal(ready.journalMode, "wal");
    const before = await read({ query: queries[0].query, domains, limit: 1 }); assert.ok(before.nextCursor);
    const reads = [], readErrors = {}, cursors = new Map(), started = now();
    writer.complete.then(() => { done = true; }, () => { done = true; }); writer.child.send("start");
    for (let attempt = 0; !done; attempt++) {
      const query = queries[attempt % queries.length], cursor = cursors.get(query.name);
      const input = { query: query.query, domains, limit: config.limit, ...(cursor ? { cursor } : {}) }, readStarted = now();
      let status = "ok";
      try {
        const page = await read(input); assert.equal(page.total, query.divisor ? Math.floor(config.rows / query.divisor) * domains.length : 0);
        cursors.set(query.name, page.nextCursor);
      } catch (error) {
        if (!["CONFLICT", "BUSY", "TIMEOUT"].includes(error.code)) throw error;
        status = error.code; readErrors[status] = (readErrors[status] ?? 0) + 1; cursors.delete(query.name);
      }
      reads.push({ startedAtMs: readStarted, endedAtMs: now(), status });
      // Only yield the event loop for IPC; no sleep or synchronous barrier to manufacture overlap.
      await yieldLoop();
    }
    const written = await writer.complete; assert.equal(await writer.exited, 0); assert.ok(written.committed > 0);
    const overlappingReads = reads.filter(read => read.startedAtMs < written.endedAtMs && read.endedAtMs > written.startedAtMs);
    let commitsDuringRead = 0, readIndex = 0;
    for (const op of written.operations) {
      while (readIndex < reads.length && reads[readIndex].endedAtMs < op.endedAtMs) readIndex++;
      if (op.status === "committed" && reads[readIndex]?.startedAtMs <= op.endedAtMs && reads[readIndex]?.endedAtMs >= op.endedAtMs) commitsDuringRead++;
    }
    assert.ok(overlappingReads.length > 0); assert.ok(commitsDuringRead > 0, "No evidence writer committed during an actual reader request");
    const conflictStarted = now();
    let conflict;
    try { await read({ query: queries[0].query, domains, limit: 1, cursor: before.nextCursor }); } catch (error) { conflict = error.code; }
    assert.equal(conflict, "CONFLICT");
    const { operations, ...writerSummary } = written;
    const operationsSha256 = createHash("sha256").update(JSON.stringify(operations)).digest("hex");
    return { transport, readerPid: process.pid, mode: "independent OS writer; continuous sequential queries, no synchronous wait barrier", elapsedMs: round(now() - started),
      writer: { ...writerSummary, kind: undefined, operationsSha256, busyTimeoutMs: ready.busyTimeoutMs, targetIntervalMs: config.writeIntervalMs },
      reader: { requests: reads.length, errors: readErrors, latency: distribution(reads.map(read => read.endedAtMs - read.startedAtMs)), successLatency: distribution(reads.filter(read => read.status === "ok").map(read => read.endedAtMs - read.startedAtMs)),
        overlapRequests: overlappingReads.length, overlapReadMs: round(overlappingReads.reduce((sum, read) => sum + Math.max(0, Math.min(read.endedAtMs, written.endedAtMs) - Math.max(read.startedAtMs, written.startedAtMs)), 0)), commitsDuringActualReadRequests: commitsDuringRead },
      expiredCursor: { code: conflict, ms: round(now() - conflictStarted) } };
  } finally { clearTimeout(timeout); if (writer.child.exitCode === null) writer.child.kill(); await writer.exited; }
}

try {
  const seeded = seed(), direct = args => searchRecordsPage(args, () => true);
  const directTraversals = [];
  for (const query of queries) { process.stderr.write(`[search-extended] direct ${query.name}\n`); directTraversals.push(await walk(direct, query)); }
  client = new Client({ name: "search-extended-benchmark", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(config.root, "scripts/mcp.mjs")], cwd: config.root, stderr: "inherit",
    env: { RESUME_LIFE_DATA_DIR: path.dirname(databasePath), RESUME_LIFE_MCP_WRITE_ENABLED: "false", RESUME_LIFE_MCP_LLM_ENABLED: "false", RESUME_LIFE_MCP_REPO_ROOTS: "[]", RESUME_LIFE_MCP_TIMEOUT_MS: "600000",
      RESUME_LIFE_MCP_ALLOWED_TOOLS: "search_records_page,list_resumes,get_resume,list_projects,get_project,list_project_materials,read_record_section,list_applications,get_application,list_interviews,get_interview,list_bank_entries,list_notebook,get_notebook_entry" } });
  const connectStarted = now(); await client.connect(transport); const connectMs = now() - connectStarted;
  const wire = async args => {
    const result = await client.callTool({ name: "search_records_page", arguments: args }, { timeout: 600_000 });
    const envelope = result.structuredContent;
    if (result.isError || envelope?.ok === false) throw Object.assign(new Error(envelope?.error?.message ?? "MCP error"), envelope?.error);
    assert.equal(envelope?.ok, true); return envelope.data;
  };
  const stdioTraversals = [];
  for (const query of queries) { process.stderr.write(`[search-extended] stdio ${query.name}\n`); stdioTraversals.push(await walk(wire, query)); }
  const sustainedLoad = [];
  for (const [read, name] of [[direct, "direct"], [wire, "stdio"]]) {
    process.stderr.write(`[search-extended] sustained writer + ${name}\n`); sustainedLoad.push(await load(read, name));
  }
  // Metadata writes deliberately invalidate epochs without changing membership. Recheck the
  // entire sequence, not merely COUNT, after both independent writer runs have exited.
  const postWriter = { direct: await walk(direct, queries[0]), stdio: await walk(wire, queries[0]) };
  assert.equal(postWriter.direct.actualIdsSha256, directTraversals[0].actualIdsSha256);
  assert.equal(postWriter.stdio.actualIdsSha256, stdioTraversals[0].actualIdsSha256);
  process.stderr.write("[search-extended] cold first-page profiles and stdio repeats\n");
  const domainProfiles = profileColdDomains(direct), coldFirstPage = await measureColdStdio(wire);
  process.stdout.write(JSON.stringify({ ok: true, rowsPerDomain: config.rows, domains, dbVersion: CURRENT_DB_VERSION, fixture: seeded, direct: directTraversals,
    domainProfiles, stdio: { connectMs: round(connectMs), includes: "SDK serialization, child process stdio framing, server dispatch/schema/operation logging; excludes startup from per-call latency", traversals: stdioTraversals, coldFirstPage }, sustainedLoad, postWriter }) + "\n");
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await client?.close(); db.close(); }
