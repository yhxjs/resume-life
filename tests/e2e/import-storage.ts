import type { APIRequestContext } from "@playwright/test";
import { resumeImportSessionKey } from "../../src/lib/browser-draft-keys";
import { getWorkspaceBinding } from "./workspace-binding";

export async function importStorageKey(request: APIRequestContext) {
  return resumeImportSessionKey(await getWorkspaceBinding(request));
}
