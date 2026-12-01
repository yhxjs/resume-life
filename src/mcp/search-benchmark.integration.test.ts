import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../../", import.meta.url));
let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-search-benchmark-test-")); });
afterEach(() => {
  if (path.dirname(path.resolve(directory)) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith("resume-life-search-benchmark-test-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("emits reproducible JSON and ignores a caller's data directory using only disposable synthetic databases", () => {
  const callerData = path.join(directory, "caller-data"), output = path.join(directory, "result.json");
  fs.mkdirSync(callerData);
  const sentinel = path.join(callerData, "resume-life.db"), original = Buffer.from("Synthetic caller sentinel: never open, replace or delete");
  fs.writeFileSync(sentinel, original);
  const stdout = execFileSync(process.execPath, [path.join(root, "scripts/benchmark-mcp-search.mjs"), "--sizes=137", "--limit=10", "--body-chars=64", "--samples=2", "--writes=2", `--output=${output}`],
    { cwd: directory, env: { ...process.env, RESUME_LIFE_DATA_DIR: callerData }, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  const report = JSON.parse(stdout), onDisk = JSON.parse(fs.readFileSync(output, "utf8"));
  expect(report).toMatchObject({ ...onDisk, report: output });
  expect(report).toMatchObject({ ok: true, parameters: { sizes: [137], limit: 10, bodyChars: 64, samples: 2, writes: 2 },
    isolation: { syntheticOnly: true, callerDataDirectoryIgnored: true, cleaned: true } });
  expect(report.environment.sourceHashesAfter).toEqual(report.environment.sourceHashes);
  expect(report.scenarios[0]).toMatchObject({ rows: 137, traversal: { received: 137, missing: 0, duplicates: 0, outOfOrder: 0, fullTraversal: true, additionalCountExecutions: 0 },
    concurrentWriter: { totalCommitted: 3, commitsWhileSnapshotOpen: 3, observedSnapshotTotal: 137, rowsAfterWrites: 138, queryOnly: true, separateReadConnection: true, conflictAfterMutation: { code: "CONFLICT" } },
    sqlEvidence: { immediateBegins: 0 } });
  expect(report.scenarios[0].traversal.actualIdsSha256).toBe(report.scenarios[0].traversal.expectedIdsSha256);
  expect(fs.readFileSync(sentinel)).toEqual(original); expect(fs.readdirSync(callerData)).toEqual(["resume-life.db"]);
}, 40_000);

it("rejects invalid parameters instead of creating an unbounded benchmark", () => {
  expect(() => execFileSync(process.execPath, [path.join(root, "scripts/benchmark-mcp-search.mjs"), "--sizes=0"],
    { cwd: directory, windowsHide: true, stdio: "pipe", timeout: 5000 })).toThrow();
  expect(fs.readdirSync(directory)).toEqual([]);
});

it("fully verifies seven long-body domains and all selectivities through direct and real stdio calls under an independent writer", () => {
  const callerData = path.join(directory, "caller-data"), output = path.join(directory, "extended.json");
  fs.mkdirSync(callerData);
  const sentinel = path.join(callerData, "resume-life.db"), original = Buffer.from("Caller data must not be opened"); fs.writeFileSync(sentinel, original);
  const stdout = execFileSync(process.execPath, [path.join(root, "scripts/benchmark-mcp-search-extended.mjs"), "--sizes=137", "--limit=10", "--body-chars=2048",
    "--samples=2", "--duration-ms=800", "--write-interval-ms=10", `--output=${output}`], {
    cwd: directory, env: { ...process.env, RESUME_LIFE_DATA_DIR: callerData }, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  const report = JSON.parse(stdout), onDisk = JSON.parse(fs.readFileSync(output, "utf8"));
  expect(report).toMatchObject({ ...onDisk, report: output, formatVersion: 2, ok: true, suite: "extended", isolation: { syntheticOnly: true, callerDataDirectoryIgnored: true, cleaned: true } });
  expect(report.environment.sourceHashesAfter).toEqual(report.environment.sourceHashes);
  const scenario = report.scenarios[0];
  expect(scenario.fixture).toMatchObject({ recordsPerDomain: 137, searchRecords: 959, physicalSeedRows: 1370, bodyUtf16Units: 2048 });
  expect(scenario.domains).toEqual(["resume", "project", "project_material", "application", "interview", "bank_entry", "notebook"]);
  for (const queries of [scenario.direct, scenario.stdio.traversals]) {
    expect(queries.map((query: { name: string }) => query.name)).toEqual(["all", "half", "sparse", "none"]);
    for (const [index, traversal] of queries.entries()) {
      const perDomain = [137, 68, 1, 0][index]!;
      expect(traversal).toMatchObject({ fullTraversal: true, received: perDomain * 7, expected: perDomain * 7, missing: 0, duplicates: 0, outOfOrder: 0, unexpected: 0 });
      expect(traversal.actualIdsSha256).toBe(traversal.expectedIdsSha256);
      expect(traversal.allPages.samples).toBe(traversal.pages);
      for (const domain of scenario.domains) {
        const checked = traversal.perDomain[domain];
        expect(checked).toMatchObject({ received: perDomain, expected: perDomain, missing: 0 });
        expect(checked.actualIdsSha256).toBe(checked.expectedIdsSha256);
      }
    }
  }
  for (let index = 0; index < 4; index++) expect(scenario.direct[index].actualIdsSha256).toBe(scenario.stdio.traversals[index].actualIdsSha256);
  expect(scenario.stdio.connectMs).toBeGreaterThan(0);
  expect(scenario.domainProfiles).toHaveLength(scenario.domains.length * 4);
  for (const name of ["all", "half", "sparse", "none"]) {
    expect(scenario.stdio.coldFirstPage[name].samples).toBe(2);
    expect(scenario.stdio.coldFirstPage[name].p50Ms).toBeGreaterThan(0);
    const profiles = scenario.domainProfiles.filter((p: { name: string }) => p.name === name);
    expect(profiles.map((p: { domain: string }) => p.domain)).toEqual(scenario.domains);
    for (const p of profiles) {
      expect(p.countMs).toBeGreaterThanOrEqual(0); expect(p.probeMs).toBeGreaterThanOrEqual(0);
      expect(p.pageStatements).toBe(name === "none" ? 0 : 1);
    }
  }
  expect(scenario.sustainedLoad.map((load: { transport: string }) => load.transport)).toEqual(["direct", "stdio"]);
  for (const load of scenario.sustainedLoad) {
    expect(load.writer.pid).not.toBe(load.readerPid);
    expect(load.writer.attempts).toBe(load.writer.committed + load.writer.busy);
    expect(load.writer.elapsedMs).toBeGreaterThanOrEqual(750);
    expect(load.writer.committed).toBeGreaterThan(0);
    expect(load.writer.writeLatency.samples).toBe(load.writer.committed);
    expect(load.writer.busyLatency.samples).toBe(load.writer.busy);
    expect(load.reader.requests).toBeGreaterThan(0);
    expect(load.reader.overlapRequests).toBeGreaterThan(0);
    expect(load.reader.commitsDuringActualReadRequests).toBeGreaterThan(0);
    expect(load.expiredCursor.code).toBe("CONFLICT");
  }
  expect(scenario.postWriter.direct.actualIdsSha256).toBe(scenario.direct[0].actualIdsSha256);
  expect(scenario.postWriter.stdio.actualIdsSha256).toBe(scenario.stdio.traversals[0].actualIdsSha256);
  expect(fs.readFileSync(sentinel)).toEqual(original); expect(fs.readdirSync(callerData)).toEqual(["resume-life.db"]);
}, 70_000);

it("bounds the extended corpus and rejects ambiguous, malformed or unknown options before database creation", () => {
  for (const args of [["--sizes=0"], ["--sizes=100000", "--body-chars=65536"], ["--sizes=2,2"], ["--duration-ms=0"], ["--write-interval-ms=0"],
    ["--samples=1e2"], ["--limit=51"], ["--sizes=2", "--sizes=3"], ["--url=http://localhost:3714"], ["--body-chars=255"]]) {
    expect(() => execFileSync(process.execPath, [path.join(root, "scripts/benchmark-mcp-search-extended.mjs"), ...args], {
      cwd: directory, windowsHide: true, stdio: "pipe", timeout: 5000,
    }), args.join(" ")).toThrow();
  }
  expect(fs.readdirSync(directory)).toEqual([]);
});
