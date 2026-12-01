import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const params = { sizes: [1000, 10_000], bodyChars: 8192, limit: 50, samples: 10, durationMs: 3000, writeIntervalMs: 20 };
let output = path.join(root, ".test-artifacts/mcp-search-extended.json");
const usage = "node scripts/benchmark-mcp-search-extended.mjs [--sizes=1000,10000] [--body-chars=8192] [--limit=50] [--samples=10] [--duration-ms=3000] [--write-interval-ms=20] [--output=PATH]";
const seen = new Set();
for (const arg of process.argv.slice(2)) {
  if (arg === "--help") { process.stdout.write(usage + "\n"); process.exit(0); }
  const match = /^--(sizes|body-chars|limit|samples|duration-ms|write-interval-ms|output)=(.+)$/.exec(arg);
  assert.ok(match, "Unknown parameter. " + usage);
  const [, key, value] = match; assert.ok(!seen.has(key), "Duplicate parameter"); seen.add(key);
  if (key === "output") { output = path.resolve(root, value); continue; }
  if (key === "sizes") { assert.match(value, /^\d+(,\d+)*$/); params.sizes = value.split(",").map(Number); }
  else { assert.match(value, /^\d+$/); params[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = Number(value); }
}
assert.ok(params.sizes.length > 0 && params.sizes.length <= 5 && new Set(params.sizes).size === params.sizes.length);
assert.ok(params.sizes.every(n => Number.isSafeInteger(n) && n >= 2 && n <= 100_000));
for (const [key, min, max] of [["bodyChars", 256, 65536], ["limit", 1, 50], ["samples", 1, 100], ["durationMs", 200, 60000], ["writeIntervalMs", 1, 1000]]) assert.ok(Number.isInteger(params[key]) && params[key] >= min && params[key] <= max, `${key} outside bounds`);
assert.ok(Math.max(...params.sizes) * params.bodyChars * 7 <= 2 * 1024 ** 3, "Synthetic corpus exceeds 2 Gi UTF-16 units");
const sourcePaths = ["src/lib/mcp-search.ts", "src/lib/mcp-search-policy.mjs", "src/lib/mcp-search-epochs.ts", "src/lib/db.ts", "src/lib/db-schema.ts", "src/lib/mcp-output.ts", "src/lib/search-snippet.ts", "src/mcp/server.ts", "src/mcp/config.mjs", "src/mcp/tools.ts", "scripts/mcp.mjs",
  "scripts/benchmark-mcp-search-extended.mjs", "scripts/benchmark-mcp-search-extended-worker.mjs", "scripts/benchmark-mcp-search-common.mjs", "scripts/benchmark-mcp-search-load-writer.mjs"];
const hashes = () => Object.fromEntries(sourcePaths.map(name => [name, createHash("sha256").update(fs.readFileSync(path.join(root, name))).digest("hex")]));
const git = (...args) => { try { return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim(); } catch { return null; } };
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-search-extended-")), token = randomUUID();
fs.writeFileSync(path.join(temporary, "benchmark-owner.json"), JSON.stringify({ token }));
const report = { formatVersion: 2, suite: "extended", ok: false, measuredAt: new Date().toISOString(), parameters: params,
  method: "Seven-domain full traversal in production direct calls AND SDK stdio subprocess calls; independent OS writer under continuous reader load; no synchronous barrier.",
  environment: { platform: process.platform, release: os.release(), arch: process.arch, node: process.version, sqlite: process.versions.sqlite, cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem(), gitHead: git("rev-parse", "HEAD"), gitDirty: !!git("status", "--porcelain"), sourceHashes: hashes() },
  isolation: { syntheticOnly: true, callerDataDirectoryIgnored: true, cleaned: false }, scenarios: [] };
async function scenario(rows) {
  const config = { ...params, rows, root, temporary, token };
  process.stderr.write(`[search-extended] ${rows} records/domain, 7 domains, ${params.bodyChars} UTF-16 body units\n`);
  const child = spawn(process.execPath, [path.join(root, "scripts/benchmark-mcp-search-extended-worker.mjs"), JSON.stringify(config)], {
    cwd: root, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, RESUME_LIFE_DATA_DIR: path.join(temporary, `case-${rows}`), RESUME_LIFE_MCP_WRITE_ENABLED: "false", RESUME_LIFE_MCP_LLM_ENABLED: "false" },
  });
  let stdout = "", stderr = "", failure;
  const kill = message => {
    failure ??= message;
    if (process.platform === "win32" && child.pid) {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("error", () => child.kill());
    } else child.kill();
  };
  child.stdout.on("data", bytes => { stdout += bytes; if (stdout.length > 32 * 1024 ** 2) kill("Worker stdout budget exceeded"); });
  child.stderr.on("data", bytes => { stderr = (stderr + bytes).slice(-12000); process.stderr.write(bytes); });
  const timer = setTimeout(() => kill("Scenario exceeded 15 minutes"), 15 * 60_000);
  try {
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    assert.ok(!failure, failure); assert.equal(code, 0, stderr); const result = JSON.parse(stdout); assert.equal(result.ok, true); return result;
  } finally { clearTimeout(timer); }
}
try {
  for (const rows of params.sizes) report.scenarios.push(await scenario(rows));
  report.environment.sourceHashesAfter = hashes();
  assert.deepEqual(report.environment.sourceHashesAfter, report.environment.sourceHashes, "Measured sources changed during run"); report.ok = true;
} catch (error) { report.error = error.message; process.exitCode = 1; }
finally {
  assert.equal(path.dirname(path.resolve(temporary)), path.resolve(os.tmpdir()));
  assert.equal(JSON.parse(fs.readFileSync(path.join(temporary, "benchmark-owner.json"), "utf8")).token, token);
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); report.isolation.cleaned = true;
  fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(JSON.stringify({ ...report, report: output }, null, 2) + "\n");
}
