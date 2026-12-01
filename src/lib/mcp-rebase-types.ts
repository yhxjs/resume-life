import * as z from "zod/v4";
import { APPLICATION_STAGES, APPLICATION_TERMINAL_STAGES } from "./applications-types";
import { mcpResumeProposalFields, mcpResumeRebaseModuleSchema } from "./mcp-resume-contract";
import { INTRO_KINDS, INTRO_MAX_SENTENCES, INTRO_MAX_TEXT_CHARS } from "./intro";
import { materialEditFields, materialTextSchema } from "./mcp-project-material-contract";
import { inputWithinBudget, MCP_INPUT_MAX_CHARS, RESUME_REBASE_MAX_RESOLUTION_CHARS } from "./mcp-input-budget";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const rebasePageShape = { offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), length: z.number().int().min(1).max(4000).optional(), expectedRevision: revision.optional() };
const page = z.strictObject(rebasePageShape).optional();
// Legacy JSON may have deep unknown fields. Returned pointers use entry indices,
// keeping the control flat and bounded independently of property-name lengths.
export const resumeReportDetailSchema = z.strictObject({ path: z.array(z.union([z.string().max(300), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)])).min(1).max(8192),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }).optional();
const choice = z.strictObject({ path: z.array(z.string().max(300)).max(30), take: z.enum(["base", "proposed", "current"]) });
const choices = z.array(choice).max(200).default([]);
// A 1,000-node proposal can omit up to 50 rows per module and 30 subitems
// per retained row. Across 30 modules, these and the explicit edits produce
// fewer than 10,000 conflicts even when every omitted item was edited.
const maxResumeChoices = 12_000;
const resumeChoices = z.array(choice).max(maxResumeChoices).default([]);
const resolutionSchema = z.strictObject({ choices, expectedRevision: revision.optional() });
const resumeResolutionSchema = resolutionSchema.extend({ choices: resumeChoices });
const terminalReason = z.string().refine(value => {
  const length = value.trim().length;
  return length > 0 && length <= 1000;
}, "终止原因去除首尾空白后须为 1 至 1000 字");
export const applicationEditFieldsSchema = z.strictObject({
  stage: z.enum(APPLICATION_STAGES).optional(), notes: z.string().max(20_000).optional(), jd: z.string().max(20_000).optional(),
  terminal_stage: z.enum(APPLICATION_TERMINAL_STAGES).optional(), terminal_reason: terminalReason.optional(),
  resume_id: id.nullable().optional(), resume_version_id: id.nullable().optional(),
}).refine(v => Object.keys(v).length > 0, "至少提供一个待修改字段");
// SDK 2.4 discovery expects an object schema. Conditional validation remains strict
// while every field is discoverable to Hosts without union-schema normalization.
function validateMode(input: { mode: string; expectedRevision?: string; baseToken?: string; proposed?: unknown; choices: unknown[] }, ctx: z.RefinementCtx) {
  if (input.mode === "capture" && (!input.expectedRevision || input.baseToken !== undefined || input.proposed !== undefined || input.choices.length)) ctx.addIssue({ code: "custom", message: "capture 需要 expectedRevision，不能携带 baseToken/proposed/choices" });
  if (input.mode === "rebase" && (!input.baseToken || input.proposed === undefined)) ctx.addIssue({ code: "custom", message: "rebase 需要 baseToken 和 proposed" });
}
const comparison = { mode: z.enum(["capture", "rebase"]), expectedRevision: revision.optional(), baseToken: revision.optional(), choices, page };
export const resumeRebaseInputSchema = z.strictObject({ ...comparison, choices: resumeChoices, resumeId: id, detail: resumeReportDetailSchema,
  proposed: z.strictObject({ ...mcpResumeProposalFields,
    modules: z.array(mcpResumeRebaseModuleSchema).max(30).default([]),
    // Compare the caller's exact historical title before normalizing a rename.
    title: z.string().refine(value => value.isWellFormed(), "名称必须是完整的 Unicode 文本")
      .refine(value => value.trim().length > 0 && value.trim().length <= 200).optional(),
  }).optional(),
}).superRefine(validateMode).superRefine((input, ctx) => {
  if (input.detail && !input.expectedRevision) ctx.addIssue({ code: "custom", message: "detail 需要 expectedRevision=currentRevision" });
});
export const applicationRebaseInputSchema = z.strictObject({ ...comparison, applicationId: id, proposed: applicationEditFieldsSchema.optional() }).superRefine(validateMode);
// Compare the original text before applying the formal edit contract. Trimming
// here would turn an unchanged historical title into a proposed rename.
export const materialRebaseFieldsSchema = z.strictObject({ ...materialEditFields,
  title: materialTextSchema.refine(value => value.trim().length > 0 && value.trim().length <= 200).optional(),
})
  .refine(v => Object.keys(v).length > 0, "至少提供一个待修改字段");
export const projectMaterialRebaseInputSchema = z.strictObject({ ...comparison, projectId: id, materialId: id,
  proposed: materialRebaseFieldsSchema.optional(),
}).superRefine(validateMode);
export const introRebaseSentenceSchema = z.strictObject({
  id: z.string().regex(/^(?:base:[0-9]+|new:[A-Za-z0-9._-]{1,80})$/), text: z.string().min(1).max(INTRO_MAX_TEXT_CHARS),
});
export const introRebaseInputSchema = z.strictObject({ ...comparison, introId: id, kind: z.enum(INTRO_KINDS),
  proposed: z.strictObject({ sentences: z.array(introRebaseSentenceSchema).min(1).max(INTRO_MAX_SENTENCES) }).optional(),
}).superRefine(validateMode);
export const applicationEditInputSchema = z.strictObject({ applicationId: id, expectedRevision: revision, fields: applicationEditFieldsSchema });
export const applicationPreviewInputSchema = applicationEditInputSchema.extend({ page });
export const applicationSaveInputSchema = applicationEditInputSchema.extend({ previewToken: revision, idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/) });
/** Data schemas: the main registrar supplies its standard ok/error/meta envelope. */
export const rebasePageOutputSchema = z.strictObject({ revision, encoding: z.literal("json/utf-16"), offset: z.number().int().nonnegative(), text: z.string(), totalLength: z.number().int().nonnegative(), nextOffset: z.number().int().nonnegative().nullable() });
export const applicationPreviewOutputSchema = rebasePageOutputSchema.extend({ previewToken: revision });
export const applicationSaveOutputSchema = z.strictObject({ id });
/** Import these data-only maps from output-schemas.ts; importing rebase-tools.ts there would create a registrar cycle. */
export const REBASE_OUTPUT_SCHEMAS = {
  preview_project_material_rebase: rebasePageOutputSchema, preview_intro_rebase: rebasePageOutputSchema,
  preview_resume_draft_rebase: rebasePageOutputSchema, preview_application_rebase: rebasePageOutputSchema,
  preview_application_edit: applicationPreviewOutputSchema, save_application_edit: applicationSaveOutputSchema,
};
const comparisonSchemas = {
  preview_project_material_rebase: projectMaterialRebaseInputSchema, preview_intro_rebase: introRebaseInputSchema,
  preview_resume_draft_rebase: resumeRebaseInputSchema, preview_application_rebase: applicationRebaseInputSchema,
};
export const REBASE_INPUT_SCHEMAS = {
  ...comparisonSchemas,
  preview_application_edit: applicationPreviewInputSchema, save_application_edit: applicationSaveInputSchema,
};

// Zod checks array length after parsing its elements. Bound these flat controls
// first so malformed paths cannot allocate an unbounded set of parse errors.
function boundedControlPath(value: unknown, otherField: "take" | "offset", maxLength: number): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const key in value) {
    if (Object.hasOwn(value, key) && key !== "path" && key !== otherField) return false;
  }
  const path = (value as Record<string, unknown>).path;
  if (!Array.isArray(path) || path.length > maxLength) return false;
  for (const component of path) {
    if (typeof component === "string" && component.length <= 300) continue;
    if (otherField === "offset" && Number.isSafeInteger(component) && component >= 0) continue;
    return false;
  }
  return true;
}

/** A resolution and its continuation both resend the original proposal. Keep
 * their strictly validated controls out of the proposal's transport budget. */
export function toolInputWithinBudget(name: string, args: Record<string, unknown>): boolean {
  const draftPreview = name === "preview_resume_draft_edit";
  if (!draftPreview && !Object.hasOwn(comparisonSchemas, name)) return inputWithinBudget(args);
  const { page: paging, detail: selectedDetail, ...comparison } = args;
  if (paging !== undefined && (!inputWithinBudget(paging, 4, 128) || !page.safeParse(paging).success)) return false;
  if (selectedDetail !== undefined && ((!draftPreview && name !== "preview_resume_draft_rebase") || !boundedControlPath(selectedDetail, "offset", 8192)
    || !resumeReportDetailSchema.safeParse(selectedDetail).success || !inputWithinBudget(selectedDetail, 8196, MCP_INPUT_MAX_CHARS))) return false;
  if (comparison.mode !== "rebase") return inputWithinBudget(comparison);
  const { choices: selected, expectedRevision, ...proposal } = comparison;
  const resolution = { choices: selected, expectedRevision };
  // A choice has a container, take, and path of up to 30 components. Escape-heavy
  // 100-character row/subitem IDs can recur in multiple distinct conflict paths.
  const resume = name === "preview_resume_draft_rebase";
  if (Array.isArray(selected) && selected.length > (resume ? maxResumeChoices : 200)) return false;
  // Only the fixed-depth resolution shape may use the larger JSON serialization budget.
  return inputWithinBudget(proposal) && (!Array.isArray(selected) || selected.every(value => boundedControlPath(value, "take", 30)))
    && (resume ? resumeResolutionSchema : resolutionSchema).safeParse(resolution).success
    && inputWithinBudget(resolution, 3 + 33 * (resume ? maxResumeChoices : 200), resume ? RESUME_REBASE_MAX_RESOLUTION_CHARS : MCP_INPUT_MAX_CHARS);
}
export type ResumeRebaseInput = z.output<typeof resumeRebaseInputSchema>;
export type ApplicationRebaseInput = z.output<typeof applicationRebaseInputSchema>;
export type ApplicationEditInput = z.output<typeof applicationEditInputSchema>;
export type ProjectMaterialRebaseInput = z.output<typeof projectMaterialRebaseInputSchema>;
export type IntroRebaseInput = z.output<typeof introRebaseInputSchema>;
