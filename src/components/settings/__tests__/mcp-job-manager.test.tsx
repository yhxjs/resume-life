// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpJobManager } from "../mcp-job-manager";
import { HttpError } from "@/lib/fetcher";
import { WORKSPACE_BINDING_CONFLICT_CODE } from "@/lib/data-generation-contract";
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/fetcher", async importActual => ({ ...await importActual<typeof import("@/lib/fetcher")>(), jsonFetch: mocks.fetch }));
const id = "a".repeat(64), time = "2026-11-26T00:00:00.000Z";
const metadata = { jobId: id, operation: "export_resume", status: "running", createdAt: time, updatedAt: time, lastHeartbeatAt: time, elapsedMs: 1000,
  progress: { phase: "waiting_resource", completed: 0, total: null, unit: "files" } };
const job = { ...metadata, resultState: "not_completed", guidance: "等待实际进度", expiresAt: null };
const binding = "b".repeat(64);
const page = { binding, items: [metadata], nextCursor: null };
const detail = { binding, job, result: null, resultError: null, download: null };
beforeEach(() => { mocks.fetch.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
async function open() {
  render(<McpJobManager />); expect(mocks.fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开任务管理" })); await screen.findByText(/等待可用资源/);
}
it("loads on demand, filters, pages, and keeps stale responses from replacing a newer selection", async () => {
  mocks.fetch.mockResolvedValueOnce({ ...page, nextCursor: "12" }); await open();
  const old = Promise.withResolvers(); mocks.fetch.mockReturnValueOnce(old.promise);
  fireEvent.click(screen.getByRole("button", { name: "下一页任务" }));
  const signal = mocks.fetch.mock.calls.at(-1)?.[1].signal as AbortSignal;
  mocks.fetch.mockResolvedValueOnce({ items: [], nextCursor: null });
  fireEvent.change(screen.getByLabelText("筛选任务状态"), { target: { value: "failed" } });
  await screen.findByText("没有符合条件的任务。"); expect(signal.aborted).toBe(true);
  expect(mocks.fetch.mock.calls.at(-1)?.[0]).toContain("status=failed"); expect(mocks.fetch.mock.calls.at(-1)?.[0]).not.toContain("cursor");
  await act(async () => old.resolve(page)); expect(screen.queryByText(/等待可用资源/)).toBeNull();
});
it.each([null, 80])("shows completed files in the list and detail when total is %s", async total => {
  const progress = { phase: "reading", completed: 37, total, unit: "files" };
  const reading = { ...job, operation: "capture_project_repository", progress };
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail")
    ? { ...detail, job: reading } : { ...page, items: [reading] }));
  render(<McpJobManager />);
  fireEvent.click(screen.getByRole("button", { name: "打开任务管理" }));
  const count = total === null ? "37 个文件" : "37/80 个文件";
  await screen.findByText(`读取材料 · ${count}`);
  fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
  await screen.findByText(`最近阶段：读取材料 · ${count}`);
});
it("keeps a sparse filtered page navigable until the older results are reached", async () => {
  mocks.fetch.mockResolvedValueOnce(page);
  await open();
  mocks.fetch.mockResolvedValueOnce({ ...page, items: [], nextCursor: "42" });
  fireEvent.change(screen.getByLabelText("筛选任务状态"), { target: { value: "failed" } });
  await screen.findByText("本页没有符合条件的任务，可继续查看更早的任务。");
  mocks.fetch.mockResolvedValueOnce({ ...page, items: [{ ...metadata, status: "failed" }] });
  fireEvent.click(screen.getByRole("button", { name: "下一页任务" }));
  await screen.findByRole("button", { name: "查看任务详情" });
  const params = new URL(mocks.fetch.mock.calls.at(-1)?.[0], "http://localhost").searchParams;
  expect(params.get("cursor")).toBe("42");
  expect(params.get("status")).toBe("failed");
  expect(screen.queryByRole("button", { name: "下一页任务" })).toBeNull();
});
it("requires explicit cancellation and refreshes the actual final state", async () => {
  mocks.fetch.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "POST") return Promise.resolve({ ...job, status: "succeeded" });
    return Promise.resolve(url.includes("view=detail") ? detail : page);
  });
  await open(); fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
  fireEvent.click(await screen.findByRole("button", { name: "取消此任务" }));
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "确认取消任务" }));
  await screen.findByText("已处理取消请求，请查看任务最终状态。");
  expect(mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1].body).toBe(JSON.stringify({ action: "cancel", jobId: id, binding }));
});
it("keeps the selected workspace binding when a refresh lists jobs from a different database", async () => {
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail") ? detail : page));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
  fireEvent.click(await screen.findByRole("button", { name: "取消此任务" }));
  const replacementBinding = "c".repeat(64);
  mocks.fetch.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "POST" || url.includes("view=detail")) return Promise.reject(new Error("工作区已切换"));
    return Promise.resolve({ ...page, binding: replacementBinding });
  });
  fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
  await screen.findByText("工作区已切换");
  const request = mocks.fetch.mock.calls.findLast(([url]) => url.includes("view=detail"));
  expect(new URL(request?.[0], "http://localhost").searchParams.get("binding")).toBe(binding);
  fireEvent.click(screen.getByRole("button", { name: "确认取消任务" }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  expect(JSON.parse(mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1].body)).toEqual({ action: "cancel", jobId: id, binding });
});
it("shows artifact download and formal data entry, and distinguishes an expired result", async () => {
  const directoryHref = `/resumes?mcpWorkspaceBinding=${binding}`;
  const completed = { ...job, status: "succeeded", resultState: "expired", expiresAt: time, record: { href: directoryHref, label: "查看正式简历列表" } };
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail")
    ? { ...detail, job: completed, result: { artifactId: id }, resultError: "缓存结果已过期", download: null } : { items: [completed], nextCursor: null }));
  await open(); fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
  await screen.findByText(/结果：已过期/); expect(screen.getByRole("link", { name: "查看正式简历列表" }).getAttribute("href")).toBe(directoryHref);
  expect(screen.queryByRole("button", { name: "取消此任务" })).toBeNull();
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail") ? { ...detail, job: { ...completed, resultState: "available" },
    download: { href: `/api/settings/mcp/manage?view=download&jobId=${id}`, filename: "合成.md", byteLength: 100 } } : { items: [completed], nextCursor: null }));
  fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
  expect((await screen.findByRole("link", { name: "下载 合成.md（100 字节）" })).getAttribute("href")).toContain("view=download");
});
it.each([{ status: "cancelled", label: "已取消", errorCode: "CANCELLED" }, { status: "failed", label: "失败", errorCode: "TIMEOUT" }])(
  "shows the matching committed export while retaining the $status job outcome", async ({ status, label, errorCode }) => {
    const terminal = { ...job, status, errorCode, resultState: "available", guidance: "相同请求已有已提交结果。", expiresAt: time };
    const download = { href: `/api/settings/mcp/manage?view=download&jobId=${id}&binding=${binding}`, filename: "late.md", byteLength: 100 };
    mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail")
      ? { ...detail, job: terminal, result: { artifactId: id }, download } : { ...page, items: [terminal] }));
    await open();
    fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
    await screen.findByRole("heading", { name: `简历导出 · ${label}` });
    expect(screen.getByText(new RegExp(`错误：${errorCode}`))).toBeTruthy();
    expect(screen.getByText(/结果：可读取/)).toBeTruthy();
    expect(screen.getByText("相同请求已有已提交结果。")).toBeTruthy();
    expect(screen.getByRole("link", { name: "下载 late.md（100 字节）" }).getAttribute("href")).toBe(download.href);
    expect(screen.getByText("查看任务结果与读取入口")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "取消此任务" })).toBeNull();
  },
);
it("submits only the reviewed cache token and discards a stale preview on conflict", async () => {
  const preview = { totalBytes: 100, policy: { maxBytes: 10000, ttlHours: 168 }, candidates: [{ kind: "job", id, reason: "expired", bytes: 100 }], remainingCandidates: 0, previewToken: "b".repeat(64) };
  mocks.fetch.mockImplementation((url: string, init?: RequestInit) => init?.method === "POST" ? Promise.reject(new Error("缓存清理预览已变化，请重新读取")) : Promise.resolve(url.includes("view=cache") ? preview : page));
  await open(); fireEvent.click(screen.getByRole("button", { name: "预览缓存清理" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认清理这批缓存" }));
  await screen.findByRole("alert"); expect(screen.queryByLabelText("缓存清理预览")).toBeNull();
  expect(mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1].body).toBe(JSON.stringify({ action: "cleanup", previewToken: preview.previewToken }));
});
it("aborts pending data requests on unmount", async () => {
  const response = Promise.withResolvers(); mocks.fetch.mockReturnValue(response.promise);
  const view = render(<McpJobManager />); fireEvent.click(screen.getByRole("button", { name: "打开任务管理" }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalled()); const signal = mocks.fetch.mock.calls[0]?.[1].signal as AbortSignal;
  view.unmount(); expect(signal.aborted).toBe(true); await act(async () => response.resolve(page));
});

it.each(["list", "detail"])("waits for a slow %s poll and displays its completed result", async kind => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const completed = { ...job, status: "succeeded", resultState: "available", progress: { ...job.progress, phase: "succeeded" } };
  const completedPage = { items: [completed], nextCursor: null };
  const completedDetail = { ...detail, job: completed, download: { href: "/download", filename: "finished.md", byteLength: 100 } };
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail") ? { ...detail } : { ...page }));
  await open();
  if (kind === "detail") {
    fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
    await screen.findByRole("button", { name: "取消此任务" });
  }
  await act(async () => {});
  const response = Promise.withResolvers();
  let slowSignal: AbortSignal | undefined;
  mocks.fetch.mockImplementation((url: string, init: RequestInit) => {
    if (url.includes("view=detail") === (kind === "detail")) {
      slowSignal ??= init.signal as AbortSignal;
      return response.promise;
    }
    return Promise.resolve(completedPage);
  });
  const before = mocks.fetch.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  const pollingCalls = kind === "detail" ? 2 : 1;
  expect(mocks.fetch).toHaveBeenCalledTimes(before + pollingCalls);
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(slowSignal?.aborted).toBe(false);
  expect(mocks.fetch).toHaveBeenCalledTimes(before + pollingCalls);
  await act(async () => response.resolve(kind === "detail" ? completedDetail : completedPage));
  expect(screen.getAllByText(/已完成/).length).toBeGreaterThan(0);
  if (kind === "detail") expect(screen.getByRole("link", { name: "下载 finished.md（100 字节）" })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(mocks.fetch).toHaveBeenCalledTimes(before + pollingCalls);
});

it.each(["list", "detail"])("recovers from a failed %s poll and clears its error", async kind => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const completed = { ...job, status: "succeeded", resultState: "available", progress: { ...job.progress, phase: "succeeded" } };
  const completedPage = { items: [completed], nextCursor: null };
  const completedDetail = { ...detail, job: completed, download: { href: "/download", filename: "finished.md", byteLength: 100 } };
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail") ? { ...detail } : { ...page }));
  await open();
  if (kind === "detail") {
    fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
    await screen.findByRole("button", { name: "取消此任务" });
  }
  await act(async () => {});
  mocks.fetch.mockImplementation((url: string) => url.includes("view=detail") === (kind === "detail")
    ? Promise.reject(new Error("读取暂时失败")) : Promise.resolve(completedPage));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(screen.getByRole("alert").textContent).toBe("读取暂时失败");
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail") ? completedDetail : completedPage));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByText(/已完成/).length).toBeGreaterThan(0);
  if (kind === "detail") expect(screen.getByRole("link", { name: "下载 finished.md（100 字节）" })).toBeTruthy();
});

it.each(["list", "detail", "cancel"])("stops stale polling and removes task actions on a workspace conflict from %s", async kind => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  mocks.fetch.mockImplementation((url: string) => Promise.resolve(url.includes("view=detail") ? detail : page));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
  fireEvent.click(await screen.findByRole("button", { name: "取消此任务" }));
  const slow = Promise.withResolvers<typeof page | typeof detail>();
  mocks.fetch.mockImplementation((url: string, init?: RequestInit) => {
    const source = init?.method === "POST" ? "cancel" : url.includes("view=detail") ? "detail" : "list";
    return source === kind ? Promise.reject(new HttpError("工作区已切换", 409, WORKSPACE_BINDING_CONFLICT_CODE)) : slow.promise;
  });
  if (kind === "cancel") fireEvent.click(screen.getByRole("button", { name: "确认取消任务" }));
  else await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  const reload = await screen.findByRole("link", { name: "重新加载设置页" });
  expect(reload.getAttribute("href")).toBe("/settings?view=mcp-jobs");
  expect(screen.queryByRole("button", { name: "确认取消任务" })).toBeNull();
  expect(screen.queryByRole("button", { name: "预览缓存清理" })).toBeNull();
  const calls = mocks.fetch.mock.calls.length;
  await act(async () => slow.resolve(kind === "detail" ? page : detail));
  fireEvent.click(screen.getByRole("button", { name: "收起任务管理" }));
  fireEvent.click(screen.getByRole("button", { name: "打开任务管理" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(screen.getByRole("link", { name: "重新加载设置页" })).toBeTruthy();
  expect(mocks.fetch).toHaveBeenCalledTimes(calls);
});

it("polls the active list without reloading a completed detail until explicitly refreshed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const finished = { ...job, jobId: "c".repeat(64), operation: "extract_uploaded_file", status: "succeeded" };
  const list = vi.fn().mockResolvedValue({ ...page, items: [finished, metadata] });
  const inspect = vi.fn().mockResolvedValue({ ...detail, job: finished });
  mocks.fetch.mockImplementation((url: string) => url.includes("view=detail") ? inspect() : list());
  render(<McpJobManager />);
  fireEvent.click(screen.getByRole("button", { name: "打开任务管理" }));
  const [first] = await screen.findAllByRole("button", { name: "查看任务详情" });
  fireEvent.click(first!);
  await screen.findByRole("heading", { name: "文件内容提取 · 已完成" });
  expect(list).toHaveBeenCalledTimes(1);
  expect(inspect).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 3; i++) await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(list).toHaveBeenCalledTimes(4);
  expect(inspect).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "刷新任务" }));
  await act(async () => {});
  expect(list).toHaveBeenCalledTimes(5);
  expect(inspect).toHaveBeenCalledTimes(2);
});

it("continues polling a selected running job while the list request is outstanding", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const slow = Promise.withResolvers<typeof page>();
  const list = vi.fn().mockResolvedValueOnce(page).mockReturnValue(slow.promise);
  const inspect = vi.fn().mockRejectedValueOnce(new Error("暂时无法读取详情")).mockResolvedValueOnce(detail)
    .mockResolvedValue({ ...detail, job: { ...job, status: "succeeded" } });
  mocks.fetch.mockImplementation((url: string) => url.includes("view=detail") ? inspect() : list());
  await open();
  fireEvent.click(screen.getByRole("button", { name: "查看任务详情" }));
  await screen.findByText("暂时无法读取详情");
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "取消此任务" })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(screen.getByRole("heading", { name: "简历导出 · 已完成" })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(inspect).toHaveBeenCalledTimes(3);
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => slow.resolve({ ...page, items: [] }));
});

it.each(["next", "first"])("allows retrying a failed navigation to the %s page", async destination => {
  const terminalPage = { items: [{ ...job, status: "succeeded" }], nextCursor: "12" };
  mocks.fetch.mockResolvedValue(terminalPage);
  await open();
  if (destination === "first") {
    mocks.fetch.mockResolvedValueOnce({ ...terminalPage, nextCursor: null });
    fireEvent.click(screen.getByRole("button", { name: "下一页任务" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "下一页任务" })).toBeNull());
  }
  const label = destination === "next" ? "下一页任务" : "返回第一页";
  mocks.fetch.mockRejectedValueOnce(new Error("翻页暂时失败"));
  fireEvent.click(screen.getByRole("button", { name: label }));
  await screen.findByText("翻页暂时失败");
  const calls = mocks.fetch.mock.calls.length;
  mocks.fetch.mockResolvedValueOnce({ items: [], nextCursor: null });
  fireEvent.click(screen.getByRole("button", { name: label }));
  await screen.findByText(destination === "next" ? "没有更多符合条件的任务。" : "没有符合条件的任务。");
  expect(mocks.fetch).toHaveBeenCalledTimes(calls + 1);
  expect(screen.queryByRole("alert")).toBeNull();
});
