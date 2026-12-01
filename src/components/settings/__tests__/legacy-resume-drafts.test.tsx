// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LegacyDraftNotice } from "@/components/resume/legacy-draft-notice";
import { listRecoverableResumeDrafts, RESUME_IMPORT_SESSION_KEY, resumeImportSessionKey } from "@/lib/browser-draft-keys";
import { WORKSPACE_BINDING_HEADER } from "@/lib/data-generation-contract";
import { jsonFetch } from "@/lib/fetcher";
import { MODULE_KEYS, normalizeContent } from "@/lib/modules";
import { emptyResumeImportEditor } from "@/lib/resume-import-session";
import { LocalDataCleanup } from "../local-data-cleanup";

const binding = "a".repeat(64);
const token = "12d06ce9-fb1e-4224-ad4d-08ff34953fda";
vi.mock("@/lib/api-fetch", async (original) => ({
  ...await original<typeof import("@/lib/api-fetch")>(), documentWorkspaceBinding: () => "a".repeat(64), documentDataGeneration: () => "initial",
}));
vi.mock("@/lib/fetcher", () => ({ jsonFetch: vi.fn() }));
vi.mock("@/components/common/confirm-dialog", () => ({ confirmDialog: () => Promise.resolve(true) }));

function setupImport(generation = "initial") {
  const draft = { title: "校对稿", modules: Object.fromEntries(MODULE_KEYS.map(key => [key, normalizeContent(key, undefined)])) };
  const editor = { ...emptyResumeImportEditor(), text: "原稿", recoveredText: "提取原文 " + "X".repeat(45), draft,
    sourceReceipt: { version: 1, id: "Y".repeat(43), expiresAt: 123456789 } };
  const raw = JSON.stringify({ version: 1, generation, editor, pending: { token, snapshot: draft, id: 77, receipt: true } });
  sessionStorage.setItem(RESUME_IMPORT_SESSION_KEY, raw);
  return raw;
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
function openImport() {
  render(<LocalDataCleanup />);
  click("查看暂存草稿"); click("旧版导入暂存");
}
afterEach(() => { cleanup(); sessionStorage.clear(); vi.mocked(jsonFetch).mockReset(); });

it("列出旧版草稿并保留当前工作区的暂存，编辑页和导入页提示只读恢复", () => {
  const raw = setupImport();
  sessionStorage.setItem("resume-life:draft:7", JSON.stringify({ title: "原编辑", modules: { summary: { text: "草稿 <&>" } } }));
  sessionStorage.setItem(`resume-life:draft:v2:${binding}:99`, "其他工作区编辑稿");
  sessionStorage.setItem(resumeImportSessionKey(binding), "当前导入内容");
  render(<><LegacyDraftNotice binding={binding} resumeId="7" /><LegacyDraftNotice binding={binding} /><LegacyDraftNotice binding={binding} resumeId="99" /></>);
  const links = screen.getAllByRole("link", { name: "查看暂存草稿" });
  expect(links).toHaveLength(2);
  expect(links[0]?.getAttribute("href")).toContain("#legacy-resume-drafts");
  openImport();
  expect((screen.getByLabelText("导入原文") as HTMLTextAreaElement).value).toBe("原稿");
  expect((screen.getByLabelText("提取原文") as HTMLTextAreaElement).value).toContain("X".repeat(45));
  expect((screen.getByLabelText("导入校对稿") as HTMLTextAreaElement).value).toContain("校对稿");
  expect(document.body.textContent).not.toContain("Y".repeat(43));
  expect(screen.queryByText(/旧版简历 #99/)).toBeNull();
  click("旧版简历 #7 编辑草稿");
  const content = screen.getByLabelText("编辑草稿") as HTMLTextAreaElement;
  expect(content.readOnly).toBe(true); expect(JSON.parse(content.value).modules.summary.text).toBe("草稿 <&>");
  expect(sessionStorage.getItem(RESUME_IMPORT_SESSION_KEY)).toBe(raw);
  expect(sessionStorage.getItem(resumeImportSessionKey(binding))).toBe("当前导入内容");
  expect(jsonFetch).not.toHaveBeenCalled();
});

it("恢复后可从原标签页只读找回旧绑定草稿，同世代的其他工作区也不能查询当前库回执", () => {
  const previous = "b".repeat(64);
  const editKey = `resume-life:draft:v2:${previous}:-2`;
  const importKey = resumeImportSessionKey(previous);
  const importRaw = setupImport();
  sessionStorage.removeItem(RESUME_IMPORT_SESSION_KEY);
  sessionStorage.setItem(importKey, importRaw);
  sessionStorage.setItem(editKey, JSON.stringify({ title: "尚未同步" }));
  sessionStorage.setItem(resumeImportSessionKey(binding), "当前导入");
  sessionStorage.setItem(`resume-life:draft:v2:${binding}:-2`, "当前编辑");
  sessionStorage.setItem(`resume-life:draft:v2:${previous}:01`, "非规范编号");
  sessionStorage.setItem(`resume-life:resume-import:v2:${previous}:x`, "非规范绑定");
  render(<><LegacyDraftNotice binding={binding} resumeId="-2" /><LegacyDraftNotice binding={binding} /><LocalDataCleanup /></>);
  expect(screen.getAllByRole("link", { name: "查看暂存草稿" })).toHaveLength(2);
  click("查看暂存草稿");
  expect(screen.getAllByRole("button", { name: /^工作区/ })).toHaveLength(2);
  click("工作区 bbbbbbbb · 简历 #-2 编辑草稿");
  const edit = screen.getByLabelText("编辑草稿") as HTMLTextAreaElement;
  expect(edit.readOnly).toBe(true);
  expect(JSON.parse(edit.value).title).toBe("尚未同步");
  click("工作区 bbbbbbbb · 导入暂存");
  const recovered = screen.getByLabelText("提取原文") as HTMLTextAreaElement;
  expect(recovered.readOnly).toBe(true);
  expect(recovered.value).toContain("X".repeat(45));
  expect((screen.getByLabelText("导入校对稿") as HTMLTextAreaElement).value).toContain("校对稿");
  expect(screen.getByText(new RegExp(token))).toBeTruthy();
  expect(screen.queryByRole("button", { name: "在当前工作区核对原请求" })).toBeNull();
  expect(jsonFetch).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(importKey)).toBe(importRaw);
  expect(sessionStorage.getItem(editKey)).toBe(JSON.stringify({ title: "尚未同步" }));
  expect(listRecoverableResumeDrafts(undefined)).toEqual([]);
  expect(listRecoverableResumeDrafts(previous).map(entry => entry.binding)).toEqual([binding, binding]);
});

it("旧库的零与负编号可从编辑器和设置取回，非规范编号保持隐藏", () => {
  const ids = ["0", "-2", "-0", "07", "9007199254740992", "v2:" + binding + ":4"];
  for (const id of ids) sessionStorage.setItem("resume-life:draft:" + id, JSON.stringify({ title: "原稿 " + id }));
  render(<>{ids.map(id => <LegacyDraftNotice key={id} binding={binding} resumeId={id} />)}<LocalDataCleanup /></>);
  expect(screen.getAllByRole("link", { name: "查看暂存草稿" })).toHaveLength(2);
  click("查看暂存草稿");
  for (const id of ["0", "-2"]) {
    click(`旧版简历 #${id} 编辑草稿`);
    expect(JSON.parse((screen.getByLabelText("编辑草稿") as HTMLTextAreaElement).value).title).toBe("原稿 " + id);
  }
  expect(screen.getAllByRole("button", { name: /旧版简历 #/ })).toHaveLength(2);
});

it.each(["succeeded", "deleted", "missing", "wrong-token"])("只用原编号查询固定工作区回执 %s，保留旧暂存", async mode => {
  const raw = setupImport();
  openImport();
  if (mode === "missing") vi.mocked(jsonFetch).mockRejectedValue(new Error("尚未找到该创建请求"));
  else vi.mocked(jsonFetch).mockResolvedValue({ request_id: mode === "wrong-token" ? crypto.randomUUID() : token, status: mode, id: 9 });
  click("在当前工作区核对原请求");
  const message = (await screen.findByRole("status")).textContent;
  expect(message).toContain(mode === "succeeded" ? "简历 #9" : mode === "deleted" ? "已删除" : "未能确认创建结果");
  expect(jsonFetch).toHaveBeenCalledExactlyOnceWith(`/api/resumes/requests/${token}`, expect.objectContaining({ headers: { [WORKSPACE_BINDING_HEADER]: binding }, cache: "no-store" }));
  expect(vi.mocked(jsonFetch).mock.calls[0]?.[1]?.method ?? "GET").toBe("GET");
  expect(sessionStorage.getItem(RESUME_IMPORT_SESSION_KEY)).toBe(raw);
});

it("不同世代仍可复制校对稿，但不可核对当前库同号记录", () => {
  const raw = setupImport("previous"); openImport();
  expect(screen.getByText(/不同的数据世代/)).toBeTruthy();
  expect(screen.getByLabelText("导入校对稿")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "在当前工作区核对原请求" })).toBeNull();
  expect(sessionStorage.getItem(RESUME_IMPORT_SESSION_KEY)).toBe(raw);
  expect(jsonFetch).not.toHaveBeenCalled();
});

it("损坏的旧导入原稿仍可复制，来源编号保持隐藏", () => {
  const original = '{broken "sourceReceipt":' + "Z".repeat(43) + " 保留的原文";
  sessionStorage.setItem(RESUME_IMPORT_SESSION_KEY, original);
  openImport();
  const preview = screen.getByLabelText("受损的导入暂存") as HTMLTextAreaElement;
  expect(preview.value).toContain("保留的原文");
  expect(preview.value).not.toContain("Z".repeat(43));
  expect(sessionStorage.getItem(RESUME_IMPORT_SESSION_KEY)).toBe(original);
  expect(screen.queryByRole("button", { name: "在当前工作区核对原请求" })).toBeNull();
});

it("查询等待期间旧暂存已被替换时不显示旧结果", async () => {
  setupImport(); openImport();
  const waiting = Promise.withResolvers<unknown>();
  vi.mocked(jsonFetch).mockReturnValue(waiting.promise);
  click("在当前工作区核对原请求");
  sessionStorage.setItem(RESUME_IMPORT_SESSION_KEY, "replacement");
  await act(async () => waiting.resolve({ request_id: token, status: "succeeded", id: 9 }));
  expect(screen.getByRole("status").textContent).toContain("暂存已变化");
  expect(screen.queryByText(/原请求创建了简历/)).toBeNull();
  expect(sessionStorage.getItem(RESUME_IMPORT_SESSION_KEY)).toBe("replacement");
});

it("清除副本会撤下原文并取消查询，迟到结果不能重新出现", async () => {
  setupImport(); openImport();
  const waiting = Promise.withResolvers<unknown>();
  vi.mocked(jsonFetch).mockReturnValue(waiting.promise);
  click("在当前工作区核对原请求");
  const signal = vi.mocked(jsonFetch).mock.calls[0]?.[1]?.signal;
  click("清除本机敏感副本"); await screen.findByText(/已清除本机脱敏规则/);
  expect(signal?.aborted).toBe(true);
  await act(async () => waiting.resolve({ request_id: token, status: "succeeded", id: 9 }));
  expect(screen.queryByLabelText("导入原文")).toBeNull();
  expect(screen.queryByText(/原请求创建了简历/)).toBeNull();
  expect(sessionStorage.getItem(RESUME_IMPORT_SESSION_KEY)).toBeNull();
});
