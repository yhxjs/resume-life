#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mcpPresets, readMcpConfig, toolAccess } from "../src/mcp/config.mjs";
import { ARTIFACT_UNCOMMITTED, JOB_ARGUMENTS_REQUIRED, JOB_NOT_FOUND, JOB_RUNNING, operationResourceId } from "../src/mcp/job-policy.mjs";
import { openWorkflowStore } from "../examples/mcp/workflow-store.mjs";
import { runWorkflow, validateWorkflowPlan, workflowStepKey } from "../examples/mcp/workflow-runner.mjs";
import { introPreviewDependencies, pendingRead, practiceQuestionField, practiceSourceTools, selector, workflowToolDependencies } from "../src/mcp/workflow-permissions.mjs";
import { bindInputs, createReceipt, decodeWorkflowUpload, parseBindingReference, readWorkflowReceipt } from "../examples/mcp/helpers.mjs";
import { WORKFLOW_RECEIPT_MISSING } from "../src/mcp/workflow-binding.mjs";
import { readMcpEnvironment } from "../src/mcp/environment.mjs";
import { readMcpCachePolicy } from "../src/mcp/cache-config.mjs";
import { readMcpRepositoryRoots } from "../src/mcp/repository-config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const invalid = message => { throw Object.assign(new Error(message), { code: "INVALID_ARGUMENT" }); };
const missing = () => { throw Object.assign(new Error("工作流不存在"), { code: "NOT_FOUND" }); };
const help = `本地 MCP 持久工作流（只读取 JSON 计划，不执行脚本或模型）
node scripts/mcp-workflow.mjs run --plan plan.json --store ABSOLUTE_DB --data-dir ABSOLUTE_DIR [--preset readonly|preparation|collaboration|training|authoring] [--repo-root ABSOLUTE_DIR] [--pause-after STEP]
node scripts/mcp-workflow.mjs list --store ABSOLUTE_DB [--limit 1..100] [--cursor CURSOR]
node scripts/mcp-workflow.mjs show|status ID --store ABSOLUTE_DB [--include-data]
node scripts/mcp-workflow.mjs pause ID --store ABSOLUTE_DB
node scripts/mcp-workflow.mjs resume ID --store ABSOLUTE_DB [--retry] [--pause-after STEP]

run 默认只读；写入需显式选择既有权限预设。resume 只使用已保存的原计划、输入、连接和幂等键。
pause 是持久请求，在当前步骤完成后停止，当前后台任务不会被自动取消。
--pause-after 的审核点随日志保存，重试时继续生效。到达审核点后用 resume 继续。
starting 表示正在连接或握手，此时可查询和暂停；首次发现工作区前 binding 为 null。
needs_attention 默认不会重试；先 show 检查，--retry 只重试原请求，不刷新预览、修改输入或生成新键。
冲突需要修改输入时请核对已完成步骤，另建新 ID 的剩余步骤计划。
输出为 JSON；退出码 0=完成/暂停/查询，1=执行失败，2=参数无效，3=需要人工处理，4=已被占用。
日志包含私密输入与结果，请使用自己的本机日志路径；--include-data 会输出完整日志。`;

function parse(argv) {
  if (argv.length === 1 && ["--help", "help", "-h"].includes(argv[0])) return { command: "help" };
  const [command, ...rest] = argv;
  const flags = {
    run: ["--plan", "--store", "--data-dir", "--preset", "--repo-root", "--pause-after"],
    list: ["--store", "--limit", "--cursor"], show: ["--store", "--include-data"], status: ["--store", "--include-data"],
    pause: ["--store"], resume: ["--store", "--retry", "--pause-after"],
  };
  if (!Object.hasOwn(flags, command)) invalid("未知命令；使用 --help 查看用法");
  const options = {}, positional = [], roots = [];
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i];
    if (!item.startsWith("--")) { positional.push(item); continue; }
    if (!flags[command].includes(item)) invalid("未知或不适用的参数：" + item);
    if (Object.hasOwn(options, item) && item !== "--repo-root") invalid("参数重复：" + item);
    if (["--retry", "--include-data"].includes(item)) options[item] = true;
    else {
      const value = rest[++i];
      if (!value || value.startsWith("--") || value.includes("\0")) invalid("参数缺少有效值：" + item);
      options[item] = value;
      if (item === "--repo-root") roots.push(value);
    }
  }
  const needsId = ["show", "status", "pause", "resume"].includes(command);
  if (positional.length !== (needsId ? 1 : 0) || needsId && !/^[A-Za-z0-9._:-]{8,128}$/.test(positional[0])) invalid("工作流 ID 或位置参数无效");
  if (!options["--store"] || !path.isAbsolute(options["--store"])) invalid("--store 必须为绝对路径");
  if (options["--limit"] !== undefined && !/^(?:[1-9]\d?|100)$/.test(options["--limit"])) invalid("--limit 必须为 1 到 100 的整数");
  if (command === "run") {
    if (!options["--plan"]) invalid("缺少 --plan JSON 文件");
    if (!options["--data-dir"] || !path.isAbsolute(options["--data-dir"])) invalid("--data-dir 必须为绝对路径");
    if (!Object.hasOwn(mcpPresets, options["--preset"] ?? "readonly")) invalid("未知的权限预设");
    if (roots.some(value => !path.isAbsolute(value))) invalid("--repo-root 必须为绝对路径");
  }
  return { command, options, id: positional[0], roots };
}

function readPlan(filename) {
  if (!fs.lstatSync(filename).isFile()) invalid("计划必须是普通 JSON 文件，不能是目录、管道或符号链接");
  const fd = fs.openSync(filename, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) invalid("计划必须是 16 MiB 以内的普通 JSON 文件");
    // Bound the read even if another process grows the file after fstat.
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0, count;
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null))) length += count;
    if (length > stat.size) invalid("读取期间计划文件发生变化");
    let value;
    try { value = JSON.parse(bytes.subarray(0, length).toString("utf8").replace(/^\uFEFF/, "")); } catch { invalid("计划不是有效 JSON"); }
    return validateWorkflowPlan(value);
  } finally { fs.closeSync(fd); }
}

function allowedTools(connection, env) {
  const profile = mcpPresets[connection.preset];
  if (!profile) invalid("已保存的权限预设无效");
  const { allowlist } = readMcpConfig(env);
  return profile.tools.filter(tool => (allowlist === null || allowlist.has(tool)) && (!connection.allowedTools || connection.allowedTools.includes(tool)) &&
    (env.RESUME_LIFE_MCP_WRITE_ENABLED === undefined || env.RESUME_LIFE_MCP_WRITE_ENABLED === "true" || toolAccess[tool] === "read"));
}
function effectiveRepositoryRoots(saved, env) {
  if (!saved.length || env.RESUME_LIFE_MCP_REPO_ROOTS === undefined) return saved;
  const current = readMcpRepositoryRoots(env);
  return saved.filter(root => current.some(allowed => path.relative(allowed, root) === ""));
}

function assertSeparateStore(filename, dataDirectory) {
  // Resolve existing parents as well, including a data directory reached through
  // a junction, before either SQLite file is created.
  const canonical = target => {
    const absolute = path.resolve(target);
    try { return fs.realpathSync(absolute); }
    catch (error) {
      if (error.code !== "ENOENT" || path.dirname(absolute) === absolute) throw error;
      return path.join(canonical(path.dirname(absolute)), path.basename(absolute));
    }
  };
  const storePath = canonical(filename);
  const databasePath = path.join(canonical(dataDirectory), "resume-life.db");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const protectedPath = canonical(databasePath + suffix);
    let sameFile = !path.relative(protectedPath, storePath);
    if (!sameFile && fs.existsSync(protectedPath) && fs.existsSync(storePath)) {
      const protectedStat = fs.statSync(protectedPath, { bigint: true }), storeStat = fs.statSync(storePath, { bigint: true });
      sameFile = protectedStat.dev === storeStat.dev && protectedStat.ino === storeStat.ino;
    }
    if (sameFile) invalid("--store 不能指向业务数据库或其 SQLite 配套文件");
  }
}

const pendingArgument = value => typeof value === "symbol" ||
  value !== null && typeof value === "object" && Object.values(value).some(pendingArgument);
const hasBinding = value => typeof value === "string" ? value.startsWith("$")
  : value !== null && typeof value === "object" && Object.values(value).some(hasBinding);

function knownBindingIssue(issue, value) {
  for (const key of issue.path) {
    if (typeof value === "symbol") return false;
    value = value?.[key];
  }
  if (typeof value === "symbol") return false;
  if (issue.code === "invalid_type") return true;
  // Some published string bounds apply after server-side trim, which JSON Schema cannot represent.
  if (issue.code === "too_big" && typeof value === "string" && value.trim().length <= issue.maximum) return false;
  // A union can still succeed if any branch only failed on pending results.
  if (issue.code === "invalid_union" && issue.errors.length) {
    return issue.errors.every(branch => branch.some(child => knownBindingIssue(child, value)));
  }
  return !pendingArgument(value);
}

async function workflowArgumentValidator(client) {
  const { fromJSONSchema } = await import("zod");
  const schemas = new Map(), validators = new Map();
  let cursor;
  do {
    const page = await client.client.listTools(cursor ? { cursor } : {});
    for (const tool of page.tools) schemas.set(tool.name, tool.inputSchema);
    cursor = page.nextCursor;
  } while (cursor);
  return (step, resolved, checkpoint) => {
    if (typeof resolved === "symbol") return;
    if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) invalid(`步骤 ${step.id} 的绑定参数必须为对象`);
    const whole = typeof step.arguments === "string";
    const bound = field => whole || Object.hasOwn(step.arguments, field) && hasBinding(step.arguments[field]);
    const input = { ...resolved };
    const mayOmit = field => !whole && typeof step.arguments[field] !== "string" && Array.isArray(step.optionalInputs) &&
      step.optionalInputs.includes(field) && pendingArgument(input[field]);
    const tool = step.kind === "upload" ? "begin_mcp_upload" : step.tool;
    // Mirror the runner's generated IDs and its paging wrappers before checking the wire arguments.
    if (step.kind === "write" && tool === "submit_review") input.requestId ??= pendingRead;
    else if (["write", "job", "upload"].includes(step.kind)) input.idempotencyKey ??= pendingRead;
    if (step.kind === "context") input.offset = 0;
    if (step.kind === "preview" && tool === "preview_intro_edit") delete input.cursor;
    else if (step.kind === "preview" && typeof input.page !== "symbol") input.page = { ...input.page, offset: 0 };
    if (step.kind === "upload") {
      // Pending uploads store the hash in the checkpoint and rehydrate bytes in the runner.
      if (checkpoint?.base64Hash === undefined && (bound("base64") || bound("purpose")) &&
          typeof input.base64 !== "symbol" && !mayOmit("base64")) {
        decodeWorkflowUpload(input.base64, input.purpose);
      }
      for (const field of Object.keys(input)) if (!["purpose", "filename", "idempotencyKey"].includes(field)) delete input[field];
      input.sha256 = input.byteLength = pendingRead;
    }
    const root = schemas.get(tool);
    if (!root) throw Object.assign(new Error(`工具目录未公布步骤 ${step.id} 的工具 ${tool}`), { code: "FORBIDDEN" });
    if (!validators.has(tool)) validators.set(tool, fromJSONSchema(root));
    const checked = validators.get(tool).safeParse(input);
    if (checked.success) return;
    for (const issue of checked.error.issues) {
      if (!issue.path.length && issue.code === "unrecognized_keys") {
        const field = issue.keys.find(bound);
        if (field) invalid(`步骤 ${step.id} 的参数字段 ${field} 无效`);
      } else if (bound(issue.path[0]) && !mayOmit(issue.path[0]) && knownBindingIssue(issue, input)) {
        invalid(`步骤 ${step.id} 的参数 ${issue.path.join(".") || tool} 无效`);
      }
    }
  };
}

function checkPermissions(plan, connection, env, repositoryRoots, checkpoints = {}, recoveringWrite, validateBinding) {
  const allowed = new Set(allowedTools(connection, env));
  if (!allowed.has("get_mcp_status")) throw Object.assign(new Error("工具白名单不允许读取工作区绑定"), { code: "FORBIDDEN" });
  const results = Object.fromEntries(Object.entries(checkpoints)
    .filter(([, checkpoint]) => checkpoint.status === "succeeded").map(([id, checkpoint]) => [id, checkpoint.result]));
  const variables = { input: plan.variables ?? {}, steps: results };
  const captureKeys = new Set(), pendingCaptures = new Map(), jobReads = new Map(), artifactIds = new Map();
  const pendingJobs = new Set(), replayableJobs = new Set(), pendingArtifacts = new Set();
  const practiceQuestions = new Map(), proposalKeys = new Set();
  let pendingPracticeCreation = false;
  let checkedRepositoryRoots = false;
  // beforeStep rechecks the entire plan with each completed result. Only
  // bindings resolved before the next side effect can defer a source check.
  const initialReads = new Set();
  for (const step of plan.steps) {
    if (Object.hasOwn(results, step.id)) continue;
    if (!["read", "context", "preview"].includes(step.kind)) break;
    initialReads.add(step.id);
  }
  const unknown = Symbol("pending step result");
  const omitted = Symbol("omitted optional input");
  const resolve = (value, optional, step) => {
    if (typeof value === "string" && value.startsWith("$")) {
      const [root, stepId, container, field, ...rest] = parseBindingReference(value);
      if (root === "steps") {
        if (stepId === undefined) {
          return Object.fromEntries(plan.steps.slice(0, plan.steps.indexOf(step)).map(({ id }) =>
            [id, Object.hasOwn(results, id) ? results[id] : initialReads.has(id) ? pendingRead : unknown]));
        }
        if (!Object.hasOwn(results, stepId)) return initialReads.has(stepId) ? pendingRead : unknown;
        // Older draft previews store pointers until the runner reads their details.
        if (container === "value" && rest.length && ["titleBefore", "modules", "changes"].includes(field) &&
            results[stepId]?.value?.representation === "references" && checkpoints[stepId].arguments?.detail === undefined &&
            plan.steps.some(step => step.id === stepId && step.kind === "preview" && step.tool === "preview_resume_draft_edit")) return pendingRead;
      }
      const bound = bindInputs({ result: value }, variables, optional ? ["result"] : []);
      return Object.hasOwn(bound, "result") ? bound.result : omitted;
    }
    if (Array.isArray(value)) {
      const bound = value.map(child => resolve(child, optional, step));
      if (bound.includes(omitted)) return omitted;
      return optional && bound.includes(pendingRead) ? pendingRead : bound;
    }
    if (value && typeof value === "object") {
      const entries = Object.entries(value).map(([key, child]) => [key, resolve(child, optional, step)]);
      if (entries.some(([, bound]) => bound === omitted)) return omitted;
      return optional && entries.some(([, bound]) => bound === pendingRead) ? pendingRead : Object.fromEntries(entries);
    }
    return value;
  };
  const resolveArguments = step => {
    if (typeof step.arguments === "string") return resolve(step.arguments, false, step);
    const optionalInputs = Array.isArray(step.optionalInputs) ? step.optionalInputs : [];
    return Object.fromEntries(Object.entries(step.arguments ?? {}).flatMap(([key, value]) => {
      const bound = resolve(value, optionalInputs.includes(key), step);
      return bound === omitted ? [] : [[key, bound]];
    }));
  };
  const assertAllowed = (step, required) => {
    const missing = required.filter(tool => !allowed.has(tool));
    if (missing.length) throw Object.assign(new Error(`权限预设或白名单不允许步骤 ${step.id}，缺少 ${[...new Set(missing)].join(",")}；不会自动扩大权限`), { code: "FORBIDDEN" });
  };
  if (recoveringWrite) {
    const step = plan.steps.find(candidate => candidate.id === recoveringWrite);
    // Recover the first committed receipt before inspecting later sources. The
    // server still checks this tool's grants and the original receipt arguments.
    assertAllowed(step, [step.tool]);
    return { captureKeys, jobReads, artifactIds, practiceQuestions, proposalKeys };
  }
  for (const [stepIndex, step] of plan.steps.entries()) {
    const checkpoint = Object.hasOwn(checkpoints, step.id) ? checkpoints[step.id] : undefined;
    if (checkpoint?.status === "succeeded") continue;
    const pollOnly = step.kind === "job" && /^[a-f0-9]{64}$/.test(checkpoint?.jobId ?? "");
    const required = step.kind === "upload" ? ["begin_mcp_upload", "get_mcp_upload", "append_mcp_upload", "complete_mcp_upload"]
      : step.kind === "job" ? ["get_mcp_job", "get_mcp_job_result", ...(pollOnly ? [] : [step.tool, "start_mcp_job"])] : [step.tool];
    const resolvedArguments = checkpoint?.arguments ?? resolveArguments(step);
    const unresolvedArguments = resolvedArguments === unknown;
    const args = unresolvedArguments ? {} : resolvedArguments;
    // Legacy plans may bind the entire argument object to a preceding result.
    // Their fixed and potential source grants still apply before earlier writes.
    const tool = step.kind === "upload" ? undefined : step.tool;
    if (validateBinding && !pollOnly && hasBinding(step.arguments)) validateBinding(step, resolvedArguments, checkpoint);
    if (step.kind === "job" || step.kind === "write" && ["export_resume", "export_portfolio"].includes(tool)) {
      const key = unresolvedArguments ? unknown : selector(args, "idempotencyKey") ?? workflowStepKey(plan.id, step.id);
      // An unresolved key is narrowed when its binding becomes available beforeStep.
      let resourceId;
      if (pollOnly) resourceId = checkpoint.jobId;
      else if (key === unknown || key === pendingRead) resourceId = unknown;
      else if (typeof key === "string" && /^[A-Za-z0-9._:-]{8,128}$/.test(key)) resourceId = operationResourceId(tool, key);
      if (step.kind === "job") {
        if (!pollOnly) pendingJobs.add(resourceId);
        replayableJobs.add(resourceId);
      }
      if (["export_resume", "export_portfolio"].includes(tool)) pendingArtifacts.add(resourceId);
    }
    if (step.kind === "write" && ["create_practice_session", "save_generated_practice"].includes(tool)) pendingPracticeCreation = true;
    // A later consumer can refer to a capture that this run has not produced yet.
    if (tool === "capture_project_repository") pendingCaptures.set(args.idempotencyKey ?? workflowStepKey(plan.id, step.id), {
      stepId: step.id, root: connection.repositoryRoots?.[args.repositoryIndex],
    });
    if (!pollOnly && tool === "capture_project_repository") {
      const savedRoots = connection.repositoryRoots ?? [];
      const index = unresolvedArguments ? unknown : selector(args, "repositoryIndex");
      // Pending result references can select a root at runtime only if the original index mapping is intact.
      const sameRoot = index === pendingRead || (index === unknown
        ? repositoryRoots.length === savedRoots.length
        : Number.isInteger(index) && repositoryRoots[index] && repositoryRoots[index] === savedRoots[index]);
      if (!repositoryRoots.length || !sameRoot) {
        throw Object.assign(new Error(`步骤 ${step.id} 的仓库目录授权或索引已变化，请核对原采集目标`), { code: "FORBIDDEN" });
      }
    }
    let artifactCreator;
    const artifactReference = step.arguments?.artifactId;
    if (tool === "read_export_artifact" && typeof artifactReference === "string" && artifactReference.startsWith("$steps.")) {
      const [root, sourceId, field, ...rest] = parseBindingReference(artifactReference);
      const source = plan.steps.find(candidate => candidate.id === sourceId);
      if (root === "steps" && field === "artifactId" && !rest.length && ["job", "write"].includes(source?.kind)) artifactCreator = source.tool;
    }
    let fileImportKind;
    const proposalReference = step.arguments?.proposalKey;
    if (tool === "preview_file_import" && typeof proposalReference === "string" && proposalReference.startsWith("$steps.")) {
      const [, sourceId, field, ...rest] = parseBindingReference(proposalReference);
      const source = plan.steps.find(candidate => candidate.id === sourceId);
      if (field === "proposalKey" && !rest.length && source?.tool === "submit_file_import" && source.kind === "write") {
        const sourceCheckpoint = Object.hasOwn(checkpoints, sourceId) ? checkpoints[sourceId] : undefined;
        const sourceArgs = sourceCheckpoint?.arguments ?? resolveArguments(source);
        fileImportKind = selector(sourceArgs, "source", "target", "kind");
      }
    }
    if (tool === "preview_file_import" && fileImportKind === undefined && typeof args.proposalKey === "string") {
      const kinds = [];
      for (const source of plan.steps.slice(0, stepIndex)) {
        if (source.kind !== "write" || source.tool !== "submit_file_import") continue;
        const checkpoint = Object.hasOwn(checkpoints, source.id) ? checkpoints[source.id] : undefined;
        const sourceArgs = checkpoint?.arguments ?? resolveArguments(source);
        const key = sourceArgs === unknown ? unknown : selector(sourceArgs, "idempotencyKey") ?? workflowStepKey(plan.id, source.id);
        if (key === pendingRead || key === unknown) kinds.push(key);
        else if (key === args.proposalKey) kinds.push(selector(sourceArgs, "source", "target", "kind"));
      }
      // A read-bound key may still identify this proposal. Known material
      // candidates retain their grants even while other keys are pending.
      if (!kinds.length) {
        // No earlier submit can create this key. Ask the server to authorize
        // the existing proposal against its persisted target before any write.
        proposalKeys.add(args.proposalKey);
        fileImportKind = pendingRead;
      } else if (kinds.every(kind => kind === "resume" || kind === pendingRead)) {
        fileImportKind = kinds.includes(pendingRead) ? pendingRead : "resume";
      }
    }
    if (tool === "preview_file_import" && fileImportKind === undefined && selector(args, "proposalKey") === pendingRead) fileImportKind = pendingRead;
    const questionField = practiceQuestionField(tool, args);
    const questionId = questionField && selector(args, questionField);
    const knownQuestion = Number.isSafeInteger(questionId) && questionId > 0;
    required.push(...workflowToolDependencies(tool, unresolvedArguments ? undefined : args, artifactCreator, fileImportKind, knownQuestion || questionId === pendingRead));
    if (knownQuestion && !practiceQuestions.has(questionId) && !practiceSourceTools.every(tool => allowed.has(tool))) {
      // Only a producer before the earliest pending consumer can supply a missing question.
      practiceQuestions.set(questionId, pendingPracticeCreation);
    }
    if (step.kind === "preview" && tool === "preview_intro_edit") required.push(...introPreviewDependencies);
    // The CLI's saved presets never enable server models, including vision OCR.
    const ocrMode = unresolvedArguments ? unknown : selector(args, "ocrMode");
    if (!pollOnly && tool === "extract_uploaded_file" && ocrMode !== pendingRead && ocrMode !== undefined && !["off", "local"].includes(ocrMode)) throw Object.assign(new Error(`步骤 ${step.id} 需要明确的 off/local OCR 模式；CLI 不启用服务端模型`), { code: "FORBIDDEN" });
    assertAllowed(step, required);
    if (["get_mcp_job", "get_mcp_job_result"].includes(tool) && typeof args.jobId === "string") {
      const key = `${tool}:${args.jobId}`;
      if (!jobReads.has(key)) jobReads.set(key, { tool, jobId: args.jobId,
        mayStart: pendingJobs.has(args.jobId) || pendingJobs.has(unknown),
        mayReplay: replayableJobs.has(args.jobId) || replayableJobs.has(unknown) });
    }
    if (tool === "read_export_artifact" && typeof args.artifactId === "string" && !artifactIds.has(args.artifactId)) {
      artifactIds.set(args.artifactId, pendingArtifacts.has(args.artifactId) || pendingArtifacts.has(unknown));
    }
    if (!pollOnly && !["get_mcp_job", "get_mcp_job_result"].includes(tool) && required.includes("get_repository_capture")) {
      if (!repositoryRoots.length) throw Object.assign(new Error(`步骤 ${step.id} 的采集来源已没有允许的仓库目录，请核对原采集目标`), { code: "FORBIDDEN" });
      const fields = tool === "get_repository_capture" ? ["idempotencyKey"]
        : ["captureKey", "baseCaptureKey", "nextCaptureKey", "baselineCaptureKey"];
      for (const field of fields) {
        const key = unresolvedArguments ? unknown : args[field];
        let source = pendingCaptures.get(key);
        const reference = step.arguments?.[field];
        if (key === unknown && typeof reference === "string" && reference.startsWith("$steps.")) {
          const [, sourceId] = parseBindingReference(reference);
          source = [...pendingCaptures.values()].find(capture => capture.stepId === sourceId);
        }
        if (source?.root && !repositoryRoots.includes(source.root)) {
          throw Object.assign(new Error(`步骤 ${step.id} 的采集来源目录授权已撤销，请核对原采集目标`), { code: "FORBIDDEN" });
        }
        if (key === unknown && !source && repositoryRoots.length !== (connection.repositoryRoots ?? []).length) {
          throw Object.assign(new Error(`步骤 ${step.id} 的采集来源尚未确定且目录授权已变化，请核对原采集目标`), { code: "FORBIDDEN" });
        }
        if (typeof key === "string" && !source) captureKeys.add(key);
      }
    }
    // Polling a job reads its committed descriptor without reopening the repository.
    if (!checkedRepositoryRoots && !pollOnly && !["get_mcp_job", "get_mcp_job_result"].includes(tool) && required.includes("get_repository_catalog")) {
      try {
        for (const root of repositoryRoots) {
          if (!fs.statSync(root).isDirectory()) throw new Error("ENOTDIR");
          fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
        }
      } catch {
        throw Object.assign(new Error(`步骤 ${step.id} 的仓库目录不存在或不可访问，请核对仓库目录配置`), { code: "CONFIGURATION" });
      }
      checkedRepositoryRoots = true;
    }
  }
  return { captureKeys, jobReads, artifactIds, practiceQuestions, proposalKeys };
}

export function describeWorkflow(state, includeData = false) {
  const { journal, active, pauseRequested, revision } = state;
  const steps = journal.plan.steps.map(step => {
    const checkpoint = Object.hasOwn(journal.steps, step.id) ? journal.steps[step.id] : undefined;
    return { id: step.id, kind: step.kind, tool: step.tool ?? "upload", status: checkpoint?.status ?? "not_started",
      ...(checkpoint?.error ? { error: checkpoint.error } : {}), ...(checkpoint?.terminal ? { terminal: true } : {}),
      ...(checkpoint?.jobId ? { jobId: checkpoint.jobId } : {}) };
  });
  const interrupted = !active && ["starting", "running"].includes(journal.status);
  return { id: journal.id, status: interrupted ? "interrupted" : journal.status, active, pauseRequested, revision,
    ...(journal.pauseAfterSteps?.length && { pauseAfterSteps: journal.pauseAfterSteps }),
    updatedAt: journal.updatedAt, binding: journal.binding, connection: journal.connection ?? null,
    reason: journal.error ?? (interrupted ? { code: "INTERRUPTED", message: "执行进程已退出；resume 使用原参数和回执恢复，不重放已完成步骤" } : null),
    steps, pendingSteps: steps.filter(step => step.status !== "succeeded"),
    ...(includeData ? { journal } : {}) };
}

export async function main(argv = process.argv.slice(2)) {
  let store, client, id;
  try {
    const parsed = parse(argv);
    if (parsed.command === "help") { process.stdout.write(help + "\n"); return 0; }
    const { command, options, roots } = parsed;
    id = parsed.id;
    let plan, connection, repositoryRoots, sourceChecks, recoveringWrite;
    const env = ["run", "resume"].includes(command) ? readMcpEnvironment(root) : undefined;
    const cachePolicy = env && readMcpCachePolicy(env);
    if (command === "run") {
      plan = readPlan(options["--plan"]); id = plan.id;
      const requestedRoots = [...new Set(roots.map(value => path.resolve(value)))];
      connection = { dataDirectory: path.resolve(options["--data-dir"]), preset: options["--preset"] ?? "readonly",
        repositoryRoots: readMcpRepositoryRoots({ RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify(requestedRoots) }), cwd: root };
      repositoryRoots = effectiveRepositoryRoots(connection.repositoryRoots, env);
      if (repositoryRoots.length !== connection.repositoryRoots.length) throw Object.assign(new Error("--repo-root 包含当前仓库白名单未授权的目录"), { code: "FORBIDDEN" });
      connection.allowedTools = allowedTools(connection, env);
      assertSeparateStore(options["--store"], connection.dataDirectory);
      sourceChecks = checkPermissions(plan, connection, env, repositoryRoots);
    } else if (!fs.existsSync(options["--store"])) missing();
    if (["resume", "pause"].includes(command)) {
      const snapshotStore = openWorkflowStore(options["--store"], { readOnly: true, create: false });
      try {
        const dataDirectory = snapshotStore.get(id)?.journal.connection?.dataDirectory;
        if (dataDirectory !== undefined) assertSeparateStore(options["--store"], dataDirectory);
      } finally { snapshotStore.close(); }
    }
    store = openWorkflowStore(options["--store"], { readOnly: ["list", "show", "status"].includes(command), create: command === "run" });
    if (command === "list") {
      const page = store.listPage({ limit: Number(options["--limit"] ?? 50), cursor: options["--cursor"] });
      process.stdout.write(JSON.stringify({ ok: true, workflows: page.items.map(item => describeWorkflow(item)), nextCursor: page.nextCursor }) + "\n"); return 0;
    }
    const existing = store.get(id);
    if (command !== "run" && !existing) missing();
    if (["show", "status", "pause"].includes(command)) {
      const state = command === "pause" ? store.requestPause(id) : existing;
      process.stdout.write(JSON.stringify({ ok: true, workflow: describeWorkflow(state, options["--include-data"] === true) }) + "\n"); return 0;
    }
    if (command === "run" && existing) throw Object.assign(new Error("工作流 ID 已存在；使用 show 或 resume"), { code: "CONFLICT" });
    if (command === "resume") {
      plan = validateWorkflowPlan(existing.journal.plan, { persistedFingerprint: existing.journal.fingerprint }); connection = existing.journal.connection;
      if (!connection) invalid("旧示例日志没有 CLI 连接配置，请使用原示例 API 恢复；CLI 不推测数据目录或权限");
      assertSeparateStore(options["--store"], connection.dataDirectory);
      repositoryRoots = effectiveRepositoryRoots(connection.repositoryRoots ?? [], env);
      const firstPending = plan.steps.find(step => !Object.hasOwn(existing.journal.steps, step.id) || existing.journal.steps[step.id].status !== "succeeded");
      const checkpoint = firstPending && Object.hasOwn(existing.journal.steps, firstPending.id) ? existing.journal.steps[firstPending.id] : undefined;
      if (firstPending?.kind === "write" && checkpoint?.status === "pending" && checkpoint.arguments) {
        createReceipt(firstPending.tool, checkpoint.arguments);
        recoveringWrite = firstPending.id;
      }
      if (existing.active) throw Object.assign(new Error("此工作流正在其他进程执行"), { code: "BUSY", ownershipConflict: true });
      if (existing.journal.status === "needs_attention" && !options["--retry"]) throw Object.assign(new Error("先 show 检查原因和待处理步骤；确认后使用 resume --retry 重试原请求，输入需要修改时建立新流程"), { code: "NEEDS_ATTENTION" });
      // The first durable request may already have committed. Probe its receipt
      // without allowing a new write before requiring a now-expired source cache.
      sourceChecks = checkPermissions(plan, connection, env, repositoryRoots, existing.journal.steps, recoveringWrite);
    }
    if (options["--pause-after"] && !plan.steps.some(step => step.id === options["--pause-after"])) invalid("暂停步骤不存在");
    // Signals can arrive before the first journal exists or before resume clears an old pause.
    let pausePending = false;
    const requestPause = () => { pausePending = true; };
    process.on("SIGINT", requestPause); process.on("SIGTERM", requestPause);
    try {
      // This connection has fixed grants and a confirmed workspace binding.
      // New keys are checked as results reveal them, and actual reads still
      // validate their source and expiry. Resume creates fresh probe sets.
      const checkedJobs = new Set(), checkedCaptures = new Set(), checkedArtifacts = new Set();
      let argumentValidator;
      const checksBeforeWrite = async journal => {
        const usesBindings = plan.steps.some(step => journal.steps[step.id]?.status !== "succeeded" && hasBinding(step.arguments));
        if (usesBindings && !argumentValidator) argumentValidator = await workflowArgumentValidator(client);
        return checkPermissions(plan, connection, env, repositoryRoots, journal.steps, undefined, argumentValidator);
      };
      const checkedQuestions = new Set(), checkedProposals = new Set();
      const verifySources = async (checks, options) => {
        for (const proposalKey of checks.proposalKeys) {
          if (checkedProposals.has(proposalKey)) continue;
          await call("preview_file_import", { proposalKey, length: 1 }, options);
          checkedProposals.add(proposalKey);
        }
        for (const [questionId, mayBeCreated] of checks.practiceQuestions) {
          if (checkedQuestions.has(questionId)) continue;
          try {
            await call("get_practice_answer_context", { questionId }, options);
          } catch (error) {
            if (error?.code === "NOT_FOUND" && mayBeCreated) continue;
            throw error;
          }
          checkedQuestions.add(questionId);
        }
        for (const idempotencyKey of checks.captureKeys) {
          if (checkedCaptures.has(idempotencyKey)) continue;
          await call("get_repository_capture", { idempotencyKey, length: 1 }, options);
          checkedCaptures.add(idempotencyKey);
        }
        for (const [key, { tool, jobId, mayStart, mayReplay }] of checks.jobReads) {
          if (checkedJobs.has(key)) continue;
          try {
            await call(tool, { jobId, ...(tool === "get_mcp_job_result" ? { length: 1 } : {}) }, options);
            checkedJobs.add(key);
          } catch (error) {
            if (tool === "get_mcp_job_result" && error?.code === "BUSY" && error.message === JOB_RUNNING) continue;
            if (error?.code === "NOT_FOUND" && ((mayStart && error.message === JOB_NOT_FOUND) ||
                (mayReplay && error.message === JOB_ARGUMENTS_REQUIRED))) continue;
            throw error;
          }
        }
        for (const [artifactId, mayExport] of checks.artifactIds) {
          if (checkedArtifacts.has(artifactId)) continue;
          try {
            await call("read_export_artifact", { artifactId, length: 1 }, options);
            checkedArtifacts.add(artifactId);
          } catch (error) {
            if (mayExport && error?.code === "NOT_FOUND" && error.message === ARTIFACT_UNCOMMITTED) continue;
            throw error;
          }
        }
      };
      // Connecting on the first handshake lets runWorkflow claim its pause token before any asynchronous startup.
      const call = async (name, args, options) => {
        try {
          if (!client) {
            const { ResumeLifeClient } = await import("../examples/mcp/client.mjs");
            const { openWorkflowTransport } = await import("./mcp-workflow-transport.mjs");
            // The launcher belongs to this installation, even when the journal predates a move.
            client = await ResumeLifeClient.connect({ ...connection, cwd: root, repositoryRoots, allowedTools: allowedTools(connection, env),
              createTransport: openWorkflowTransport,
              timeoutMs: readMcpConfig(env).timeoutMs, cachePolicy,
              ocrDataDirectory: env.RESUME_LIFE_OCR_DATA_DIR, playwrightBrowsersPath: env.PLAYWRIGHT_BROWSERS_PATH });
          }
          if (recoveringWrite && name === plan.steps.find(step => step.id === recoveringWrite)?.tool) {
            try { return await readWorkflowReceipt(client.call.bind(client), name, args, options?.workspaceBinding); }
            catch (error) {
              if (error?.code !== "NOT_FOUND" || error.message !== WORKFLOW_RECEIPT_MISSING) throw error;
            }
            const checks = await checksBeforeWrite(store.get(id).journal);
            await verifySources(checks, { workspaceBinding: options?.workspaceBinding });
            recoveringWrite = undefined;
          }
          const result = await client.call(name, args, options);
          // Verify stored snapshot roots under the confirmed workspace binding before
          // the runner dispatches any business step. One character is enough to
          // exercise the server's current source authorization without loading code.
          if (name === "get_mcp_status" && args?.requireWorkspaceBinding && !args.requireReceiptReplay && result.requestBindingVerified === true && result.workspaceBinding === options?.workspaceBinding) {
            await verifySources(sourceChecks, options);
            sourceChecks.captureKeys.clear();
            sourceChecks.jobReads.clear();
            sourceChecks.artifactIds.clear();
            sourceChecks.practiceQuestions.clear();
            sourceChecks.proposalKeys.clear();
          }
          return result;
        } catch (error) {
          if (typeof error?.code === "string") throw error;
          throw Object.assign(new Error(error?.message ?? "MCP 传输失败", { cause: error }), { code: "TRANSPORT" });
        }
      };
      await runWorkflow(call, plan, { store, connection, newOnly: command === "run", resume: command === "resume",
        requireExplicitRetry: true, retryAttention: options["--retry"] === true, pauseAfter: options["--pause-after"],
        beforeStep: async (journal, step) => {
          if (step.id === recoveringWrite) return;
          // Earlier results can reveal an existing capture key in any argument
          // shape. Validate it before allowing the next business step to write.
          const checks = ["write", "job", "upload"].includes(step.kind) ? await checksBeforeWrite(journal)
            : checkPermissions(plan, connection, env, repositoryRoots, journal.steps);
          await verifySources(checks, { workspaceBinding: journal.binding });
          recoveringWrite = undefined;
        },
        onCheckpoint: () => { if (pausePending) { store.requestPause(id); pausePending = false; } } });
    } finally { process.off("SIGINT", requestPause); process.off("SIGTERM", requestPause); }
    process.stdout.write(JSON.stringify({ ok: true, workflow: describeWorkflow(store.get(id)) }) + "\n");
    return 0;
  } catch (error) {
    const state = store && id ? store.get(id) : null;
    const code = error.code ?? "INVALID_ARGUMENT";
    process.stdout.write(JSON.stringify({ ok: false, error: { code, message: String(error.message ?? error).slice(0, 2000) }, ...(state ? { workflow: describeWorkflow(state) } : {}) }) + "\n");
    return code === "BUSY" && error.ownershipConflict === true ? 4 : state?.journal.status === "needs_attention" || ["NEEDS_ATTENTION", "CONFLICT"].includes(code) ? 3 : code === "INVALID_ARGUMENT" ? 2 : 1;
  } finally { try { await client?.close(); } finally { store?.close(); } }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
