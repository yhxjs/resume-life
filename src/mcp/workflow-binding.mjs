/** Transport metadata, outside business arguments and their idempotency hashes. */
export const WORKFLOW_BINDING_META = "resume-life/workspaceBinding";
export const WORKFLOW_BINDING_VERSION = 1;
export const WORKFLOW_RECEIPT_ONLY_META = "resume-life/receiptOnly";
export const WORKFLOW_RECEIPT_REPLAY_VERSION = 1;
export const WORKFLOW_RECEIPT_MISSING = "工作流请求尚未提交";

// Explicit receipt contracts: adding a write capability alone must not enable automatic replay.
// The discovery integration test checks these against the server's actual input schemas.
export const WORKFLOW_WRITE_TOOLS = Object.freeze([
  "begin_mcp_upload", "extract_uploaded_file", "submit_file_import", "save_file_import",
  "create_resume_template", "save_resume_template", "set_resume_avatar",
  "create_application", "create_preparation_task", "schedule_application_interview", "submit_ai_draft",
  "submit_review", "bookmark_practice_question", "save_notebook_note", "save_generated_practice",
  "create_practice_session", "submit_practice_answer", "save_intro_edit", "create_project", "add_project_material",
  "start_mock_interview", "answer_mock_interview", "finish_mock_interview", "save_interview_series_result",
  "answer_series_interview", "finish_series_interview", "save_generated_intro", "save_intro_comments",
  "save_project_summary", "save_interview_training_result", "create_resume_draft", "save_resume_draft_edit",
  "save_resume_layout", "save_diagnosis_adoption", "publish_resume_version", "branch_resume_version", "export_resume",
  "save_bank_import", "create_notebook_category", "rename_notebook_category", "move_notebook_entry",
  "save_repository_evidence_update", "save_project_material_edit", "capture_project_repository", "save_repository_evidence",
  "save_jargon_result", "export_portfolio", "save_career_result", "save_application_edit",
]);
