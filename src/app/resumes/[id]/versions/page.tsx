import { ResumeVersionsPage } from "@/components/resume/resume-versions-page";
import { mcpWorkspaceBinding } from "@/lib/mcp-runtime";
import { LoadError } from "@/components/common/ui-bits";
import { WORKSPACE_BINDING_CONFLICT_MESSAGE, WORKSPACE_BINDING_QUERY } from "@/lib/data-generation-contract";

export default async function Page({ params, searchParams }: PageProps<"/resumes/[id]/versions">) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const binding = mcpWorkspaceBinding();
  const requested = query[WORKSPACE_BINDING_QUERY];
  if (requested !== undefined && requested !== binding) return <LoadError message={WORKSPACE_BINDING_CONFLICT_MESSAGE} />;
  return <ResumeVersionsPage key={`${binding}:${id}`} resumeId={id} binding={binding} />;
}
