import { DATA_GENERATION_HEADER, DATA_GENERATION_META, WORKSPACE_BINDING_CONFLICT_CODE, WORKSPACE_BINDING_CONFLICT_MESSAGE, WORKSPACE_BINDING_HEADER, WORKSPACE_BINDING_META, WORKSPACE_BINDING_QUERY } from "./data-generation-contract";

const generations = new WeakMap<Document, string>();
const workspaceBindings = new WeakMap<Document, string>();

/** 恢复使用文件校验或用户重新核对时固定的工作区身份，独立于文档世代。 */
export function backupWorkspaceFetch(url: "/api/backup/stats" | "/api/backup/restore", init?: RequestInit): Promise<Response> {
  return fetch(url, init);
}

/** 世代属于当前文档；后台响应或 SPA 刷新不能替旧页面采用恢复后的身份。 */
export function documentDataGeneration(): string | undefined {
  if (typeof document === "undefined") return undefined;
  const generation = generations.get(document)
    ?? document.querySelector<HTMLMetaElement>(`meta[name="${DATA_GENERATION_META}"]`)?.content;
  if (generation) generations.set(document, generation);
  return generation;
}

function requestedWorkspaceBinding(): string | undefined {
  return typeof window === "undefined" ? undefined : new URLSearchParams(window.location.search).get(WORKSPACE_BINDING_QUERY) ?? undefined;
}

export function documentWorkspaceBinding(): string | undefined {
  if (typeof document === "undefined" || typeof window === "undefined") return undefined;
  const binding = workspaceBindings.get(document)
    ?? document.querySelector<HTMLMetaElement>(`meta[name="${WORKSPACE_BINDING_META}"]`)?.content;
  if (binding !== undefined) workspaceBindings.set(document, binding);
  return binding ?? requestedWorkspaceBinding();
}

/** 固定服务端页面给出的身份，让无查询参数的直接入口与后续导航使用同一工作区。 */
export function bindDocumentWorkspace(binding: string): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const current = documentWorkspaceBinding();
  const requested = requestedWorkspaceBinding();
  if ((current !== undefined && current !== binding) || (requested !== undefined && requested !== binding)) {
    throw new Error(WORKSPACE_BINDING_CONFLICT_MESSAGE);
  }
  workspaceBindings.set(document, binding);
}

/** Keep the identity of a displayed record when a link is opened in a fresh document. */
export function workspaceHref(path: `/${string}`, binding: string | null | undefined = documentWorkspaceBinding()): string {
  if (binding == null) return path;
  const url = new URL(path, "http://localhost");
  url.searchParams.set(WORKSPACE_BINDING_QUERY, binding);
  return url.pathname + url.search + url.hash;
}

export function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!url.startsWith("/api/") || url.startsWith("/api/auth/")) return fetch(url, init);
  const generation = documentDataGeneration();
  const binding = documentWorkspaceBinding();
  if (!generation && binding === undefined) return fetch(url, init);
  const headers = new Headers(init?.headers);
  if (generation) headers.set(DATA_GENERATION_HEADER, generation);
  if (binding !== undefined) {
    const target = headers.get(WORKSPACE_BINDING_HEADER);
    const requested = requestedWorkspaceBinding();
    if ((target !== null && target !== binding) || (requested !== undefined && requested !== binding)) {
      return Promise.resolve(Response.json({ error: WORKSPACE_BINDING_CONFLICT_MESSAGE, code: WORKSPACE_BINDING_CONFLICT_CODE }, { status: 409 }));
    }
    workspaceBindings.set(document, binding);
    headers.set(WORKSPACE_BINDING_HEADER, binding);
  }
  return fetch(url, { ...init, headers });
}
