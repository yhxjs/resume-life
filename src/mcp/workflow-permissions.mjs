import { MCP_JOB_OPERATIONS, jobRequiredTools } from "./job-policy.mjs";
import { searchRequiredTools } from "../lib/mcp-search-policy.mjs";

// Preflight is deliberately conservative when a source kind comes from a later
// step or a stored record. The server still checks the actual source on every call.
const project = ["get_project", "list_project_materials"];
const material = [...project, "get_project_material_context"];
const resumeDraft = ["get_resume", "get_resume_draft_context"];
const interview = ["get_resume", "get_interview"];
const series = [...interview, "get_interview_series"];
const extraction = ["get_mcp_upload", "get_file_extraction"];
const layout = ["get_resume", "get_resume_layout_context"];
const adoption = ["get_resume", "get_resume_diagnosis", "get_diagnosis_adoption_context"];
const version = ["get_resume", "list_resume_versions", "get_resume_version_context"];
const template = ["get_resume", "get_resume_template_context"];
const portfolio = ["get_resume", "get_project", "get_portfolio_context"];
const evidence = [...material, "get_repository_capture", "get_repository_catalog", "get_repository_evidence_diff"];
const grading = ["get_practice_question", "list_practice_sessions"];
export const practiceSourceTools = [...project, "get_interview"];
// A preceding read will resolve this binding before any side effect. Preserve
// it through nested selectors so each rule can still require its fixed grants.
export const pendingRead = Symbol("pending initial read");
export function selector(input, ...path) {
  for (const key of path) {
    if (input === pendingRead) break;
    input = input?.[key];
  }
  return input;
}
export function practiceQuestionField(name, input) {
  if (name === "get_practice_answer_context" || name === "submit_practice_answer") return "questionId";
  if (name === "read_record_section" && input?.kind === "practice_answer_context") return "id";
}
const dependencies = Object.create(null);
const group = (names, reads) => { for (const name of names.split(" ")) dependencies[name] = reads; };
/** @type {ReadonlyArray<keyof typeof import('./config.mjs').toolAccess>} */
export const introPreviewDependencies = ["get_intro", "read_record_section"];
group("preview_intro_edit", ["get_intro"]);
group("preview_intro_rebase", ["get_intro"]);
group("save_intro_edit", ["get_intro", "preview_intro_edit"]);
group("add_project_material", ["get_project"]);
group("get_project_summary_context", project);
group("preview_project_summary", [...project, "get_project_summary_context"]);
group("save_project_summary", [...project, "get_project_summary_context", "preview_project_summary"]);
group("save_intro_comments", ["get_intro", "get_intro_generation_context"]);
group("get_interview_training_context", interview);
group("save_interview_training_result", [...interview, "get_interview_training_context"]);
group("preview_bank_import get_bank_import_result create_practice_session", ["list_bank_entries"]);
group("save_bank_import", ["list_bank_entries", "preview_bank_import"]);
group("create_notebook_category rename_notebook_category", ["list_notebook_categories", "get_notebook_organization_context"]);
group("move_notebook_entry", ["list_notebook_categories", "get_notebook_organization_context", "get_notebook_entry"]);
group("begin_mcp_upload append_mcp_upload complete_mcp_upload get_file_extraction", ["get_mcp_upload"]);
group("get_mock_interview_state", interview);
group("start_mock_interview get_resume_draft_context get_resume_avatar_context", ["get_resume"]);
group("answer_mock_interview finish_mock_interview", [...interview, "get_mock_interview_state"]);
group("get_series_interview_state", series);
group("answer_series_interview finish_series_interview", [...series, "get_series_interview_state"]);
group("get_portfolio_sources get_portfolio_context", portfolio);
group("get_resume_export_context", MCP_JOB_OPERATIONS.export_resume);
group("save_jargon_result", ["get_jargon_generation_context"]);
group("get_practice_answer_context", grading);
group("submit_practice_answer", [...grading, "get_practice_answer_context"]);
group("get_project_material_context preview_project_material_edit preview_project_material_rebase list_repository_evidence_history get_repository_evidence_version", material);
group("save_project_material_edit", [...material, "preview_project_material_edit"]);
group("get_repository_capture", [...material, "get_repository_catalog"]);
group("save_repository_evidence", [...material, "get_repository_catalog", "get_repository_capture"]);
group("get_repository_evidence_diff preview_repository_evidence_update", evidence);
group("save_repository_evidence_update", [...evidence, "preview_repository_evidence_update"]);
group("preview_resume_draft_edit preview_resume_draft_rebase", resumeDraft);
group("save_resume_draft_edit", [...resumeDraft, "preview_resume_draft_edit"]);
group("preview_application_edit preview_application_rebase", ["get_application"]);
group("save_application_edit", ["get_application", "preview_application_edit"]);
group("get_resume_layout_context preview_resume_layout", layout);
group("save_resume_layout", [...layout, "preview_resume_layout"]);
group("get_diagnosis_adoption_context preview_diagnosis_adoption", adoption);
group("save_diagnosis_adoption", [...adoption, "preview_diagnosis_adoption"]);
group("get_resume_version_context compare_resume_versions publish_resume_version preview_resume_version_branch", version);
group("branch_resume_version", [...version, "preview_resume_version_branch"]);
group("get_resume_template_context create_resume_template preview_resume_template", template);
group("save_resume_template", [...template, "preview_resume_template"]);
// Job IDs require the server's persisted source grants. The CLI probes the
// selected job read with its existing allowlist before dispatching business steps.

// A shared table also covers the domain-selecting read_record_section tool.
/** @type {Readonly<Record<import('../lib/mcp-records').McpRecordKind, (keyof typeof import('./config.mjs').toolAccess)[]>>} */
export const recordSourceTools = Object.freeze({
  project_summary_history: ["list_project_summary_history"], bank_entry: ["list_bank_entries"], practice_answer_context: ["get_practice_answer_context"],
  resume: ["get_resume"], project: ["get_project"], project_material: ["list_project_materials"], application: ["get_application"],
  application_submission: ["get_application", "get_resume"], application_interview: ["list_application_interviews"], application_interview_questions: ["get_application_interview_questions"],
  interview: ["get_interview"], interview_turn: ["get_interview"], practice_session: ["list_practice_sessions"], practice_question: ["get_practice_question"],
  interview_review: ["get_interview_review"], notebook: ["get_notebook_entry"], ai_draft: ["get_ai_draft"], resume_diagnosis: ["get_resume_diagnosis"],
  jd_portrait: ["get_jd_portrait"], intro: ["get_intro"], interview_series: ["get_interview_series"], ai_workflow_context: ["get_ai_workflow_context"],
  review_card: ["get_review_card"], review_attempt: ["get_review_card"], review_submission: ["get_review_submission"],
});

const aiReads = kind => ["get_application", ...([pendingRead, "jd"].includes(kind) ? [] : ["get_resume"]), ...([pendingRead, "jd", "diagnosis"].includes(kind) ? [] : ["get_application_interview_questions"])];
const practiceReads = kind => kind === pendingRead || kind === "job" ? [] : kind === "project" ? project : kind === "interview" ? ["get_interview"] : [...project, "get_interview"];
const targetReads = kind => [...extraction, ...(kind === pendingRead || kind === "resume" ? [] : material)];
// An omitted input represents an unresolved legacy argument object. Include
// optional source permissions as well, before preceding steps can write.
export function workflowToolDependencies(name, input, artifactCreator, fileImportKind, probePracticeSource = false) {
  const unresolved = input === undefined;
  input ??= {};
  const reads = [...(dependencies[name] ?? [])];
  const sourceKind = selector(input, "source", "kind");
  const sourceMode = selector(input, "source", "mode");
  const kind = selector(input, "kind");
  if (name === "read_export_artifact") {
    if (["export_resume", "export_portfolio"].includes(artifactCreator)) reads.push(...MCP_JOB_OPERATIONS[artifactCreator]);
    // Known IDs are checked against their persisted creator by the server.
    // Unresolved sources still need both grants before preceding writes.
    else if (selector(input, "artifactId") !== pendingRead && typeof input.artifactId !== "string") reads.push(...portfolio, "get_resume_export_context");
  }
  if (name === "search_records_page") {
    const domains = unresolved ? null : selector(input, "domains");
    if (domains !== pendingRead) reads.push(...searchRequiredTools(Array.isArray(domains) ? domains.filter(domain => domain !== pendingRead) : domains));
  }
  if (Object.hasOwn(MCP_JOB_OPERATIONS, name)) reads.push(...jobRequiredTools(name, selector(input, "baselineCaptureKey") === pendingRead ? {} : input));
  if (unresolved && name === "capture_project_repository") reads.push("get_repository_capture");
  if (name === "create_resume_draft" && (unresolved || (input.source !== undefined && input.source !== pendingRead))) reads.push(...resumeDraft);
  if (name === "get_intro_generation_context" && sourceMode !== pendingRead) reads.push(...(sourceMode === "create" ? ["get_resume"] : sourceMode === "comment" ? ["get_intro"] : ["get_intro", "get_resume"]));
  if (name === "save_generated_intro") reads.push("get_intro_generation_context", "get_resume", ...(sourceMode === pendingRead || sourceMode === "create" ? [] : ["get_intro"]));
  if (["get_interview_series_context", "save_interview_series_result"].includes(name)) {
    reads.push(...(sourceKind === pendingRead || sourceKind === "create" ? ["get_resume"] : series));
    if (name === "save_interview_series_result") reads.push("get_interview_series_context");
  }
  if (["get_practice_generation_context", "save_generated_practice"].includes(name)) {
    reads.push(...practiceReads(sourceKind));
    if (name === "save_generated_practice") reads.push("get_practice_generation_context");
  }
  if (["get_career_workflow_context", "save_career_result"].includes(name)) {
    const unknownKind = sourceKind !== pendingRead && typeof sourceKind !== "string";
    const materialType = selector(input, "source", "material", "type");
    if (unknownKind || (sourceKind === "defense" && materialType !== pendingRead && materialType !== "text")) reads.push("get_resume");
    if (unknownKind || ["defense-drill", "salary-turn", "salary-finalize"].includes(sourceKind)) reads.push("get_career_record");
    if (name === "save_career_result") reads.push("get_career_workflow_context");
  }
  if (["get_file_import_context", "submit_file_import", "save_file_import", "preview_file_import"].includes(name)) {
    const target = name === "preview_file_import" ? fileImportKind : name === "save_file_import" ? kind : selector(input, "source", "target", "kind");
    reads.push(...targetReads(target));
    if (name !== "get_file_import_context") reads.push("get_file_import_context");
    if (name === "save_file_import") reads.push("preview_file_import");
  }
  if (name === "get_notebook_organization_context") reads.push("list_notebook_categories", ...(!unresolved && [undefined, pendingRead].includes(input.notebookId) ? [] : ["get_notebook_entry"]));
  if (name === "set_resume_avatar") reads.push("get_resume", "get_resume_avatar_context", ...([null, pendingRead].includes(selector(input, "uploadId")) ? [] : ["get_mcp_upload"]));
  if (["get_ai_workflow_context", "submit_ai_draft"].includes(name)) reads.push(...aiReads(kind));
  if (name === "read_record_section" && kind !== pendingRead) {
    const known = Object.hasOwn(recordSourceTools, kind);
    reads.push(...(known ? recordSourceTools[kind] : Object.values(recordSourceTools).flat()));
    if (!known || kind === "ai_workflow_context") reads.push(...aiReads(selector(input, "workflowKind")));
    if (!known || kind === "practice_answer_context") reads.push(...grading);
    if (!known) reads.push(...practiceSourceTools);
  }
  if (practiceQuestionField(name, input) && !probePracticeSource) reads.push(...practiceSourceTools);
  return [...new Set(reads)];
}
