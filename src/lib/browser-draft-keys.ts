import { parseCanonicalStoredId } from "./id-parsing";

export const RESUME_IMPORT_SESSION_KEY = "resume-life:resume-import:v1";
export const RESUME_IMPORT_WORKSPACE_PREFIX = "resume-life:resume-import:v2:";
const legacyEditorPrefix = "resume-life:draft:";
const editorWorkspacePrefix = legacyEditorPrefix + "v2:";
const bindingPattern = /^[a-f0-9]{64}$/;
export type RecoverableResumeDraft = { key: string; binding: string | null; resumeId: string | null };

export function listRecoverableResumeDrafts(currentBinding: string | undefined): RecoverableResumeDraft[] {
  const drafts: RecoverableResumeDraft[] = [];
  const knownWorkspace = currentBinding !== undefined && bindingPattern.test(currentBinding);
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (!key) continue;
    let binding: string | null = null, resumeId: string | null = null;
    if (key.startsWith(editorWorkspacePrefix)) {
      const [owner, id, extra] = key.slice(editorWorkspacePrefix.length).split(":");
      if (!owner || id === undefined || extra !== undefined) continue;
      binding = owner;
      resumeId = id;
    } else if (key.startsWith(RESUME_IMPORT_WORKSPACE_PREFIX)) {
      binding = key.slice(RESUME_IMPORT_WORKSPACE_PREFIX.length);
    } else if (key.startsWith(legacyEditorPrefix)) {
      resumeId = key.slice(legacyEditorPrefix.length);
    } else if (key !== RESUME_IMPORT_SESSION_KEY) {
      continue;
    }
    if (resumeId !== null && Number.isNaN(parseCanonicalStoredId(resumeId))) continue;
    if (binding !== null && (!knownWorkspace || !bindingPattern.test(binding) || binding === currentBinding)) continue;
    drafts.push({ key, binding, resumeId });
  }
  return drafts;
}
export function resumeImportSessionKey(binding: string): string {
  if (!bindingPattern.test(binding)) throw new Error("无法确认导入暂存所属工作区");
  return RESUME_IMPORT_WORKSPACE_PREFIX + binding;
}
export const SALARY_CREATION_STORAGE_KEY = "resume-life:salary-creation:v1";
