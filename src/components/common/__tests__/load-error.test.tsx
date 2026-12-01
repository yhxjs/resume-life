// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WORKSPACE_BINDING_CONFLICT_MESSAGE } from "@/lib/data-generation-contract";
import { LoadError } from "../ui-bits";

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

afterEach(() => { cleanup(); window.history.replaceState(null, "", "/"); });

it.each([
  ["/resumes", "/resumes"],
  ["/resumes/42/print", "/resumes"],
  ["/knowledge/7", "/knowledge"],
  ["/interviews/series/12", "/interviews"],
  ["/tools/jd/3", "/tools/jd"],
  ["/settings/usage", "/settings/usage"],
  ["/unknown/9", "/"],
])("opens a fresh collection from %s without carrying old record selections", (path, expected) => {
  window.history.replaceState(null, "", path + "?resumeId=5#module=work");
  const retry = vi.fn();
  render(<LoadError message={`加载失败：${WORKSPACE_BINDING_CONFLICT_MESSAGE}`} onRetry={retry} />);
  expect(screen.getByRole("link").getAttribute("href")).toBe(expected);
  expect(screen.queryByRole("button", { name: "重试加载" })).toBeNull();
  expect(retry).not.toHaveBeenCalled();
});

it("keeps the job list reachable from a bound record and keeps the old ID out of recovery links", () => {
  window.history.replaceState(null, "", "/resumes/42/versions?version=3&mcpWorkspaceBinding=old");
  render(<LoadError message={WORKSPACE_BINDING_CONFLICT_MESSAGE} />);
  expect(screen.getByRole("link", { name: "返回任务列表" }).getAttribute("href")).toBe("/settings?view=mcp-jobs");
  expect(screen.getByRole("link", { name: "重新打开简历目录" }).getAttribute("href")).toBe("/resumes");
});

it("reopens the job list from the stale task management view", () => {
  window.history.replaceState(null, "", "/settings?view=mcp-jobs");
  render(<LoadError message={WORKSPACE_BINDING_CONFLICT_MESSAGE} />);
  expect(screen.getByRole("link").getAttribute("href")).toBe("/settings?view=mcp-jobs");
});

it("retains the normal retry for other load errors", () => {
  const retry = vi.fn();
  render(<LoadError message="无法连接服务器" onRetry={retry} />);
  fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByRole("link", { name: "返回任务列表" })).toBeNull();
});
