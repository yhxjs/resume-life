import { ResumeEditor } from "@/components/resume/resume-editor";
import { mcpWorkspaceBinding } from "@/lib/mcp-runtime";
import { LoadError } from "@/components/common/ui-bits";
import { WORKSPACE_BINDING_CONFLICT_MESSAGE, WORKSPACE_BINDING_QUERY } from "@/lib/data-generation-contract";

export default async function ResumeEditorPage({ params, searchParams }: PageProps<"/resumes/[id]">) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const binding = mcpWorkspaceBinding();
  const requested = query[WORKSPACE_BINDING_QUERY];
  if (requested !== undefined && requested !== binding) return <LoadError message={WORKSPACE_BINDING_CONFLICT_MESSAGE} />;
  return <ResumeEditor key={`${binding}:${id}`} id={id} binding={binding} />;
}
