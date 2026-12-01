import { expect, type APIRequestContext } from "@playwright/test";
import { WORKSPACE_BINDING_HEADER } from "../../src/lib/data-generation-contract";

export async function getWorkspaceBinding(request: APIRequestContext): Promise<string> {
  const response = await request.get("/api/resumes");
  expect(response.status()).toBe(200);
  const binding = response.headers()[WORKSPACE_BINDING_HEADER.toLowerCase()] ?? "";
  expect(binding).toMatch(/^[a-f0-9]{64}$/);
  return binding;
}
