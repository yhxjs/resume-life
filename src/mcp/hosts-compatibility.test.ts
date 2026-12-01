import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { expect, it } from "vitest";
import { isolatedHostEnv, inspectorResult, toolData, assertToolError, validateArtifactPage, runProcess, supportsInspectorNode, selectInspectorNode } from "../../scripts/check-mcp-hosts.mjs";
import { waitForKilledJob } from "../../scripts/check-mcp-host-jobs.mjs";

it("isolates all Host catalogs and excludes inherited model credentials or unsafe MCP flags", () => {
  const directory = path.join(os.tmpdir(), "synthetic-host-home");
  const env = isolatedHostEnv(directory, { ...process.env, OPENAI_API_KEY: "must-not-copy", ANTHROPIC_API_KEY: "must-not-copy",
    MCP_CATALOG_PATH: "private-catalog.json", RESUME_LIFE_MCP_LLM_ENABLED: "true", NODE_OPTIONS: "--require=private-hook.js" });
  expect(env.HOME).toBe(directory);
  expect(env.USERPROFILE).toBe(directory);
  expect(env.MCP_INSPECTOR_SECRET_STORE).toBe("memory");
  expect(env.RESUME_LIFE_MCP_LLM_ENABLED).toBe("false");
  expect(env.RESUME_LIFE_MCP_WRITE_ENABLED).toBe("false");
  expect(env.RESUME_LIFE_DATA_DIR).toBe(path.join(directory, "data"));
  expect(env).not.toHaveProperty("MCP_CATALOG_PATH");
  expect(env).not.toHaveProperty("NODE_OPTIONS");
  expect(JSON.stringify(env)).not.toContain("must-not-copy");
});

it.each(["darwin", "linux", "win32"] as const)("preserves explicitly configured OCR and browser assets on %s", platform => {
  const parent = { RESUME_LIFE_OCR_DATA_DIR: path.resolve("custom-ocr"), PLAYWRIGHT_BROWSERS_PATH: path.resolve("custom-browsers") };
  const env = isolatedHostEnv(path.resolve("isolated-host"), parent, platform);
  expect(env.RESUME_LIFE_OCR_DATA_DIR).toBe(parent.RESUME_LIFE_OCR_DATA_DIR);
  expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(parent.PLAYWRIGHT_BROWSERS_PATH);
  expect(isolatedHostEnv(path.resolve("isolated-host"), { PLAYWRIGHT_BROWSERS_PATH: "0" }, platform).PLAYWRIGHT_BROWSERS_PATH).toBe("0");
});

it.each([
  ["darwin", path.join(os.homedir(), "Library/Caches/ms-playwright")],
  ["linux", path.join("original-xdg-cache", "ms-playwright")],
  ["win32", path.join("original-local-appdata", "ms-playwright")],
] as const)("uses Playwright's default browser cache before isolating the home on %s", (platform, expected) => {
  const env = isolatedHostEnv(path.resolve("isolated-host"), { XDG_CACHE_HOME: "original-xdg-cache", LOCALAPPDATA: "original-local-appdata" }, platform);
  expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(expected);
});

it("keeps Inspector tool failures distinct from CLI connection failures and malformed output", () => {
  const result = { isError: true, structuredContent: { ok: false, error: { code: "NOT_FOUND", message: "missing" }, meta: { requestId: "synthetic" } } };
  const output = { code: 5, stdout: JSON.stringify({ result }), stderr: '{"error":{"code":"tool_is_error"}}' };
  expect(inspectorResult(output, 5)).toEqual(result);
  expect(() => assertToolError(inspectorResult(output, 5), "NOT_FOUND")).not.toThrow();
  expect(() => inspectorResult({ ...output, code: 1 }, 5)).toThrow();
  expect(() => inspectorResult({ code: 0, stdout: "banner\n{}", stderr: "" })).toThrow();
  expect(() => inspectorResult({ code: 0, stdout: '{"tools":[]}', stderr: "" })).toThrow();
  expect(() => assertToolError({ ...result, structuredContent: { ...result.structuredContent, meta: {} } }, "NOT_FOUND")).toThrow();
  expect(() => assertToolError(result, "FORBIDDEN")).toThrow();
});

it("enforces the pinned Inspector engine requirement without changing the server runtime", () => {
  for (const version of ["22.23.4", "22.24.0", "24.22.1", "24.23.0", "26.12.1", "26.13.0", "27.0.0"]) expect(supportsInspectorNode(version)).toBe(true);
  for (const version of ["22.23.3", "23.30.0", "24.21.0", "24.22.0", "25.0.0", "26.12.0", "26.12.1-rc.1", "bad-version"]) expect(supportsInspectorNode(version)).toBe(false);
});

it.each(["darwin", "linux", "win32"])("selects a compatible current interpreter on %s and honors an explicit override", platform => {
  const runtime = { platform, arch: "arm64", execPath: path.resolve("current-node"), versions: { node: "24.22.1" } };
  expect(selectInspectorNode("missing-cache", undefined, runtime)).toBe(runtime.execPath);
  expect(selectInspectorNode("missing-cache", "explicit-node", runtime)).toBe(path.resolve("explicit-node"));
});

it.each([["linux", "arm64"], ["darwin", "arm64"], ["win32", "x64"]])("uses only a matching cached interpreter for %s/%s", (platform, arch) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "inspector-node-"));
  const runtime = { platform, arch, execPath: process.execPath, versions: { node: "24.21.0" } };
  try {
    const wrong = path.join(directory, "node_modules/node-linux-ia32/bin/node");
    fs.mkdirSync(path.dirname(wrong), { recursive: true }); fs.writeFileSync(wrong, "");
    expect(() => selectInspectorNode(directory, undefined, runtime)).toThrow("--inspector-node");
    const matching = path.join(directory, "node_modules", `node-${platform === "win32" ? "win" : platform}-${arch}`, "bin", platform === "win32" ? "node.exe" : "node");
    fs.mkdirSync(path.dirname(matching), { recursive: true }); fs.writeFileSync(matching, "");
    expect(selectInspectorNode(directory, undefined, runtime)).toBe(matching);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it("checks structured/text result agreement and refuses success without evidence", () => {
  const result = { structuredContent: { ok: true, data: { id: 1 } }, content: [{ type: "text", text: '{"id":1}' }] };
  expect(toolData(result)).toEqual({ id: 1 });
  expect(() => toolData({ ...result, content: [{ type: "text", text: '{"id":2}' }] })).toThrow();
  expect(() => toolData({ content: [{ type: "text", text: "success" }] })).toThrow();
  expect(() => toolData({ ...result, isError: true })).toThrow();
});

it("validates artifact identity, canonical bytes, cursor progress and end-of-file", () => {
  const bytes = Buffer.from("分页兼容验收");
  const artifact = { artifactId: "a".repeat(64), byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const part = { ...artifact, offset: 0, encoding: "base64", data: bytes.toString("base64"), nextOffset: null };
  expect(validateArtifactPage(part, artifact, 0)).toEqual(bytes);
  for (const override of [{ artifactId: "b".repeat(64) }, { offset: 1 }, { byteLength: 999 }, { sha256: "x" }, { data: part.data + "!" },
    { data: "" }, { encoding: "utf8" }, { nextOffset: 0 }]) {
    expect(() => validateArtifactPage({ ...part, ...override }, artifact, 0)).toThrow();
  }
});

it("runs child arguments without a shell and preserves a nonzero result for explicit assertions", async () => {
  const text = "synthetic $() ` & ; argument";
  const result = await runProcess(process.execPath, ["-e", "process.stdout.write(process.argv[1]);process.exitCode=5", text], {
    cwd: process.cwd(), env: isolatedHostEnv(os.tmpdir()), timeoutMs: 5000,
  });
  expect(result).toMatchObject({ code: 5, stdout: text });
});

it("bounds a hung subprocess instead of treating silence as success", async () => {
  await expect(runProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    cwd: process.cwd(), env: isolatedHostEnv(os.tmpdir()), timeoutMs: 100,
  })).rejects.toThrow("timed out");
});

it("waits for a killed job to leave running while preserving its final interruption", async () => {
  const jobId = "killed-job";
  const owner = { owner_pid: 123, lease_expires_at: new Date(Date.now() + 1000).toISOString() };
  const statuses = ["running", "interrupted"];
  const calls: string[] = [];
  const result = await waitForKilledJob(async (name: string, args: { jobId: string }) => {
    expect(args.jobId).toBe(jobId);
    calls.push(name);
    return { jobId, status: statuses.shift(), resultAvailable: false };
  }, jobId, owner, { graceMs: 0, intervalMs: 1 });
  expect(result.status).toBe("interrupted");
  expect(calls).toEqual(["get_mcp_job", "get_mcp_job"]);
});

it("fails with kill diagnostics when the captured lease expires but the job stays running", async () => {
  const owner = { owner_pid: 123, lease_expires_at: new Date(Date.now() - 1000).toISOString() };
  await expect(waitForKilledJob(async () => ({ jobId: "killed-job", status: "running", resultAvailable: false }),
    "killed-job", owner, { graceMs: 0, intervalMs: 1 })).rejects.toThrow(/Killed job recovery failed:.*owner_pid.*lease_expires_at.*running/);
});

it.each(["succeeded", "failed", "cancelled", "invalidated"])("rejects %s after killing a pre-commit job", async status => {
  const owner = { owner_pid: 123, lease_expires_at: new Date().toISOString() };
  await expect(waitForKilledJob(async () => ({ jobId: "killed-job", status, resultAvailable: status === "succeeded" }),
    "killed-job", owner)).rejects.toThrow("Killed job reached an unexpected terminal state");
});
