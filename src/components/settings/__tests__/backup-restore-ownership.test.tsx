// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { BackupManager } from "../backup-manager";
import type { BackupManagerHandle } from "../backup-manager";
import { ConfirmDialogHost, confirmDialog } from "@/components/common/confirm-dialog";
import { BACKUP_MEDIA_TYPE, encodePasswordHeader } from "../backup-manager-utils";
import { apiFetch } from "@/lib/api-fetch";
import { DATA_GENERATION_HEADER, DATA_GENERATION_META, WORKSPACE_BINDING_HEADER, WORKSPACE_BINDING_CONFLICT_CODE } from "@/lib/data-generation-contract";

const password = "本次恢复密码-2026-安全";
const file = new File(["encrypted fixture"], "原备份 <T> &amp;.rlbackup", { type: BACKUP_MEDIA_TYPE });
const validation = { ok: true, manifest: { kind: "manifest", appName: "resume-life", backupVersion: "1.0.0", dbVersion: 3, createdAt: "2026-11-03T00:00:00Z", tables: ["resumes", "projects"] }, stats: { resumes: 2, projects: 3 }, totalRecords: 5 };
const restored = { ok: true, stats: validation.stats, snapshotCreated: "D:/backups/pre-restore.db" };
const validationHeaders = { [DATA_GENERATION_HEADER]: "initial", [WORKSPACE_BINDING_HEADER]: "a".repeat(64) };
const retryHeaders = { [DATA_GENERATION_HEADER]: "retry-generation", [WORKSPACE_BINDING_HEADER]: "b".repeat(64) };
const targetStats = { resumes: 7, projects: 11, interviews: 13, drills: 0, bank_entries: 0, notebook_entries: 0, intros: 0, templates: 0, totalRecords: 97, hasAiConfig: false, dbVersion: 17 };
let statsHeaders = validationHeaders;
let initialStats = targetStats;
const restoreRequest = vi.fn<() => Promise<Response>>();
const restores = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/backup/restore");
const exports = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/backup/export");
const trigger = () => screen.getByRole("button", { name: "完全覆盖并恢复系统数据" });
const dialog = () => screen.getByRole("dialog", { name: "危险操作：完全覆盖现有数据" });
async function openRestore() {
  fireEvent.click(trigger());
  await screen.findByRole("dialog", { name: "危险操作：完全覆盖现有数据" });
}
function accept() { fireEvent.click(within(dialog()).getByRole("button", { name: "确认完全覆盖并恢复" })); }
async function setup(host = true) {
  statsHeaders = validationHeaders;
  const view = render(<><BackupManager />{host && <ConfirmDialogHost />}</>);
  fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } });
  fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
  await screen.findByText("待恢复备份包详情");
  statsHeaders = retryHeaders;
  return view;
}
beforeEach(() => {
  statsHeaders = validationHeaders;
  initialStats = targetStats;
  restoreRequest.mockReset().mockImplementation(async () => Response.json(restored));
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    if (url === "/api/backup/restore") return restoreRequest();
    const bound = new Headers(options?.headers);
    const target = bound.has(WORKSPACE_BINDING_HEADER) ? {
      [WORKSPACE_BINDING_HEADER]: bound.get(WORKSPACE_BINDING_HEADER)!,
      [DATA_GENERATION_HEADER]: bound.get(DATA_GENERATION_HEADER)!,
    } : statsHeaders;
    return new Response(JSON.stringify(url === "/api/backup/validate" ? validation : url === "/api/backup/stats" ? {
      ok: true, stats: target[WORKSPACE_BINDING_HEADER] === validationHeaders[WORKSPACE_BINDING_HEADER] ? initialStats : targetStats,
    } : restored), { headers: url === "/api/backup/stats" ? target : url === "/api/backup/validate" ? validationHeaders : {} });
  }));
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect(0, 0, 100, 20)] as unknown as DOMRectList);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks(); });

describe("备份恢复确认和请求的页面归属", () => {
  it("首次恢复固定文件校验返回的工作区和世代", async () => {
    await setup();
    const validate = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/backup/validate");
    expect(new Headers(validate?.[1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
    await openRestore();
    expect(dialog().textContent).toContain("目标工作区 aaaaaaaaaaaa，当前共 97 条业务记录");
    accept();
    await screen.findByText(/数据恢复成功/);
    expect(restores()).toHaveLength(1);
    const headers = new Headers(restores()[0]![1]?.headers);
    expect(headers.get(DATA_GENERATION_HEADER)).toBe(validationHeaders[DATA_GENERATION_HEADER]);
    expect(headers.get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it("确认前读取同一工作区的最新统计，展示校验后新增的简历", async () => {
    initialStats = { ...targetStats, resumes: 0, projects: 0, interviews: 0, totalRecords: 0 };
    await setup();
    initialStats = { ...initialStats, resumes: 2, totalRecords: 2 };
    await openRestore();
    expect(dialog().textContent).toContain("目标工作区 aaaaaaaaaaaa，当前共 2 条业务记录，其中简历 2 份");
    const requests = vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/backup/stats");
    expect(requests).toHaveLength(2);
    expect(new Headers(requests[1]![1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
    fireEvent.click(within(dialog()).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
    expect(restores()).toHaveLength(0);
  });

  it.each(["network", "bad-stats", "bad-binding"])("确认前统计读取失败时保留原稿，修复后可重新确认 %s", async mode => {
    await setup();
    if (mode === "network") vi.mocked(fetch).mockRejectedValueOnce(new Error("统计读取中断"));
    else vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, stats: mode === "bad-stats" ? {} : targetStats }, {
      headers: mode === "bad-binding" ? {} : validationHeaders,
    }));
    fireEvent.click(trigger());
    await screen.findByText(/核对恢复目标失败/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(restores()).toHaveLength(0);
    expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password);
    await openRestore();
    expect(dialog()).toBeTruthy();
  });

  it.each(["response", "conflict"])("确认前工作区发生变化时锁定恢复并要求重新核对 %s", async mode => {
    await setup();
    vi.mocked(fetch).mockResolvedValueOnce(mode === "response"
      ? Response.json({ ok: true, stats: targetStats }, { headers: retryHeaders })
      : Response.json({ error: "工作区已切换" }, { status: 409 }));
    fireEvent.click(trigger());
    await screen.findByRole("button", { name: "核对后允许再次恢复" });
    expect(trigger().matches(":disabled")).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(restores()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "核对后允许再次恢复" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "允许再次恢复" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
    await openRestore();
    expect(dialog().textContent).toContain("目标工作区 bbbbbbbbbbbb");
    accept();
    await screen.findByText(/数据恢复成功/);
    expect(restores()).toHaveLength(1);
  });

  it("目标核对等待期间互斥触发，离页中止请求且迟到统计不能打开确认", async () => {
    render(<ConfirmDialogHost />);
    const old = await setup(false);
    const pending = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    const restore = trigger();
    act(() => { restore.click(); restore.click(); });
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/backup/stats")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: "changed-password-2026" } });
    expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password);
    const signal = vi.mocked(fetch).mock.calls.at(-1)![1]?.signal;
    old.unmount();
    expect(signal?.aborted).toBe(true);
    await setup(false);
    await act(async () => pending.resolve(Response.json({ ok: true, stats: targetStats }, { headers: validationHeaders })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(restores()).toHaveLength(0);
  });

  it.each(["before-selection", "during-validation"])("%s 切换同世代工作区时不能采用新目标", async timing => {
    render(<><BackupManager /><ConfirmDialogHost /></>);
    await screen.findByText("简历 7 份");
    const pending = Promise.withResolvers<Response>();
    const nextHeaders = { ...validationHeaders, [WORKSPACE_BINDING_HEADER]: "b".repeat(64) };
    vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
      expect(new Headers(options?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
      return timing === "before-selection" ? Response.json({ error: "工作区已切换" }, { status: 409 }) : pending.promise;
    });
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/backup/validate")).toBe(true));
    if (timing === "during-validation") await act(async () => pending.resolve(Response.json(validation, { headers: nextHeaders })));
    await screen.findByText(/工作区已切换/);
    expect(screen.queryByRole("button", { name: "完全覆盖并恢复系统数据" })).toBeNull();
    expect(restores()).toHaveLength(0);
  });

  it("后台统计刷新沿用已展示目标，拒绝切换工作区", async () => {
    const ref = createRef<BackupManagerHandle>();
    render(<BackupManager ref={ref} />);
    await screen.findByText("简历 7 份");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, stats: targetStats }, { headers: retryHeaders }));
    await act(async () => ref.current!.refreshStats());
    expect(new Headers(vi.mocked(fetch).mock.calls.at(-1)![1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
    await screen.findByText(/无法读取当前工作区/);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/backup/validate")).toBe(false);
  });

  it("先选择文件时等待同一份初始统计后再开始校验", async () => {
    const pending = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    render(<BackupManager />);
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
    await screen.findByText(/正在验证备份/);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/backup/validate")).toBe(false);
    await act(async () => pending.resolve(Response.json({ ok: true, stats: targetStats }, { headers: validationHeaders })));
    await screen.findByText("待恢复备份包详情");
    const validate = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/backup/validate");
    expect(new Headers(validate?.[1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it("首次统计和首次校验遇到 503 后可在当前页重新选择文件完成校验", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    render(<BackupManager />);
    await screen.findByText("无法获取统计");
    const input = screen.getByLabelText("备份文件");
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
    await screen.findByText(/无法读取当前工作区/);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/backup/validate")).toHaveLength(0);

    const replacement = new File(["second fixture"], "再次选择.rlbackup", { type: BACKUP_MEDIA_TYPE });
    fireEvent.change(input, { target: { files: [replacement] } });
    await screen.findByText("待恢复备份包详情");
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/backup/stats")).toHaveLength(3);
    const validations = fetchMock.mock.calls.filter(([url]) => url === "/api/backup/validate");
    expect(validations).toHaveLength(1);
    expect(validations[0]![1]?.body).toBe(replacement);
    expect(new Headers(validations[0]![1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it("较早的统计请求迟到时不覆盖已展示的工作区或调用已过时的文件校验", async () => {
    const ref = createRef<BackupManagerHandle>();
    const pending = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    render(<BackupManager ref={ref} />);
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
    await screen.findByText(/正在验证备份/);
    await act(async () => ref.current!.refreshStats());
    await screen.findByText("简历 7 份");
    await act(async () => pending.resolve(Response.json({ ok: true, stats: { ...targetStats, resumes: 99 } }, { headers: retryHeaders })));
    await screen.findByText("待恢复备份包详情");
    expect(screen.getByText("简历 7 份")).toBeTruthy();
    const validations = vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/backup/validate");
    expect(validations).toHaveLength(1);
    expect(new Headers(validations[0]![1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it.each<Record<string, string>>([
    { [DATA_GENERATION_HEADER]: "initial" },
    { [WORKSPACE_BINDING_HEADER]: "a".repeat(64) },
    { [DATA_GENERATION_HEADER]: "initial", [WORKSPACE_BINDING_HEADER]: "invalid" },
  ])("校验响应缺少有效工作区身份时禁用恢复：%j", async headers => {
    render(<BackupManager />);
    await screen.findByText("简历 7 份");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(validation, { headers }));
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } });
    await screen.findByText(/当前工作区校验信息不完整/);
    expect(screen.queryByText("待恢复备份包详情")).toBeNull();
    expect(screen.queryByRole("button", { name: "完全覆盖并恢复系统数据" })).toBeNull();
    expect(restores()).toHaveLength(0);
  });

  it.each([undefined, WORKSPACE_BINDING_CONFLICT_CODE])("首次恢复冲突后须核对新身份并再次确认，兼容冲突代码=%s", async code => {
    await setup();
    restoreRequest.mockResolvedValueOnce(Response.json({ error: "工作区变化", code }, { status: 409 }));
    await openRestore(); accept();
    await screen.findByText(/本次恢复已被拒绝/);
    expect(trigger().matches(":disabled")).toBe(true);
    expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password);
    expect(restores()).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "核对后允许再次恢复" }));
    const retry = await screen.findByRole("dialog", { name: "允许再次覆盖恢复" });
    expect(retry.textContent).toContain("核对当前数据");
    fireEvent.click(within(retry).getByRole("button", { name: "允许再次恢复" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
    expect(restores()).toHaveLength(1);
    await openRestore(); accept();
    await screen.findByText(/数据恢复成功/);
    expect(restores()).toHaveLength(2);
    const headers = new Headers(restores()[1]![1]?.headers);
    expect(headers.get(DATA_GENERATION_HEADER)).toBe(retryHeaders[DATA_GENERATION_HEADER]);
    expect(headers.get(WORKSPACE_BINDING_HEADER)).toBe(retryHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it("确认显示已验证文件、时间、数量与配置选择，重复触发只排一个，取消归还焦点且零恢复", async () => {
    await setup(); const button = trigger(); button.focus(); act(() => { button.click(); button.click(); });
    await screen.findByRole("dialog");
    for (const text of [file.name, validation.manifest.createdAt, "5", "保留", "投递", "灾备"]) expect(dialog().textContent).toContain(text);
    expect((screen.getByLabelText("导入密码") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(within(dialog()).getByRole("button", { name: "取消" })); await waitFor(() => expect(document.activeElement).toBe(button)); expect(screen.queryByRole("dialog")).toBeNull(); expect(restores()).toHaveLength(0);
  });

  it("恢复重试的两次确认均展示新目标身份和同一响应的数据统计", async () => {
    initialStats = { ...targetStats, resumes: 1, projects: 1, interviews: 1, totalRecords: 3 };
    await setup();
    restoreRequest.mockResolvedValueOnce(Response.json({ error: "工作区已切换" }, { status: 409 }));
    await openRestore(); accept();
    fireEvent.click(await screen.findByRole("button", { name: "核对后允许再次恢复" }));
    const retry = await screen.findByRole("dialog", { name: "允许再次覆盖恢复" });
    const targetDescription = "目标工作区 bbbbbbbbbbbb，当前共 97 条业务记录，其中简历 7 份、项目 11 个、面试 13 场。";
    expect(retry.textContent).toContain(targetDescription);
    fireEvent.click(within(retry).getByRole("button", { name: "允许再次恢复" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
    expect(restores()).toHaveLength(1);
    await openRestore();
    expect(dialog().textContent).toContain(targetDescription);
    expect(dialog().textContent).toContain(validation.manifest.createdAt);
    accept();
    await screen.findByText(/数据恢复成功/);
    const headers = new Headers(restores()[1]![1]?.headers);
    expect(headers.get(WORKSPACE_BINDING_HEADER)).toBe(retryHeaders[WORKSPACE_BINDING_HEADER]);
    expect(headers.get(DATA_GENERATION_HEADER)).toBe(retryHeaders[DATA_GENERATION_HEADER]);
  });

  it.each([undefined, { ...targetStats, projects: -1 }, { ...targetStats, totalRecords: "97" }])("恢复重试缺少可信目标统计时继续锁定 %j", async stats => {
    await setup();
    restoreRequest.mockResolvedValueOnce(Response.json({}));
    await openRestore(); accept();
    const allow = await screen.findByRole("button", { name: "核对后允许再次恢复" });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, stats }, { headers: retryHeaders }));
    fireEvent.click(allow);
    await screen.findByText(/目标工作区统计不完整/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger().matches(":disabled")).toBe(true);
    expect(restores()).toHaveLength(1);
  });

  it("离页关闭当前确认，新实例Escape不恢复", async () => {
    render(<ConfirmDialogHost />); const old = await setup(false); await openRestore(); old.unmount(); expect(screen.queryByRole("dialog")).toBeNull();
    await setup(false); await openRestore();
    await waitFor(() => expect(dialog().contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(restores()).toHaveLength(0);
  });

  it("离页移除排队恢复确认，保留其他有效确认", async () => {
    render(<ConfirmDialogHost />); const old = await setup(false); act(() => { void confirmDialog({ title: "当前有效确认", message: "其他操作" }); });
    fireEvent.click(trigger()); await act(async () => {}); act(() => { void confirmDialog({ title: "后续有效确认", message: "其他后续" }); }); old.unmount();
    fireEvent.click(screen.getByRole("button", { name: "确定" })); expect(screen.getByRole("dialog").textContent).toContain("后续有效确认"); fireEvent.click(screen.getByRole("button", { name: "取消" })); expect(restores()).toHaveLength(0);
  });

  it("同事件确认后离页不继续提交旧恢复", async () => {
    const old = await setup(); await openRestore(); act(() => { accept(); old.unmount(); }); await act(async () => {}); expect(restores()).toHaveLength(0);
  });

  it("旧恢复入口在密码失效后不能使用旧校验提交", async () => {
    await setup(); const button = trigger(); fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: "short" } }); act(() => button.click());
    expect(screen.queryByRole("dialog")).toBeNull(); expect(restores()).toHaveLength(0);
  });

  it("确认和恢复期间不能替换文件、密码或配置，提交绑定已确认快照且成功清理", async () => {
    await setup(); fireEvent.click(screen.getByRole("checkbox")); await openRestore();
    fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: "another-password-2026" } }); fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [new File(["other"], "other.rlbackup")] } }); fireEvent.click(screen.getByRole("checkbox"));
    accept(); await screen.findByText(/数据恢复成功/); expect(restores()).toHaveLength(1); const init = restores()[0]![1]!;
    expect(init.body).toBe(file); expect(init.signal).toBeInstanceOf(AbortSignal); expect(new Headers(init.headers).get("X-Resume-Life-Backup-Password")).toBe(encodePasswordHeader(password)); expect(new Headers(init.headers).get("X-Resume-Life-Preserve-Ai-Config")).toBe("false");
    expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(""); expect(screen.getByText(restored.snapshotCreated)).toBeTruthy(); expect(screen.queryByText("待恢复备份包详情")).toBeNull();
  });

  it("恢复真实完成但忽略取消的迟到回复不清理新实例，所属请求离页中止", async () => {
    const old = await setup(); const pending = Promise.withResolvers<Response>(); restoreRequest.mockReturnValueOnce(pending.promise); await openRestore(); accept(); await waitFor(() => expect(restores()).toHaveLength(1));
    const signal = restores()[0]![1]?.signal; old.unmount(); expect(signal?.aborted).toBe(true); await setup(); await act(async () => { pending.resolve(new Response(JSON.stringify(restored))); });
    expect(screen.queryByText(/数据恢复成功/)).toBeNull(); expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password); expect(screen.getByText("待恢复备份包详情")).toBeTruthy();
  });

  it.each([400, 413, 429])("明确拒绝%s保留校验和密码，必须再次确认才重试", async status => {
    await setup(); restoreRequest.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: "明确拒绝恢复" }), { status })); await openRestore(); accept(); await screen.findByRole("alert");
    expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password); await openRestore(); expect(dialog()).toBeTruthy();
    await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
    expect(trigger().matches(":disabled")).toBe(false); expect(restores()).toHaveLength(1);
  });

  it.each([{}, { ok: "true", ...{ stats: validation.stats, snapshotCreated: "path" } }, { ok: true }, { ...restored, stats: { resumes: 3, projects: 3 } }, { ...restored, snapshotCreated: "" }])("坏恢复完成%j保持未知锁、原稿和密码，不显示成功或自动重发", async result => {
    await setup(); restoreRequest.mockResolvedValueOnce(new Response(JSON.stringify(result))); await openRestore(); accept(); await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("恢复结果尚未确认"); expect(screen.queryByText(/数据恢复成功/)).toBeNull(); expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password); expect(trigger().matches(":disabled")).toBe(true); expect(restores()).toHaveLength(1);
  });

  it.each([408, 500])("响应%s结果未知，只在核对风险后明确解锁，解锁本身不恢复", async status => {
    await setup(); restoreRequest.mockResolvedValueOnce(new Response(JSON.stringify({ error: "恢复响应中断" }), { status })); await openRestore(); accept();
    const allow = await screen.findByRole("button", { name: "核对后允许再次恢复" }); allow.focus(); fireEvent.click(allow); const retry = await screen.findByRole("dialog", { name: "允许再次覆盖恢复" }); expect(retry.textContent).toContain("再次覆盖");
    fireEvent.click(within(retry).getByRole("button", { name: "取消" })); await waitFor(() => expect(document.activeElement).toBe(allow)); expect(trigger().matches(":disabled")).toBe(true); expect(restores()).toHaveLength(1);
    fireEvent.click(allow); fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "允许再次恢复" })); await waitFor(() => expect(trigger().matches(":disabled")).toBe(false)); expect(restores()).toHaveLength(1); expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password);
  });

  it("导出与恢复从同事件互斥，导出等待期间不能确认恢复", async () => {
    await setup(); fireEvent.change(screen.getByLabelText("导出密码"), { target: { value: password } }); fireEvent.change(screen.getByLabelText("确认导出密码"), { target: { value: password } });
    const pending = Promise.withResolvers<Response>(); vi.mocked(fetch).mockReturnValueOnce(pending.promise); act(() => { screen.getByRole("button", { name: "导出加密备份 (.rlbackup)" }).click(); trigger().click(); });
    expect(exports()).toHaveLength(1); expect(restores()).toHaveLength(0); expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("多次恢复触发仅一次POST，确认等待反向阻止导出，成功后等待手动刷新", async () => {
    await setup(); fireEvent.change(screen.getByLabelText("导出密码"), { target: { value: password } }); fireEvent.change(screen.getByLabelText("确认导出密码"), { target: { value: password } });
    const restore = trigger(); const exportButton = screen.getByRole("button", { name: "导出加密备份 (.rlbackup)" }); act(() => { restore.click(); exportButton.click(); restore.click(); });
    await screen.findByRole("dialog");
    expect(dialog().textContent).not.toContain(password); accept(); await screen.findByText(/数据恢复成功/); expect(restores()).toHaveLength(1); expect(exports()).toHaveLength(0); expect(screen.queryByRole("dialog")).toBeNull(); expect(exportButton.matches(":disabled")).toBe(true);
  });

  it("网络结果未知，解锁确认离页关闭，新实例保留自身配置", async () => {
    render(<ConfirmDialogHost />); const old = await setup(false); restoreRequest.mockRejectedValueOnce(new Error("网络中断")); await openRestore(); accept();
    fireEvent.click(await screen.findByRole("button", { name: "核对后允许再次恢复" })); expect(await screen.findByRole("dialog", { name: "允许再次覆盖恢复" })).toBeTruthy(); old.unmount(); expect(screen.queryByRole("dialog")).toBeNull();
    await setup(false); expect(trigger().matches(":disabled")).toBe(false); expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password); expect(restores()).toHaveLength(1);
  });

  it("明确授权重试只向该次恢复发送核对时的工作区，不更新其他文档请求", async () => {
    const meta = document.createElement("meta"); meta.name = DATA_GENERATION_META; meta.content = "initial"; document.head.append(meta);
    try {
      await setup(); restoreRequest.mockResolvedValueOnce(Response.json({})); await openRestore(); accept();
      fireEvent.click(await screen.findByRole("button", { name: "核对后允许再次恢复" }));
      fireEvent.click(within(await screen.findByRole("dialog", { name: "允许再次覆盖恢复" })).getByRole("button", { name: "允许再次恢复" }));
      await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
      expect(restores()).toHaveLength(1);
      await openRestore(); accept(); await screen.findByText(/数据恢复成功/);
      const headers = new Headers(restores()[1]![1]?.headers);
      expect(headers.get(DATA_GENERATION_HEADER)).toBe(retryHeaders[DATA_GENERATION_HEADER]);
      expect(headers.get(WORKSPACE_BINDING_HEADER)).toBe(retryHeaders[WORKSPACE_BINDING_HEADER]);
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/backup/stats")).toHaveLength(4);
      await apiFetch("/api/other");
      expect(new Headers(vi.mocked(fetch).mock.calls.at(-1)![1]?.headers).get(DATA_GENERATION_HEADER)).toBe("initial");
    } finally { meta.remove(); }
  });

  it("授权重试后工作区再次变化会撤销许可，重新核对后才采用新身份", async () => {
    await setup();
    restoreRequest.mockResolvedValueOnce(Response.json({}));
    await openRestore(); accept();
    fireEvent.click(await screen.findByRole("button", { name: "核对后允许再次恢复" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "允许再次覆盖恢复" })).getByRole("button", { name: "允许再次恢复" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));

    restoreRequest.mockResolvedValueOnce(Response.json({ error: "工作区再次变化", code: WORKSPACE_BINDING_CONFLICT_CODE }, { status: 409 }));
    await openRestore(); accept();
    await screen.findByText(/本次恢复已被拒绝/);
    expect(trigger().matches(":disabled")).toBe(true);
    expect(restores()).toHaveLength(2);
    expect(new Headers(restores()[1]![1]?.headers).get(DATA_GENERATION_HEADER)).toBe(retryHeaders[DATA_GENERATION_HEADER]);

    const newerHeaders = { [DATA_GENERATION_HEADER]: "newer-generation", [WORKSPACE_BINDING_HEADER]: "c".repeat(64) };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, stats: targetStats }, { headers: newerHeaders }));
    fireEvent.click(screen.getByRole("button", { name: "核对后允许再次恢复" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "允许再次覆盖恢复" })).getByRole("button", { name: "允许再次恢复" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
    expect(restores()).toHaveLength(2);
    await openRestore(); accept();
    await screen.findByText(/数据恢复成功/);
    expect(restores()).toHaveLength(3);
    const headers = new Headers(restores()[2]![1]?.headers);
    expect(headers.get(DATA_GENERATION_HEADER)).toBe(newerHeaders[DATA_GENERATION_HEADER]);
    expect(headers.get(WORKSPACE_BINDING_HEADER)).toBe(newerHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it.each(["cancel", "change-file"])("取消恢复或更换文件后不保留重试授权：%s", async action => {
    await setup(); restoreRequest.mockResolvedValueOnce(Response.json({})); await openRestore(); accept();
    fireEvent.click(await screen.findByRole("button", { name: "核对后允许再次恢复" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "允许再次覆盖恢复" })).getByRole("button", { name: "允许再次恢复" }));
    await waitFor(() => expect(trigger().matches(":disabled")).toBe(false));
    if (action === "cancel") {
      await openRestore(); fireEvent.click(within(dialog()).getByRole("button", { name: "取消" }));
      await screen.findByRole("button", { name: "核对后允许再次恢复" });
      expect(trigger().matches(":disabled")).toBe(true);
      expect(restores()).toHaveLength(1);
    } else {
      fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [new File([file], file.name, { type: file.type })] } });
      await screen.findByText("待恢复备份包详情");
      await openRestore(); accept(); await screen.findByText(/数据恢复成功/);
      expect(new Headers(restores()[1]![1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
      expect(new Headers(restores()[1]![1]?.headers).get(DATA_GENERATION_HEADER)).not.toBe(retryHeaders[DATA_GENERATION_HEADER]);
    }
  });

  it("读取当前工作区失败时保留未知锁，稍后可重新核对", async () => {
    await setup(); restoreRequest.mockResolvedValueOnce(Response.json({})); await openRestore(); accept();
    const allow = await screen.findByRole("button", { name: "核对后允许再次恢复" });
    vi.mocked(fetch).mockRejectedValueOnce(new Error("网络中断")); fireEvent.click(allow);
    await screen.findByText(/核对当前工作区失败/);
    expect(screen.queryByRole("dialog")).toBeNull(); expect(trigger().matches(":disabled")).toBe(true); expect(restores()).toHaveLength(1);
    fireEvent.click(allow); expect(await screen.findByRole("dialog", { name: "允许再次覆盖恢复" })).toBeTruthy();
  });

  it("工作区响应缺少绑定时不能授予恢复重试许可", async () => {
    await setup(); restoreRequest.mockResolvedValueOnce(Response.json({})); await openRestore(); accept();
    const allow = await screen.findByRole("button", { name: "核对后允许再次恢复" });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true }, { headers: { [DATA_GENERATION_HEADER]: "after-restore" } }));
    fireEvent.click(allow); await screen.findByText(/当前工作区校验信息不完整/);
    expect(screen.queryByRole("dialog")).toBeNull(); expect(trigger().matches(":disabled")).toBe(true); expect(restores()).toHaveLength(1);
  });

  it("离页中止工作区核对，迟到响应不能打开确认或授权新实例", async () => {
    render(<ConfirmDialogHost />); const old = await setup(false);
    restoreRequest.mockResolvedValueOnce(Response.json({})); await openRestore(); accept();
    const allow = await screen.findByRole("button", { name: "核对后允许再次恢复" });
    const pending = Promise.withResolvers<Response>(); vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    fireEvent.click(allow); const signal = vi.mocked(fetch).mock.calls.at(-1)![1]?.signal;
    old.unmount(); expect(signal?.aborted).toBe(true);
    await setup(false);
    await act(async () => { pending.resolve(Response.json({ ok: true, stats: targetStats }, { headers: retryHeaders })); });
    expect(screen.queryByRole("dialog")).toBeNull(); expect(restores()).toHaveLength(1);
    await openRestore(); accept(); await screen.findByText(/数据恢复成功/);
    expect(new Headers(restores()[1]![1]?.headers).get(WORKSPACE_BINDING_HEADER)).toBe(validationHeaders[WORKSPACE_BINDING_HEADER]);
  });

  it.each([null, { ...validation, ok: "true" }, { ...validation, totalRecords: 6 }, { ...validation, stats: { resumes: -1, projects: 6 } }, { ...validation, manifest: { ...validation.manifest, tables: ["resumes", "resumes"] } }, { ...validation, manifest: { ...validation.manifest, appName: "other" } }])("坏校验%j不提供覆盖入口，文件密码保留并可重新验证", async value => {
    render(<><BackupManager /><ConfirmDialogHost /></>);
    await screen.findByText("简历 7 份");
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(value)));
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [file] } }); fireEvent.change(screen.getByLabelText("导入密码"), { target: { value: password } }); await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "完全覆盖并恢复系统数据" })).toBeNull(); expect((screen.getByLabelText("导入密码") as HTMLInputElement).value).toBe(password); expect(restores()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("备份文件"), { target: { files: [new File([file], file.name, { type: file.type })] } }); await screen.findByText("待恢复备份包详情");
  });
});
