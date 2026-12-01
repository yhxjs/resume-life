import * as z from "zod/v4";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import type { McpTools } from "./tools";
import { requireReads } from "./source-access";
import { read, edit, json } from "./records";
import { previewResumeDraftRebase, previewApplicationRebase, previewApplicationEdit, saveApplicationEdit } from "@/lib/mcp-rebase";
import { resumeRebaseInputSchema, applicationRebaseInputSchema, applicationPreviewInputSchema, applicationSaveInputSchema } from "@/lib/mcp-rebase-types";
import { projectMaterialRebaseInputSchema, introRebaseInputSchema } from "@/lib/mcp-rebase-types";
import { previewProjectMaterialRebase, previewIntroRebase } from "@/lib/mcp-rebase-content";

export const REBASE_TOOL_ACCESS = { preview_project_material_rebase: "read", preview_intro_rebase: "read", preview_resume_draft_rebase: "read", preview_application_rebase: "read", preview_application_edit: "read", save_application_edit: "write" } as const;
export { REBASE_INPUT_SCHEMAS, REBASE_OUTPUT_SCHEMAS } from "@/lib/mcp-rebase-types";
export const REBASE_READ_DEPENDENCIES = {
  preview_project_material_rebase: ["get_project", "list_project_materials", "get_project_material_context"],
  preview_intro_rebase: ["get_intro"],
  preview_resume_draft_rebase: ["get_resume_draft_context", "get_resume"],
  preview_application_rebase: ["get_application"], preview_application_edit: ["get_application"], save_application_edit: ["get_application", "preview_application_edit"],
} as const;
/** Minimal registrar shared by the server and isolated domain tests. */
export interface RebaseRegistrar {
  permits: McpTools["permits"];
  register<T extends z.ZodType>(name: keyof typeof REBASE_TOOL_ACCESS, config: { title: string; description: string; inputSchema: T; annotations: ToolAnnotations },
    run: (input: z.output<T>) => Promise<CallToolResult>): void;
}
export function registerRebaseTools(tools: RebaseRegistrar) {
  tools.register("preview_project_material_rebase", { title: "三方比较项目材料", annotations: read, inputSchema: projectMaterialRebaseInputSchema,
    description: "先以 revisionOnly:true 读 get_project_material_context，将紧凑结果的 sourceRevision 传给 capture 的 expectedRevision，完整读取目标材料和服务端 base。rebase 合并 title/content/filename。冲突用 choices+expectedRevision=currentRevision 明确选择。来源元数据不可伪造。prepared 指向已有材料预览，随后正式保存复核修订。" }, async input => {
    requireReads(tools, "get_project", "list_project_materials", "get_project_material_context"); return json(previewProjectMaterialRebase(input));
  });
  tools.register("preview_intro_rebase", { title: "三方比较自我介绍句子", annotations: read, inputSchema: introRebaseInputSchema,
    description: "先读 get_intro，用所选 kind 的 revision capture 服务端 base。proposed.sentences 为完整 {id,text} 列表，沿用捕获的 base: ID，新增用唯一 new: ID，省略即删除。支持句子改写/排序/重复文本；对应不明确时需整组选择。choices 需 expectedRevision=currentRevision；prepared 复用已有预览与保存及点评规则。" }, async input => {
    requireReads(tools, "get_intro"); return json(previewIntroRebase(input));
  });
  tools.register("preview_resume_draft_rebase", { title: "三方比较简历草稿", annotations: read, inputSchema: resumeRebaseInputSchema,
    description: "先以 revisionOnly=true 读 get_resume_draft_context，用 sourceRevision 作为 capture 的 expectedRevision 冻结服务端 base；rebase 提交 baseToken 和所选模块完整 proposed。返回分页 original/proposed/current、稳定 ID 冲突及 safeProposal。大型 capture 和比较报告以 representation=references 返回详情路径，重发原参数并附加 detail、expectedRevision=currentRevision 读取，各详情按 nextOffset 继续。choices 需 currentRevision；prepared 是下一步预览参数。" }, async input => {
    requireReads(tools, "get_resume_draft_context", "get_resume"); return json(previewResumeDraftRebase(input));
  });
  tools.register("preview_application_rebase", { title: "三方比较投递字段", annotations: read, inputSchema: applicationRebaseInputSchema,
    description: "先读 get_application，用 capture+application.revision 固定 base。rebase 对备注/JD/阶段及发布版本绑定三方比较。阶段与终止信息、简历与版本绑定作为耦合字段；冲突需 choices+currentRevision 明确选择，随后重新预览。" }, async input => {
    requireReads(tools, "get_application"); return json(previewApplicationRebase(input));
  });
  tools.register("preview_application_edit", { title: "预览投递字段修改", annotations: read, inputSchema: applicationPreviewInputSchema,
    description: "使用最新投递 revision 预览 fields；复用投递领域校验与规范化，返回分页实际值和 previewToken。全部业务写入回滚，正式投递快照不改变。" }, async ({ page, ...input }) => {
    requireReads(tools, "get_application"); return json(previewApplicationEdit(input, page));
  });
  tools.register("save_application_edit", { title: "保存已预览的投递字段", annotations: edit, inputSchema: applicationSaveInputSchema,
    description: "原样重发预览的 fields、expectedRevision、previewToken 与幂等键。并发变化需重新比较/预览；断线重试同键同参，恢复后旧回执失效；首次投递快照保持固定。" }, async input => {
    requireReads(tools, "get_application", "preview_application_edit");
    return json(saveApplicationEdit(input));
  });
}
