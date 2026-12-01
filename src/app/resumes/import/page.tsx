import { connection } from "next/server";
import { LoadError } from "@/components/common/ui-bits";
import { WORKSPACE_BINDING_CONFLICT_MESSAGE, WORKSPACE_BINDING_QUERY } from "@/lib/data-generation-contract";
import { mcpWorkspaceBinding } from "@/lib/mcp-runtime";
import ImportEditor from "./import-editor";

export default async function ImportPage({ searchParams }: PageProps<"/resumes/import">) {
  await connection();
  const binding = mcpWorkspaceBinding();
  const requested = (await searchParams)[WORKSPACE_BINDING_QUERY];
  if (requested !== undefined && requested !== binding) return <LoadError message={WORKSPACE_BINDING_CONFLICT_MESSAGE} />;
  return <ImportEditor key={binding} binding={binding} />;
}
