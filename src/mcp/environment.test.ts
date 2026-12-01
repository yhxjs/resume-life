import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readMcpEnvironment } from "./environment.mjs";
import { readMcpConfig } from "./config.mjs";

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-environment-")); });
afterEach(() => {
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("mcp-environment-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { force: true, recursive: true });
});

it("merges dotenv with explicit environment precedence and rereads later file changes", () => {
  const environment = { RESUME_LIFE_MCP_WRITE_ENABLED: "true", RESUME_LIFE_MCP_ALLOWED_TOOLS: "" };
  const file = path.join(directory, ".env.local");
  expect(readMcpEnvironment(directory, environment)).toEqual(environment);
  fs.writeFileSync(file, 'RESUME_LIFE_MCP_WRITE_ENABLED=false\nRESUME_LIFE_MCP_ALLOWED_TOOLS="get_mcp_status"\nRESUME_LIFE_MCP_TIMEOUT_MS=1200\n');
  expect(readMcpEnvironment(directory, environment)).toEqual({ ...environment, RESUME_LIFE_MCP_TIMEOUT_MS: "1200" });
  fs.writeFileSync(file, "RESUME_LIFE_MCP_TIMEOUT_MS=1300\n");
  expect(readMcpEnvironment(directory, environment)).toEqual({ ...environment, RESUME_LIFE_MCP_TIMEOUT_MS: "1300" });
  expect(environment).toEqual({ RESUME_LIFE_MCP_WRITE_ENABLED: "true", RESUME_LIFE_MCP_ALLOWED_TOOLS: "" });
});

it("fails closed on an unreadable dotenv path", () => {
  fs.mkdirSync(path.join(directory, ".env.local"));
  expect(() => readMcpEnvironment(directory, {})).toThrow();
});

it("applies process restrictions with the operating system's environment key casing", () => {
  fs.writeFileSync(path.join(directory, ".env.local"), "RESUME_LIFE_MCP_WRITE_ENABLED=true\nRESUME_LIFE_MCP_ALLOWED_TOOLS=get_mcp_status,get_resume\n");
  const environment = readMcpEnvironment(directory, {
    Resume_Life_Mcp_Write_Enabled: "false",
    resume_life_mcp_allowed_tools: "get_mcp_status",
  });
  const config = readMcpConfig({ ...environment, NODE_ENV: "test" });
  const windows = process.platform === "win32";
  expect(config.writeEnabled).toBe(!windows);
  expect(config.allowlist).toEqual(new Set(windows ? ["get_mcp_status"] : ["get_mcp_status", "get_resume"]));
});
