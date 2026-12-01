import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb, withReadSnapshot } from "./db";
import { mcpContextPage, mcpContextRevision, mcpContextTextPage } from "./mcp-context";
import { captureProjectMaterialContext, prepareProjectMaterialEdit, type MaterialEdit } from "./mcp-project-materials";
import { loadIntroRecord } from "./intro-store";
import { prepareIntroEdit } from "./mcp-authoring";
import { McpOperationError } from "./mcp-errors";
import { asJson, base, captureBase, checkCurrent, conflict, invalid, merge, previewBlocker, withRebaseSnapshot } from "./mcp-rebase";
import { sameJson, type Json, type MergeChoice, type MergeConflict } from "./mcp-rebase-merge";
import { type IntroRebaseInput, type ProjectMaterialRebaseInput } from "./mcp-rebase-types";
import { materialEditInputSchema } from "./mcp-project-material-contract";
import { saveInputWithinBudget } from "./mcp-input-budget";
import { mcpWorkspaceBinding } from "./mcp-runtime";
import { mcpCacheExpiresAt, mcpCachePolicy } from "./mcp-cache";

type RebaseSentence = { id: string; text: string };

const materialReports = new Map<string, { state: string; text: string; revision: string; baseToken: string; bytes: number; expires: number }>();
const materialReportBudget = 8 * 1024 * 1024;

// Domain epochs cover project, material and provenance changes from all writers.
// Cache validation reads counters without loading material bodies or source JSON.
function materialState(db: DatabaseSync, baseToken: string) {
  const receipt = db.prepare(`SELECT r.generation,r.created_at,r.input_hash,o.result_json IS NOT NULL AS available,t.ttl_hours
    FROM mcp_creation_receipts r LEFT JOIN mcp_operation_results o ON o.tool=r.tool AND o.request_key=r.request_key
    LEFT JOIN mcp_cache_retention t ON t.scope=r.tool AND t.cache_key=r.request_key
    WHERE r.tool='rebase-base:project-material' AND r.request_key=?`).get(baseToken) as
    { created_at: string; available: number } | undefined;
  if (!receipt?.available) return null;
  const expiresAt = mcpCacheExpiresAt("rebase-base:project-material", baseToken, receipt.created_at, db);
  if (expiresAt <= Date.now()) return null;
  return createHash("sha256").update(JSON.stringify([
    mcpWorkspaceBinding(db),
    db.prepare("SELECT domain,revision FROM mcp_search_epochs WHERE domain IN ('project','project_material') ORDER BY domain").all(),
    // Bases are immutable. Their receipt, availability and retention prove that
    // the already validated original can still back this cached report.
    receipt,
    expiresAt,
  ])).digest("hex");
}

function rememberMaterialReport(key: string, baseToken: string, report: object, revision: string, state: string) {
  const text = JSON.stringify(report), bytes = Buffer.byteLength(text);
  if (bytes > materialReportBudget) return;
  materialReports.delete(key);
  let used = [...materialReports.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  while (materialReports.size && (used + bytes > materialReportBudget || materialReports.size >= 16)) {
    const oldest = materialReports.keys().next().value!;
    used -= materialReports.get(oldest)!.bytes;
    materialReports.delete(oldest);
  }
  materialReports.set(key, { state, text, revision, baseToken, bytes, expires: Date.now() + 60_000 });
}

function materialView(context: ReturnType<typeof captureProjectMaterialContext>) {
  const m = context.material!;
  return { projectId: context.project.id, title: m.title, content: m.content, filename: m.filename,
    metadata: asJson({ source: m.source, created_at: m.created_at, tableProvenance: m.tableProvenance ?? null }) };
}
type MaterialView = ReturnType<typeof materialView>;
function metadataChoices(original: Json, current: Json, choices: MergeChoice[]) {
  const changed = !sameJson(original, current), selected = choices.filter(c => c.path[0] === "metadata");
  if (selected.some(c => c.path.length !== 1 || c.take !== "current") || selected.length > 1 || (!changed && selected.length)) {
    invalid("来源元数据仅允许在变化后选择 metadata=current；不能改写或伪造提取来源");
  }
  const conflicts: MergeConflict[] = changed ? [{ path: ["metadata"], reason: "metadata-changed-use-current",
    base: { present: true, value: original }, proposed: { present: true, value: original }, current: { present: true, value: current }, resolution: selected[0]?.take ?? null }] : [];
  return { choices: choices.filter(c => c.path[0] !== "metadata"), conflicts };
}

export function previewProjectMaterialRebase(input: ProjectMaterialRebaseInput) {
  const { page, ...comparison } = input;
  // Capture keys rotate at the same boundary as the retained base snapshot.
  const ttlHours = input.mode === "capture" ? mcpCachePolicy().ttlHours : null;
  const epoch = ttlHours === null ? null : Math.floor(Date.now() / (ttlHours * 3_600_000));
  const key = createHash("sha256").update(JSON.stringify([comparison, ttlHours, epoch])).digest("hex");
  const cached = materialReports.get(key);
  if (cached && cached.expires > Date.now() && !getDb().isTransaction) {
    const result = withReadSnapshot(db => materialState(db, cached.baseToken) === cached.state
      ? mcpContextTextPage(cached.text, cached.revision, page ?? {}) : null);
    if (result) return result;
  }
  const ownsTransaction = !getDb().isTransaction;
  const result = withRebaseSnapshot("project-material", input.materialId, input, (db, savedCapture) => {
    const context = captureProjectMaterialContext(input.projectId, input.materialId, db), currentRevision = mcpContextRevision(context, db), current = materialView(context);
    if (input.mode === "capture") {
      if (input.expectedRevision !== currentRevision) conflict("项目材料或来源已变化，请重新读取后捕获 base");
      const report = savedCapture
        ? { mode: "capture", baseToken: savedCapture, ...base("project-material", input.materialId, savedCapture, db) }
        : captureBase("project-material", input.materialId, currentRevision, asJson(current));
      return { page: mcpContextPage(report, page ?? {}, db), report,
        state: materialState(db, report.baseToken) };
    }
    if (!input.baseToken || !input.proposed) return invalid("rebase 需要 baseToken 和 proposed");
    const snapshot = base("project-material", input.materialId, input.baseToken, db), original = snapshot.original as MaterialView;
    if (original.projectId !== input.projectId) conflict("base 不属于该项目");
    checkCurrent(input.expectedRevision, currentRevision, input.choices);
    const proposed = asJson({ ...original, ...input.proposed });
    if (input.proposed.title !== undefined && input.proposed.title !== original.title) {
      (proposed as MaterialView).title = input.proposed.title.trim();
    }
    const meta = metadataChoices(asJson(original.metadata), asJson(current.metadata), input.choices);
    const result = merge(snapshot.original, proposed, asJson(current), meta.choices), safe = merge(snapshot.original, proposed, asJson(current), []);
    result.conflicts.push(...meta.conflicts);
    const toProposal = (value: Json): MaterialEdit => {
      const v = value as MaterialView;
      const edit: MaterialEdit = { projectId: input.projectId, materialId: input.materialId, expectedRevision: currentRevision };
      for (const field of ["title", "content", "filename"] as const) if (v[field] !== current[field]) edit[field] = v[field];
      return edit;
    };
    const proposal = toProposal(result.value), safeProposal = toProposal(safe.value);
    const noChanges = ["title", "content", "filename"].every(field => !Object.hasOwn(proposal, field));
    const issues = (edit: MaterialEdit) => previewBlocker(() => {
      const parsed = materialEditInputSchema.safeParse(edit);
      if (!parsed.success) return invalid("合并后的修改字段超过正式材料编辑契约限制");
      if (parsed.data.title !== edit.title) invalid("合并后的标题会被正式材料编辑工具改写，请核对标题后重新比较");
      if (!saveInputWithinBudget(edit, true)) invalid("合并后的材料修改超过 MCP 请求上限");
      return prepareProjectMaterialEdit(edit, context, db);
    });
    const blockers = issues(proposal), safeBlockers = sameJson(proposal, safeProposal) ? blockers : issues(safeProposal);
    const unresolved = result.conflicts.filter(c => !c.resolution).length;
    const report = { mode: "rebase", baseToken: input.baseToken, baseRevision: snapshot.sourceRevision, currentRevision,
      original, proposed, current, conflicts: result.conflicts, unresolved, blockers, safeBlockers, noChanges, safeProposal: safeBlockers.length ? null : safeProposal,
      prepared: !unresolved && !blockers.length ? { tool: "preview_project_material_edit", arguments: proposal } : null,
      next: "noChanges=true 表示内容已一致，解决剩余来源冲突后无需保存；继续预览与保存也只记幂等回执。safeProposal 在冲突处保留 current，仅供审阅。明确选择后重新比较，完整读取正式预览，再使用 save_project_material_edit；正文变化清除旧结构来源，历史证据及正式总结保持原记录。" };
    return { page: mcpContextPage(report, page ?? {}, db), report,
      state: materialState(db, input.baseToken) };
  });
  // Publish only after COMMIT. A caller's outer transaction can still roll back.
  // Keep the state from the report's snapshot, before another writer can commit.
  if (ownsTransaction && result.state !== null) rememberMaterialReport(key, result.report.baseToken, result.report, result.page.revision, result.state);
  return result.page;
}

export function previewIntroRebase(input: IntroRebaseInput) {
  const kind = `intro:${input.kind}`;
  return withRebaseSnapshot(kind, input.introId, input, (db, savedCapture) => {
    const record = loadIntroRecord(input.introId, db), version = record?.versions.find(v => v.kind === input.kind);
    if (!version) throw new McpOperationError("NOT_FOUND", "自我介绍版本不存在");
    if (version.read_error) invalid("历史原稿异常，不能比较或编辑");
    const currentRevision = version.revision;
    if (input.mode === "capture") {
      if (input.expectedRevision !== currentRevision) conflict("自我介绍版本已变化，请重新读取后捕获 base");
      const report = savedCapture
        ? { mode: "capture", baseToken: savedCapture, ...base(kind, input.introId, savedCapture, db) }
        : captureBase(kind, input.introId, currentRevision, asJson({
          sentences: version.sentences.map((s, i) => ({ id: `base:${i}`, text: s.text })),
        }));
      return mcpContextPage(report, input.page ?? {}, db);
    }
    if (!input.baseToken || !input.proposed) return invalid("rebase 需要 baseToken 和 proposed");
    const snapshot = base(kind, input.introId, input.baseToken, db), original = snapshot.original as { sentences: RebaseSentence[] };
    checkCurrent(input.expectedRevision, currentRevision, input.choices);
    const ids = new Set(original.sentences.map(s => s.id)), proposed = input.proposed;
    if (new Set(proposed.sentences.map(s => s.id)).size !== proposed.sentences.length) invalid("句子 ID 重复；新增重复文本必须使用不同 new: ID");
    if (proposed.sentences.some(s => !ids.has(s.id) && !s.id.startsWith("new:"))) invalid("句子 ID 不属于服务端 base；新增句子需使用 new: ID");
    const revisionChanged = snapshot.sourceRevision !== currentRevision;
    // Stored sentences have no persistent identity. Even unique matching text can
    // be a rewrite of another sentence, so only an unchanged revision proves origin.
    const current = { sentences: version.sentences.map((sentence, index) => ({
      id: revisionChanged ? `current:${index}` : original.sentences[index]!.id, text: sentence.text,
    })) };
    const atomic = revisionChanged ? [["sentences"]] : [];
    // An untouched proposal safely keeps current through the merge's no-op rule.
    const result = merge(snapshot.original, asJson(proposed), asJson(current), input.choices, atomic);
    const safe = merge(snapshot.original, asJson(proposed), asJson(current), [], atomic);
    const currentIndexes = new Map(current.sentences.map((sentence, index) => [sentence.id, index]));
    const toProposal = (value: Json) => {
      const sentences = (value as { sentences: RebaseSentence[] }).sentences;
      return { introId: input.introId, kind: input.kind, expectedRevision: currentRevision,
        texts: sentences.map(s => s.text), sourceIndexes: sentences.map(s => currentIndexes.get(s.id) ?? null) };
    };
    const proposal = toProposal(result.value), safeProposal = toProposal(safe.value);
    const issues = (edit: ReturnType<typeof toProposal>) => previewBlocker(() => {
      if (!saveInputWithinBudget(edit)) invalid("合并后的自我介绍超过 MCP 请求上限");
      return prepareIntroEdit(edit, version, db);
    });
    const blockers = issues(proposal), safeBlockers = issues(safeProposal);
    return mcpContextPage({ mode: "rebase", baseToken: input.baseToken, baseRevision: snapshot.sourceRevision, currentRevision,
      original, proposed, current, conflicts: result.conflicts, unresolved: result.unresolved, blockers, safeBlockers,
      alignment: atomic.length ? "ambiguous-use-explicit-list-choice" : "matched", currentFeedback: version.sentences,
      safeProposal: safeBlockers.length ? null : safeProposal,
      prepared: !result.unresolved && !blockers.length ? { tool: "preview_intro_edit", arguments: proposal } : null,
      next: "proposed.sentences 是完整列表：保留 base ID 表示编辑或移动，省略表示删除，新增使用唯一 new: ID。capture 后修订变化且 proposed 有改动时，必须明确选择整个 sentences，或重新 capture 后编辑。选择 current 保留当前点评；选择 base/proposed 时来源无法证明，点评清空并展示在正式预览。将 prepared.arguments 的 texts 和 sourceIndexes 一起传给正式预览与 save_intro_edit。" }, input.page ?? {}, db);
  });
}
