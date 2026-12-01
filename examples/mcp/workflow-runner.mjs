import { createHash, randomUUID } from "node:crypto";
import { bindInputs, createReceipt, decodeWorkflowUpload, parseBindingReference, readContext, readWorkflowReceipt, recoverReceipt, uploadBytes, waitForJob } from "./helpers.mjs";
import { toolAccess } from "../../src/mcp/config.mjs";
import { operationResourceId } from "../../src/mcp/job-policy.mjs";
import { WORKFLOW_BINDING_VERSION, WORKFLOW_RECEIPT_MISSING, WORKFLOW_RECEIPT_REPLAY_VERSION, WORKFLOW_WRITE_TOOLS } from "../../src/mcp/workflow-binding.mjs";
import { readResumeDraftPreview } from "./resume-preview.mjs";
import { MAX_WORKFLOW_CHECKPOINT_BYTES } from "./workflow-store.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const failure = (code, message) => Object.assign(new Error(message), { code, retryable: false });
const errorDetails = error => ({ code: typeof error?.code === "string" ? error.code.slice(0, 128) : "TRANSPORT", message: String(error?.message ?? "工作流执行失败").slice(0, 2000), requestId: typeof error?.requestId === "string" ? error.requestId.slice(0, 128) : null });
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const workflowStepKey = (workflowId, stepId) => hash([workflowId, stepId]);

function requiresPreviewDetails(value, stepId) {
  if (typeof value === "string" && value.startsWith("$")) {
    const [root, referencedStep, ...fields] = parseBindingReference(value);
    if (root !== "steps" || referencedStep !== undefined && referencedStep !== stepId) return false;
    return referencedStep === undefined || fields.length === 0 ||
      fields[0] === "value" && (fields.length === 1 || ["titleBefore", "modules", "changes"].includes(fields[1]));
  }
  return value !== null && typeof value === "object" && Object.values(value).some(child => requiresPreviewDetails(child, stepId));
}

async function confirmWorkspaceBinding(boundCall, binding) {
  let current;
  try { current = await boundCall("get_mcp_status", { requireWorkspaceBinding: true }); }
  catch (error) {
    if (error?.code === "INVALID_ARGUMENT") throw Object.assign(failure("CONFIGURATION", "服务器不支持工作流绑定确认，请升级 MCP"), { requestId: error.requestId });
    throw error;
  }
  if (current?.workspaceBinding !== binding) throw failure("CONFLICT", "数据库实例或恢复世代已变化；请回到原实例核对已提交请求");
  if (current.requestBindingVerified !== true) throw failure("CONFIGURATION", "服务器未确认本次工作流绑定；请检查适配器是否传递参数和工作区绑定");
}

export { WORKFLOW_WRITE_TOOLS };

export function validateWorkflowPlan(plan, { persistedFingerprint } = {}) {
  if (!record(plan) || typeof plan.id !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(plan.id) || !Array.isArray(plan.steps) || !plan.steps.length || plan.steps.length > 100) throw failure("INVALID_ARGUMENT", "工作流计划无效");
  const frozen = JSON.parse(JSON.stringify(plan));
  const persisted = persistedFingerprint === hash(frozen);
  const bytes = Buffer.byteLength(JSON.stringify(frozen));
  // Earlier runners accepted plans up to the store's 32 MiB checkpoint limit.
  // Only the exact plan already present in a durable journal may use that budget.
  if (bytes > 16 * 1024 * 1024 && (bytes > 32 * 1024 * 1024 || !persisted)) throw failure("INVALID_ARGUMENT", "工作流计划超过 16 MiB");
  const inspect = (value, depth = 0) => {
    if (depth > 30) throw failure("INVALID_ARGUMENT", "工作流参数嵌套过深");
    if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) throw failure("INVALID_ARGUMENT", "工作流参数字段无效");
      inspect(child, depth + 1);
    }
  };
  // Earlier journals accepted any JSON input and retained caller annotations.
  // Inspect only executable arguments and selected inputs when resuming them.
  if (!persisted) inspect(frozen);
  if (!persisted && (Object.keys(frozen).some(key => !["id", "variables", "steps"].includes(key)) || frozen.variables !== undefined && !record(frozen.variables))) throw failure("INVALID_ARGUMENT", "工作流计划字段无效");
  const ids = new Set();
  const validateReferences = (value, optional = false) => {
    if (typeof value === "string" && value.startsWith("$")) {
      const [root, stepId] = parseBindingReference(value);
      if (root === "input") {
        const bound = bindInputs({ value }, { input: frozen.variables ?? {} }, optional ? ["value"] : []);
        if (persisted) inspect(bound.value);
      }
      else if (root !== "steps" || stepId !== undefined && !ids.has(stepId)) throw failure("INVALID_ARGUMENT", "工作流变量必须引用输入或已完成的前序步骤：" + value);
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) validateReferences(child, optional);
    }
  };
  for (const step of frozen.steps) {
    if (!record(step)) throw failure("INVALID_ARGUMENT", "步骤参数无效");
    if (persisted) inspect(step.arguments);
    const legacyArguments = persisted && (step.arguments === null || typeof step.arguments === "string" && step.arguments.startsWith("$"));
    if (!persisted && Object.keys(step).some(key => !["id", "kind", "tool", "arguments", "optionalInputs"].includes(key)) || step.arguments !== undefined && !record(step.arguments) && !legacyArguments) throw failure("INVALID_ARGUMENT", "步骤参数无效");
    if (!persisted && step.optionalInputs !== undefined && (!Array.isArray(step.optionalInputs) ||
      step.optionalInputs.some(key => typeof key !== "string" || !Object.hasOwn(step.arguments ?? {}, key)) ||
      new Set(step.optionalInputs).size !== step.optionalInputs.length)) throw failure("INVALID_ARGUMENT", "可选参数必须列出互不重复的顶层参数名");
    const optionalInputs = Array.isArray(step.optionalInputs) ? step.optionalInputs : [];
    if (typeof step.id !== "string" || !/^[A-Za-z_]\w{0,63}$/.test(step.id) || ["__proto__", "prototype", "constructor"].includes(step.id) || ids.has(step.id)) throw failure("INVALID_ARGUMENT", "步骤 ID 无效或重复");
    if (!["read", "context", "preview", "write", "job", "upload"].includes(step.kind)) throw new Error("步骤类型无效");
    if (step.kind !== "upload" && typeof step.tool !== "string") throw failure("INVALID_ARGUMENT", "步骤工具名必须是字符串");
    if (["read", "context", "preview"].includes(step.kind) && toolAccess[step.tool] !== "read") throw new Error("读取步骤只能使用只读工具");
    if (step.kind === "write" && toolAccess[step.tool] !== "write") throw new Error("写入步骤只能使用业务写工具");
    if (step.kind === "write" && !WORKFLOW_WRITE_TOOLS.includes(step.tool)) throw failure("INVALID_ARGUMENT", "写入步骤需要支持原请求回执的工具；后台任务和上传请使用 job/upload 步骤");
    if (step.kind === "job" && !["export_resume", "export_portfolio", "capture_project_repository", "extract_uploaded_file"].includes(step.tool)) throw new Error("不支持的后台操作");
    if (!persisted && step.kind === "upload" && step.tool !== undefined) throw failure("INVALID_ARGUMENT", "上传步骤不接受自定义工具");
    try {
      if (typeof step.arguments === "string") validateReferences(step.arguments);
      else for (const [key, value] of Object.entries(step.arguments ?? {})) validateReferences(value, optionalInputs.includes(key));
    }
    catch (error) { throw failure("INVALID_ARGUMENT", error.message); }
    ids.add(step.id);
  }
  return frozen;
}

/**
 * Caller-reviewed data only; no model calls. Pause is cooperative between whole steps so
 * closing stdio cannot kill an in-flight job. Resume never replaces saved arguments or receipts.
 * @param {(name: string, args?: Record<string, unknown>, options?: {workspaceBinding: string, receiptOnly?: boolean}) => Promise<unknown>} call Must forward all options to ResumeLifeClient.call or equivalent MCP metadata.
 * @param {{id: string, variables?: object, steps: Array<{id: string, kind: string, tool?: string, arguments?: object, optionalInputs?: string[]}>}} plan
 * @param {{store: ReturnType<typeof import('./workflow-store.mjs').openWorkflowStore>, signal?: AbortSignal, reconnect?: () => Promise<void>, onCheckpoint?: (journal: {steps: Record<string, {status: string}>}) => Promise<void> | void, beforeStep?: (journal: object, step: object) => Promise<void> | void, pollMs?: number, connection?: object, resume?: boolean, retryAttention?: boolean, requireExplicitRetry?: boolean, pauseAfter?: string, newOnly?: boolean}} options
 */
export async function runWorkflow(call, plan, { store, signal, reconnect, onCheckpoint, beforeStep, pollMs = 200, connection, resume = false, retryAttention = false, requireExplicitRetry = false, pauseAfter, newOnly = false } = {}) {
  if (!store) throw failure("INVALID_ARGUMENT", "缺少工作流存储");
  const existing = typeof plan?.id === "string" ? store.get(plan.id) : null;
  const frozen = validateWorkflowPlan(plan, { persistedFingerprint: existing?.journal.fingerprint });
  if (pauseAfter !== undefined && !frozen.steps.some(step => step.id === pauseAfter)) throw failure("INVALID_ARGUMENT", "暂停步骤不存在");
  const fingerprint = hash(frozen);
  const ownership = store.acquire(frozen.id, { version: 1, id: frozen.id, fingerprint, binding: null, plan: frozen,
    ...(pauseAfter !== undefined && { pauseAfterSteps: [pauseAfter] }),
    ...(connection ? { connection } : {}), status: "starting", steps: {}, updatedAt: new Date().toISOString() });
  let journal, acceptedJournal = false, completedJournal = false, savedReviewPause = false, addedReviewTarget = false;
  try {
    journal = ownership.load();
    completedJournal = journal.status === "succeeded";
    if (newOnly && !ownership.created) throw failure("CONFLICT", "工作流 ID 已存在，请使用 show 或 resume；原计划不能覆盖");
    if (journal && (journal.fingerprint !== fingerprint || connection && JSON.stringify(journal.connection) !== JSON.stringify(connection))) throw failure("CONFLICT", "流程参数或连接配置已变化；保留原记录，核对后建立新流程");
    if (requireExplicitRetry && journal?.status === "needs_attention" && !retryAttention) throw failure("NEEDS_ATTENTION", "请先查看原因和待处理步骤；确认可重试原请求后使用 resume --retry，否则建立新流程");
    // Refusing a terminal retry must preserve the original server error and request ID.
    for (const [stepId, checkpoint] of Object.entries(journal?.steps ?? {})) {
      if (checkpoint.terminal && checkpoint.status !== "succeeded") throw failure(checkpoint.error.code, "原步骤为终态错误，需要核对后建立新流程：" + stepId);
    }
    if (!completedJournal && pauseAfter !== undefined && !journal.pauseAfterSteps?.includes(pauseAfter)) {
      journal.pauseAfterSteps = [...(journal.pauseAfterSteps ?? []), pauseAfter];
      addedReviewTarget = true;
    }
    // Startup errors belong to this attempt, not the previously pending request.
    delete journal.currentStep;
    if (journal.binding === null) {
      if (Object.keys(journal.steps).length) throw failure("CONFLICT", "未绑定工作区的启动日志不能包含已开始的步骤");
      acceptedJournal = true;
    }
    let status;
    try {
      status = await call("get_mcp_status");
      if (!/^[a-f0-9]{64}$/.test(status?.workspaceBinding ?? "")) throw failure("CONFIGURATION", "服务器缺少工作流恢复绑定，请升级 MCP");
    } catch (error) {
      // A failed discovery belongs to this resume attempt, even before the
      // server can identify its workspace. Explicit conflicts leave it intact.
      if (error?.code !== "CONFLICT") acceptedJournal = true;
      throw error;
    }
    if (journal.binding !== null && journal.binding !== status.workspaceBinding) throw failure("CONFLICT", "流程参数或数据库恢复世代已变化；保留原记录，核对后建立新流程");
    const binding = status.workspaceBinding;
    const boundCall = (name, args = {}) => call(name, args, { workspaceBinding: binding });
    try {
      // A protocol upgrade must not let this plan move to a different workspace.
      if (journal.binding === null) {
        journal.binding = binding;
        ownership.save(journal);
      }
      if (status.workflowBindingVersion !== WORKFLOW_BINDING_VERSION) throw failure("CONFIGURATION", "服务器不支持逐请求工作流绑定，请升级 MCP");
      // Prove the adapter forwards the binding before the first business step.
      await confirmWorkspaceBinding(boundCall, binding);
    } catch (error) {
      // A matching discovery identifies the journal for diagnostics. A binding
      // conflict can still reveal a restored/switched workspace and leaves it intact.
      if (error?.code !== "CONFLICT") acceptedJournal = true;
      throw error;
    }
    acceptedJournal = true;
    if (addedReviewTarget) {
      ownership.save(journal);
      addedReviewTarget = false;
    }
    if (resume) ownership.clearPause();
    const reconnectBound = reconnect ? async () => {
      await reconnect();
      await confirmWorkspaceBinding(boundCall, binding);
    } : undefined;
    const save = async (reviewPause = false) => {
      journal.updatedAt = new Date().toISOString();
      ownership.save(journal, { requestPause: reviewPause });
      if (reviewPause) savedReviewPause = true;
      await onCheckpoint?.(structuredClone(journal));
    };
    const variables = { input: frozen.variables ?? {}, steps: Object.fromEntries(Object.entries(journal.steps)
      .filter(([, checkpoint]) => checkpoint.status === "succeeded").map(([id, checkpoint]) => [id, checkpoint.result])) };
    const legacyPreviews = () => frozen.steps.filter(step => {
      const saved = Object.hasOwn(journal.steps, step.id) ? journal.steps[step.id] : undefined;
      if (step.kind !== "preview" || step.tool !== "preview_resume_draft_edit" || saved?.status !== "succeeded" ||
          saved.arguments?.detail !== undefined || saved.result?.value?.representation !== "references") return false;
      // A requested review or final preview needs details even without a consumer,
      // unless a completed save for that source already invalidated the preview.
      if (journal.pauseAfterSteps?.includes(step.id) || step === frozen.steps.at(-1)) {
        const sourceSaved = frozen.steps.some(candidate => {
          const write = Object.hasOwn(journal.steps, candidate.id) ? journal.steps[candidate.id] : undefined;
          return candidate.tool === "save_resume_draft_edit" && write?.status === "succeeded" &&
            write.arguments?.resumeId === saved.arguments?.resumeId && write.arguments?.expectedRevision === saved.arguments?.expectedRevision;
        });
        if (!sourceSaved) return true;
      }
      return frozen.steps.some(candidate => {
        const pending = Object.hasOwn(journal.steps, candidate.id) ? journal.steps[candidate.id] : undefined;
        if (pending?.status === "succeeded") return false;
        if (requiresPreviewDetails(candidate.arguments, step.id)) return true;
        if (candidate.tool !== "save_resume_draft_edit") return false;
        const args = pending?.arguments ?? candidate.arguments ?? {};
        try {
          const token = typeof args === "string" ? bindInputs(args, variables)?.previewToken : bindInputs(args.previewToken, variables);
          return token === saved.result.previewToken;
        } catch {
          // A later step may supply the token. Check it again once that result is durable.
          return false;
        }
      });
    });
    let receiptReplayVerified = false;
    const receiptCall = (name, args) => readWorkflowReceipt(call, name, args, binding);
    const verifyReceiptReplay = async () => {
      if (receiptReplayVerified) return;
      if (status.receiptReplayVersion !== WORKFLOW_RECEIPT_REPLAY_VERSION) throw failure("CONFIGURATION", "服务器不支持只读回执恢复，请升级 MCP");
      let verified;
      try { verified = await call("get_mcp_status", { requireWorkspaceBinding: true, requireReceiptReplay: true }, { workspaceBinding: binding, receiptOnly: true }); }
      catch (error) {
        if (error?.code === "INVALID_ARGUMENT") throw Object.assign(failure("CONFIGURATION", "服务器不支持只读回执模式确认，请升级 MCP"), { requestId: error.requestId });
        throw error;
      }
      if (verified?.workspaceBinding !== binding) throw failure("CONFLICT", "数据库实例或恢复世代已变化；请回到原实例核对已提交请求");
      if (verified.requestBindingVerified !== true || verified.requestReceiptReplayVerified !== true || verified.receiptLookupSupported !== true ||
          verified.receiptReplayVersion !== WORKFLOW_RECEIPT_REPLAY_VERSION) {
        throw failure("CONFIGURATION", "服务器未确认只读回执模式，请检查适配器是否转发完整的第三个参数");
      }
      receiptReplayVerified = true;
    };
    const reconnectReceipt = reconnectBound ? async () => {
      await reconnectBound();
      receiptReplayVerified = false;
      await verifyReceiptReplay();
    } : undefined;
    // Reconfirm completed work without replacing its terminal journal with a
    // new running attempt whose connection errors would overwrite that result.
    if (completedJournal) {
      signal?.throwIfAborted();
      await confirmWorkspaceBinding(boundCall, binding);
      return { id: frozen.id, status: "succeeded", results: variables.steps };
    }
    const pause = async () => {
      if (!ownership.pauseRequested() && journal.status !== "paused") return false;
      journal.status = "paused"; await save(); return true;
    };
    const paused = () => ({ id: frozen.id, status: "paused", results: variables.steps });
    const checkpointResult = async (step, result) => {
      const checkpoint = journal.steps[step.id];
      journal.currentStep = step.id;
      checkpoint.status = "succeeded"; checkpoint.result = result; delete checkpoint.error;
      variables.steps[step.id] = result;
      const review = journal.pauseAfterSteps?.includes(step.id);
      if (review) {
        journal.pauseAfterSteps = journal.pauseAfterSteps.filter(id => id !== step.id);
        if (!journal.pauseAfterSteps.length) delete journal.pauseAfterSteps;
      }
      const reviewPause = !!review && frozen.steps.some(candidate => !Object.hasOwn(variables.steps, candidate.id));
      if (reviewPause) journal.status = "paused";
      await save(reviewPause);
      return reviewPause;
    };
    const upgradeLegacyPreview = async preview => {
      const saved = journal.steps[preview.id];
      journal.currentStep = preview.id;
      const full = await readResumeDraftPreview(boundCall, saved.arguments, {
        maxBytes: MAX_WORKFLOW_CHECKPOINT_BYTES - Buffer.byteLength(JSON.stringify(journal)) + Buffer.byteLength(JSON.stringify(saved.result)) - 1024, signal,
      });
      if (full.previewToken !== saved.result.previewToken) throw failure("CONFLICT", "旧预览令牌已变化，请核对原提案");
      return checkpointResult(preview, full);
    };
    if (!resume && await pause()) return { id: frozen.id, status: "paused", results: variables.steps };
    // Diagnostics use reserved space. Clear retryable errors before returning to the normal payload budget.
    for (const checkpoint of Object.values(journal.steps)) delete checkpoint.error;
    journal.status = "running"; delete journal.error; delete journal.currentStep; await save();
    for (const step of frozen.steps) {
      signal?.throwIfAborted();
      const optionalInputs = Array.isArray(step.optionalInputs) ? step.optionalInputs : [];
      // JSON-loaded journals have Object.prototype too; only persisted own steps count.
      let checkpoint = Object.hasOwn(journal.steps, step.id) ? journal.steps[step.id] : undefined;
      if (checkpoint?.status === "succeeded") {
        // Historical reference previews are checked below, after reconciling a possibly committed save.
        const references = step.tool === "preview_resume_draft_edit" && checkpoint.result?.value?.representation === "references";
        if (!references && journal.pauseAfterSteps?.includes(step.id) && await checkpointResult(step, checkpoint.result)) return paused();
        continue;
      }
      if (await pause()) return { id: frozen.id, status: "paused", results: variables.steps };
      journal.currentStep = step.id;
      const incompletePreviews = legacyPreviews();
      const recoverPendingWrite = incompletePreviews.length > 0 && checkpoint?.status === "pending" && step.kind === "write";
      if (recoverPendingWrite) {
        await beforeStep?.(structuredClone(journal), structuredClone(step));
        // Recover an already committed mutation before rereading its old source.
        // A missing receipt leaves the original request intact for normal execution.
        await verifyReceiptReplay();
        let recovered;
        try { recovered = await recoverReceipt(receiptCall, createReceipt(step.tool, checkpoint.arguments), { signal, reconnect: reconnectReceipt }); }
        catch (error) { if (error?.code !== "NOT_FOUND" || error.message !== WORKFLOW_RECEIPT_MISSING) throw error; }
        if (recovered !== undefined) {
          if (await checkpointResult(step, recovered)) return paused();
          continue;
        }
      }
      for (const preview of incompletePreviews) {
        if (await upgradeLegacyPreview(preview)) return paused();
        if (await pause()) return { id: frozen.id, status: "paused", results: variables.steps };
      }
      // A committed save can make the old preview impossible to hydrate. Its
      // receipt permits remaining reads, but another mutation still needs review.
      if (journal.pauseAfterSteps?.length && ["write", "job", "upload"].includes(step.kind)) {
        const reviewed = frozen.steps.find(candidate => journal.pauseAfterSteps.includes(candidate.id) &&
          candidate.tool === "preview_resume_draft_edit" && Object.hasOwn(variables.steps, candidate.id) &&
          variables.steps[candidate.id]?.value?.representation === "references");
        if (reviewed && await checkpointResult(reviewed, variables.steps[reviewed.id])) return paused();
      }
      journal.currentStep = step.id;
      // Preflight against any legacy details just resolved, before dispatching this step.
      if (!recoverPendingWrite) await beforeStep?.(structuredClone(journal), structuredClone(step));
      if (!checkpoint) {
        const args = bindInputs(step.arguments ?? {}, variables, optionalInputs);
        const key = workflowStepKey(frozen.id, step.id);
        if (step.kind === "write" && step.tool === "submit_review") args.requestId ??= randomUUID();
        else if (["write", "job", "upload"].includes(step.kind)) args.idempotencyKey ??= key;
        if (step.kind === "write") createReceipt(step.tool, args);
        checkpoint = journal.steps[step.id] = { status: "pending", arguments: args };
        if (step.kind === "upload" && typeof args.base64 === "string") {
          // Bytes already exist in the frozen plan or an earlier durable result.
          // Retain the other resolved arguments and original key verbatim.
          checkpoint.base64Hash = hash(args.base64);
          delete args.base64;
        }
        await save();
      }
      const args = structuredClone(checkpoint.arguments);
      if (step.kind === "upload" && checkpoint.base64Hash !== undefined) {
        args.base64 = bindInputs(step.arguments ?? {}, variables, optionalInputs).base64;
        if (hash(args.base64) !== checkpoint.base64Hash) throw failure("CONFLICT", "原始上传内容与检查点不一致");
      }
      let result;
      if (step.kind === "write") result = await recoverReceipt(boundCall, createReceipt(step.tool, args), { signal, reconnect: reconnectBound });
      else if (step.kind === "preview" && step.tool === "preview_resume_draft_edit" && args.detail === undefined) {
        result = await readResumeDraftPreview(boundCall, args, {
          maxBytes: MAX_WORKFLOW_CHECKPOINT_BYTES - Buffer.byteLength(JSON.stringify(journal)) - 1024, signal,
        });
      }
      else if (step.kind === "context" || step.kind === "preview") result = await readContext(boundCall, step.tool, args, step.kind === "preview", { signal });
      else if (step.kind === "upload") {
        const { base64, ...upload } = args;
        const bytes = decodeWorkflowUpload(base64, upload.purpose);
        result = await uploadBytes(boundCall, { ...upload, bytes }, { signal });
      } else if (step.kind === "job") {
        const resumingJob = !!checkpoint.jobId;
        if (!checkpoint.jobId) {
          const job = await recoverReceipt(boundCall, createReceipt("start_mcp_job", { operation: step.tool, arguments: args }), { signal, reconnect: reconnectBound });
          checkpoint.jobId = job.jobId; await save();
        }
        let completed = await waitForJob(boundCall, checkpoint.jobId, { signal, intervalMs: pollMs });
        if (resumingJob && completed.job.status === "succeeded" && completed.job.resultUnavailableReason === "original_arguments_required") {
          // A pre-upgrade job may have cleared its payload before retaining a
          // receipt-compatible fingerprint. Revalidate the saved request once.
          // The server returns the existing job for this operation/key without executing it.
          if (operationResourceId(step.tool, args.idempotencyKey) !== checkpoint.jobId) throw failure("CONFLICT", "原任务与保存的请求不一致，请核对原任务");
          const verified = await recoverReceipt(boundCall, createReceipt("start_mcp_job", { operation: step.tool, arguments: args }), { signal, reconnect: reconnectBound });
          if (verified.jobId !== checkpoint.jobId || verified.status !== "succeeded") throw failure("CONFLICT", "原任务回执不一致，请核对原任务");
          if (verified.resultAvailable) completed = await waitForJob(boundCall, checkpoint.jobId, { signal, intervalMs: pollMs });
        }
        if (completed.job.resultUnavailableReason === "expired") throw failure("CONFLICT", "后台任务结果已过期，请核对原任务");
        if (completed.job.status !== "succeeded" || !completed.result) throw failure(completed.job.errorCode ?? "CONFLICT", "后台任务没有可恢复结果，请核对原任务");
        result = completed.result;
      } else result = await boundCall(step.tool, args);
      if (await checkpointResult(step, result)) return paused();
    }
    for (const preview of legacyPreviews()) await upgradeLegacyPreview(preview);
    // Completed checkpoints still refer to the original database generation.
    // A resume with no remaining steps must validate it before confirming success.
    delete journal.currentStep;
    await confirmWorkspaceBinding(boundCall, binding);
    delete journal.pauseAfterSteps;
    journal.status = "succeeded"; await save();
    return { id: frozen.id, status: journal.status, results: variables.steps };
  } catch (error) {
    // Binding, cancellation and checkpoint callbacks can fail outside the tool-call catch.
    // Never rewrite a journal rejected above for a different plan or workspace.
    if (acceptedJournal && !completedJournal) {
      const details = { ...errorDetails(error), stepId: journal.currentStep ?? null };
      // Attach diagnostics to the last committed state, never to a result or
      // request that failed to fit. Original receipts remain available for retry.
      const durable = ownership.load() ?? journal;
      // The final checkpoint can commit before its observer reports an error.
      if (durable.status === "succeeded" || savedReviewPause && durable.status === "paused") throw error;
      // A failed discovery can be retried from this journal. A binding conflict never reaches this write.
      if (addedReviewTarget) durable.pauseAfterSteps = journal.pauseAfterSteps;
      durable.status = "needs_attention"; durable.error = details;
      durable.currentStep = details.stepId; durable.updatedAt = new Date().toISOString();
      const pending = details.stepId !== null && Object.hasOwn(durable.steps, details.stepId) ? durable.steps[details.stepId] : undefined;
      if (pending && pending.status !== "succeeded") {
        pending.error = errorDetails(error);
        pending.terminal = error.retryable === false && !["CONFLICT", "FORBIDDEN", "CONFIGURATION", "INVALID_ARGUMENT"].includes(error.code);
      }
      ownership.save(durable);
    }
    throw error;
  } finally { ownership.release(); }
}
