import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_GENERATION_META, WORKSPACE_BINDING_CONFLICT_CODE, WORKSPACE_BINDING_HEADER, WORKSPACE_BINDING_META } from "../data-generation-contract";

function pageDocument(generation: string, binding?: string) {
  return { querySelector: (selector: string) => {
    if (selector === `meta[name="${DATA_GENERATION_META}"]`) return { content: generation };
    if (binding && selector === `meta[name="${WORKSPACE_BINDING_META}"]`) return { content: binding };
    return null;
  } };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe("客户端数据世代", () => {
  it("恢复重试独立核对并使用已授权身份，普通请求保持原文档世代和绑定", async () => {
    const oldBinding = "a".repeat(64);
    const newBinding = "b".repeat(64);
    vi.stubGlobal("document", pageDocument("before-restore", oldBinding));
    vi.stubGlobal("window", { location: { search: `?mcpWorkspaceBinding=${oldBinding}` } });
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const { apiFetch, backupWorkspaceFetch } = await import("@/lib/api-fetch");
    await apiFetch("/api/projects");
    const { signal } = new AbortController();
    await backupWorkspaceFetch("/api/backup/stats", { cache: "no-store", signal });
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).has("X-Resume-Life-Data-Generation")).toBe(false);
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).has("X-Resume-Life-Workspace-Binding")).toBe(false);
    const headers = { "X-Resume-Life-Data-Generation": "after-restore", "X-Resume-Life-Workspace-Binding": newBinding };
    const body = new Blob(["backup"]);
    await backupWorkspaceFetch("/api/backup/restore", { method: "POST", headers, body, signal });
    expect(fetch.mock.calls[2]![1]).toMatchObject({ method: "POST", headers, body, signal });
    await apiFetch("/api/projects");
    const documentHeaders = new Headers(fetch.mock.calls[3]![1]?.headers);
    expect(documentHeaders.get("X-Resume-Life-Data-Generation")).toBe("before-restore");
    expect(documentHeaders.get("X-Resume-Life-Workspace-Binding")).toBe(oldBinding);
  });

  it("按工作区冲突代码生成恢复导航文案", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Workspace changed", code: "WORKSPACE_BINDING_CONFLICT" }, { status: 409 })));
    const { jsonFetch } = await import("@/lib/fetcher");
    const { WORKSPACE_BINDING_CONFLICT_MESSAGE } = await import("@/lib/data-generation-contract");
    await expect(jsonFetch("/api/resumes/1")).rejects.toMatchObject({ message: WORKSPACE_BINDING_CONFLICT_MESSAGE, status: 409 });
  });

  it("目录操作固定的绑定与文档绑定冲突时不发送请求", async () => {
    const binding = "a".repeat(64);
    vi.stubGlobal("window", { location: { search: `?mcpWorkspaceBinding=${"b".repeat(64)}` } });
    vi.stubGlobal("document", pageDocument("initial"));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { jsonFetch } = await import("@/lib/fetcher");
    await expect(jsonFetch("/api/resumes/1", {
      method: "DELETE", headers: { "X-Resume-Life-Workspace-Binding": binding },
    })).rejects.toMatchObject({ status: 409 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("仅读取旧导入链接的参数不会将其固定到文档", async () => {
    const binding = "a".repeat(64);
    const location = { search: `?mcpWorkspaceBinding=${binding}` };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("document", pageDocument("initial"));
    const { documentWorkspaceBinding } = await import("../api-fetch");
    expect(documentWorkspaceBinding()).toBe(binding);
    location.search = "";
    expect(documentWorkspaceBinding()).toBeUndefined();
  });

  it("任务跳转绑定随实际读取发送，并在 SPA 导航后保持原工作区", async () => {
    const binding = "a".repeat(64);
    const location = { search: `?version=7&mcpWorkspaceBinding=${binding}` };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("document", pageDocument("after-restore"));
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const { apiFetch, workspaceHref } = await import("@/lib/api-fetch");
    await apiFetch("/api/resumes/1/versions");
    location.search = "";
    const href = workspaceHref("/resumes/1?version=7#module=work");
    expect(href).toBe(`/resumes/1?version=7&mcpWorkspaceBinding=${binding}#module=work`);
    await apiFetch("/api/resumes/1/versions/7", { headers: { "X-Custom": "value" } });
    for (const call of fetch.mock.calls) {
      const headers = new Headers((call as unknown as [string, RequestInit])[1].headers);
      expect(headers.get("X-Resume-Life-Workspace-Binding")).toBe(binding);
      expect(headers.get("X-Resume-Life-Data-Generation")).toBe("after-restore");
    }
    vi.stubGlobal("document", pageDocument("fresh-document"));
    expect(workspaceHref("/resumes/1?version=7#module=work")).toBe("/resumes/1?version=7#module=work");
    location.search = new URL(href, "http://localhost").search;
    await apiFetch("/api/resumes/1");
    const headers = new Headers((fetch.mock.calls.at(-1) as unknown as [string, RequestInit])[1].headers);
    expect(headers.get("X-Resume-Life-Workspace-Binding")).toBe(binding);
    expect(headers.get("X-Resume-Life-Data-Generation")).toBe("fresh-document");
  });

  it("工作区参数与打印页文档冲突时阻止读取和保存，去掉参数也不会采用另一身份", async () => {
    const binding = "a".repeat(64), other = "b".repeat(64);
    const location = { search: `?mcpWorkspaceBinding=${other}` };
    vi.stubGlobal("document", pageDocument("initial", binding));
    vi.stubGlobal("window", { location });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const { apiFetch, bindDocumentWorkspace } = await import("../api-fetch");
    for (const method of ["GET", "PATCH"]) {
      const response = await apiFetch("/api/resumes/1", { method });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: WORKSPACE_BINDING_CONFLICT_CODE });
    }
    expect(() => bindDocumentWorkspace(other)).toThrow();
    expect(fetch).not.toHaveBeenCalled();
    location.search = "";
    await apiFetch("/api/resumes/1/export");
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(binding);
  });

  it("JSON 请求固定文档世代，不从后台响应或后续 DOM 更新采用新世代", async () => {
    const meta = { content: "before-restore" };
    vi.stubGlobal("document", { querySelector: () => meta });
    const fetch = vi.fn(async () => Response.json({ ok: true }, { headers: { "X-Resume-Life-Data-Generation": "after-restore" } }));
    vi.stubGlobal("fetch", fetch);
    const { jsonFetch } = await import("@/lib/fetcher");
    await jsonFetch("/api/projects");
    meta.content = "after-restore";
    await jsonFetch("/api/projects/1", { method: "DELETE" });
    for (const call of fetch.mock.calls) {
      expect(new Headers((call as unknown as [string, RequestInit])[1].headers).get("X-Resume-Life-Data-Generation")).toBe("before-restore");
    }
  });

  it("流式写入也携带文档世代并保留调用方头", async () => {
    vi.stubGlobal("document", { querySelector: () => ({ content: "initial" }) });
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const { fetchSse } = await import("@/lib/fetch-sse");
    await fetchSse("/api/projects/1/summarize", { headers: { "X-Custom": "value" }, body: {} });
    const headers = new Headers((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers);
    expect(headers.get("X-Resume-Life-Data-Generation")).toBe("initial");
    expect(headers.get("X-Custom")).toBe("value");
  });

  it("文件请求保留 FormData、取消信号和原始响应，不设置 multipart 边界", async () => {
    vi.stubGlobal("document", { querySelector: () => ({ content: "initial" }) });
    const response = new Response("attachment");
    const fetch = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetch);
    const { apiFetch } = await import("@/lib/api-fetch");
    const body = new FormData();
    body.set("file", new Blob(["data"]), "test.txt");
    const { signal } = new AbortController();
    expect(await apiFetch("/api/upload", { method: "POST", body, signal })).toBe(response);
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.body).toBe(body);
    expect(init.signal).toBe(signal);
    expect(new Headers(init.headers).has("Content-Type")).toBe(false);
    expect(new Headers(init.headers).get("X-Resume-Life-Data-Generation")).toBe("initial");
  });

  it.each(["/api/auth/login", "https://external.example/api/upload", "//external.example/api/upload"])("不向 %s 附加文档世代", async (url) => {
    vi.stubGlobal("document", { querySelector: () => ({ content: "initial" }) });
    vi.stubGlobal("window", { location: { search: `?mcpWorkspaceBinding=${"a".repeat(64)}` } });
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const { apiFetch } = await import("@/lib/api-fetch");
    await apiFetch(url, { method: "POST" });
    expect(new Headers((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).has("X-Resume-Life-Data-Generation")).toBe(false);
    expect(new Headers((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).has("X-Resume-Life-Workspace-Binding")).toBe(false);
  });
});
