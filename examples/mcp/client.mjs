import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mcpPresets } from "../../src/mcp/config.mjs";
import { readContext, readAllPages, readArtifact, readWorkflowReceipt, recoverReceipt, waitForJob, uploadBytes } from "./helpers.mjs";
import { runWorkflow } from "./workflow-runner.mjs";
import { WORKFLOW_BINDING_META, WORKFLOW_RECEIPT_ONLY_META, WORKFLOW_RECEIPT_REPLAY_VERSION } from "../../src/mcp/workflow-binding.mjs";

const launcher = fileURLToPath(new URL("../../scripts/mcp.mjs", import.meta.url));

export class ResumeLifeClient {
  constructor(client, { timeoutMs = 120_000 } = {}) { this.client = client; this.timeoutMs = timeoutMs; }

  /** @param {{ dataDirectory: string, preset?: keyof typeof mcpPresets, allowedTools?: string[], timeoutMs?: number, cwd?: string, repositoryRoots?: string[], cachePolicy?: {ttlHours: number, maxBytes: number}, ocrDataDirectory?: string, playwrightBrowsersPath?: string, createTransport?: (params: import('@modelcontextprotocol/client/stdio').StdioServerParameters) => Parameters<Client['connect']>[0] | Promise<Parameters<Client['connect']>[0]> }} options */
  static async connect({ dataDirectory, preset = "readonly", allowedTools, timeoutMs = 120_000, cwd, repositoryRoots = [], cachePolicy,
    ocrDataDirectory = process.env.RESUME_LIFE_OCR_DATA_DIR, playwrightBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH,
    createTransport = params => new StdioClientTransport(params) }) {
    if (!path.isAbsolute(dataDirectory ?? "")) throw new Error("dataDirectory 必须为绝对路径");
    if (!Object.hasOwn(mcpPresets, preset)) throw new Error("未知的 MCP 权限预设");
    if (!Array.isArray(repositoryRoots) || repositoryRoots.some(root => typeof root !== "string" || !path.isAbsolute(root))) throw new Error("repositoryRoots 必须是绝对目录数组");
    const profile = mcpPresets[preset];
    const tools = allowedTools === undefined ? profile.tools : profile.tools.filter(name => allowedTools.includes(name));
    const client = new Client({ name: "resume-life-example-agent", version: "1.0.0" });
    try {
      await client.connect(await createTransport({ command: process.execPath, args: [launcher], cwd, stderr: "inherit",
        env: { RESUME_LIFE_DATA_DIR: dataDirectory, RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify(repositoryRoots), RESUME_LIFE_MCP_WRITE_ENABLED: String(profile.writeEnabled), RESUME_LIFE_MCP_LLM_ENABLED: "false",
          RESUME_LIFE_MCP_ALLOWED_TOOLS: tools.join(","), RESUME_LIFE_MCP_TIMEOUT_MS: String(timeoutMs),
          ...(ocrDataDirectory !== undefined && { RESUME_LIFE_OCR_DATA_DIR: ocrDataDirectory }),
          ...(playwrightBrowsersPath !== undefined && { PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath }),
          ...(cachePolicy && { RESUME_LIFE_MCP_CACHE_TTL_HOURS: String(cachePolicy.ttlHours), RESUME_LIFE_MCP_CACHE_MAX_BYTES: String(cachePolicy.maxBytes) }) } }));
      return new ResumeLifeClient(client, { timeoutMs });
    } catch (error) { await client.close(); throw error; }
  }

  /** @param {string} name @param {Record<string, unknown>} args @param {{workspaceBinding?: string, receiptOnly?: boolean}} options @returns {Promise<Record<string, any>>} */
  async call(name, args = {}, { workspaceBinding, receiptOnly = false } = {}) {
    if (receiptOnly && !workspaceBinding) throw Object.assign(new Error("回执恢复需要工作区绑定"), { code: "CONFIGURATION", retryable: false });
    if (receiptOnly && name !== "get_mcp_status") {
      return readWorkflowReceipt(this.call.bind(this), name, args, workspaceBinding);
    }
    const result = await this.client.callTool({ name, arguments: args,
      ...(workspaceBinding === undefined ? {} : { _meta: { [WORKFLOW_BINDING_META]: workspaceBinding,
        ...(receiptOnly && { [WORKFLOW_RECEIPT_ONLY_META]: true }) } }) },
      // Leave time for the server's bounded timeout to arrive as a structured error.
      { timeout: this.timeoutMs + 5_000 });
    const envelope = result.structuredContent;
    if (receiptOnly && result._meta?.[WORKFLOW_RECEIPT_ONLY_META] !== true) {
      throw Object.assign(new Error("服务端未确认只读回执恢复"), { code: "CONFIGURATION", retryable: false });
    }
    if (result.isError || envelope?.ok === false) {
      throw Object.assign(new Error(envelope?.error?.message ?? "MCP 调用失败"), envelope?.error, { tool: name, requestId: envelope?.meta?.requestId });
    }
    if (envelope?.ok !== true || !Object.hasOwn(envelope, "data")) throw new Error("MCP 响应缺少结构化结果");
    if (workspaceBinding !== undefined && envelope.meta?.workspaceBinding !== workspaceBinding) {
      throw Object.assign(new Error("服务端未确认工作流绑定，请升级或检查客户端适配器"), { code: "CONFIGURATION", retryable: false });
    }
    if (receiptOnly && name === "get_mcp_status" && args.requireReceiptReplay === true) {
      const status = envelope.data;
      if (status?.workspaceBinding !== workspaceBinding || status.requestBindingVerified !== true ||
          status.requestReceiptReplayVerified !== true || status.receiptReplayVersion !== WORKFLOW_RECEIPT_REPLAY_VERSION) {
        throw Object.assign(new Error("服务端未确认本次工作区绑定和只读回执模式"), { code: "CONFIGURATION", retryable: false });
      }
    }
    return envelope.data;
  }

  /** Use the returned pointer verbatim, including workflowKind/interviewId/versionId. */
  async readFull(pointer) {
    if (pointer.tool !== "read_record_section") throw new Error("不支持的完整正文入口");
    const { tool, ...identity } = pointer;
    return (await this.readContext(tool, identity)).value;
  }

  readContext(name, args = {}, preview = false, options = {}) { return readContext(this.call.bind(this), name, args, preview, options); }
  readAllPages(name, args = {}, options = {}) { return readAllPages(this.call.bind(this), name, args, options); }
  readArtifact(artifact, options = {}) { return readArtifact(this.call.bind(this), artifact, options); }
  recoverReceipt(receipt, options = {}) { return recoverReceipt(this.call.bind(this), receipt, options); }
  waitForJob(jobId, options = {}) { return waitForJob(this.call.bind(this), jobId, options); }
  uploadBytes(input, options = {}) { return uploadBytes(this.call.bind(this), input, options); }
  runWorkflow(plan, options) { return runWorkflow(this.call.bind(this), plan, options); }

  async close() { await this.client.close(); }
}
