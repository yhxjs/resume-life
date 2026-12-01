"use client";

import Link from "next/link";
import { LucideActionIcon } from "@/components/common/lucide-action-icon";
import { useEffect, useRef, useState } from "react";
import { HttpError, jsonFetch } from "@/lib/fetcher";
import { MCP_JOB_LIST_URL, WORKSPACE_BINDING_CONFLICT_CODE } from "@/lib/data-generation-contract";
import { btnGhost, btnPrimary } from "@/lib/ui";
import type { listManagementJobs, managementJobDetail, previewManagementCache } from "@/lib/mcp-management";

type Page = ReturnType<typeof listManagementJobs>;
type Detail = ReturnType<typeof managementJobDetail>;
type Cache = ReturnType<typeof previewManagementCache>;
const endpoint = "/api/settings/mcp/manage";
const statuses: Record<string, string> = { running: "运行中", succeeded: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断", invalidated: "恢复后失效" };
const operations: Record<string, string> = { export_resume: "简历导出", export_portfolio: "作品集导出", capture_project_repository: "仓库材料采集", extract_uploaded_file: "文件内容提取" };
const phases: Record<string, string> = { starting: "准备开始", waiting_resource: "等待可用资源", reading: "读取材料", parsing: "提取内容", rendering: "渲染文件", packaging: "打包产物", collecting: "采集材料", committing: "保存结果", succeeded: "完成", failed: "失败", cancelled: "取消" };
const units = { steps: "步", bytes: "字节", pages: "页", files: "个文件" };
const resultStates: Record<string, string> = { available: "可读取", expired: "已过期", unavailable: "缓存不可用", not_completed: "尚无已完成结果", invalidated: "恢复后失效" };
const time = (value: string) => new Date(value).toLocaleString();
const size = (value: number) => value < 1024 ? `${value} 字节`
  : value < 1024 ** 2 ? `${Number((value / 1024).toFixed(1))} KiB` : `${Number((value / 1024 ** 2).toFixed(2))} MiB`;
const message = (error: unknown) => error instanceof Error ? error.message : "操作失败，请刷新后重试";

export function McpJobManager({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen), [status, setStatus] = useState("");
  const section = useRef<HTMLElement>(null);
  const [workspaceChanged, setWorkspaceChanged] = useState(false);
  const [page, setPage] = useState<(Page & { cursor: string | null }) | null>(null), [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ jobId: string; binding: string; status: string } | null>(null), [detail, setDetail] = useState<Detail | null>(null);
  const [cache, setCache] = useState<Cache | null>(null);
  const [listRefresh, setListRefresh] = useState(0), [detailRefresh, setDetailRefresh] = useState(0);
  const [loaded, setLoaded] = useState(""), [pending, setPending] = useState(false), [error, setError] = useState("");
  const [listError, setListError] = useState(""), [detailError, setDetailError] = useState("");
  const requestKey = JSON.stringify([status, cursor, listRefresh]), loading = open && loaded !== requestKey;
  const [notice, setNotice] = useState(""), [confirmCancel, setConfirmCancel] = useState(false);
  const alive = useRef(true), action = useRef<AbortController | null>(null);
  const listReading = useRef(false), detailReading = useRef(false);
  const pollList = page?.items.some(row => row.status === "running") ?? false;
  const pollDetail = (detail?.job.status ?? selected?.status) === "running";
  function handleError(error: unknown, display: (text: string) => void) {
    if (error instanceof HttpError && error.code === WORKSPACE_BINDING_CONFLICT_CODE && error.status === 409) {
      action.current?.abort();
      setWorkspaceChanged(true);
    } else display(message(error));
  }
  function refreshBoth() {
    setListRefresh(value => value + 1);
    setDetailRefresh(value => value + 1);
  }
  useEffect(() => { alive.current = true; return () => { alive.current = false; action.current?.abort(); }; }, []);
  useEffect(() => { if (initiallyOpen) section.current?.scrollIntoView?.(); }, [initiallyOpen]);
  useEffect(() => {
    if (!open || workspaceChanged) return;
    const controller = new AbortController();
    listReading.current = true;
    const query = new URLSearchParams({ limit: "20" });
    if (status) query.set("status", status);
    if (cursor) query.set("cursor", cursor);
    jsonFetch<Page>(`${endpoint}?${query}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setPage({ ...value, cursor }); setListError(""); } })
      .catch(error => { if (!controller.signal.aborted) handleError(error, setListError); })
      .finally(() => { if (!controller.signal.aborted) { listReading.current = false; setLoaded(requestKey); } });
    return () => { controller.abort(); listReading.current = false; };
  }, [open, status, cursor, requestKey, workspaceChanged]);
  useEffect(() => {
    if (!open || !selected || workspaceChanged) return;
    const controller = new AbortController();
    detailReading.current = true;
    const query = new URLSearchParams({ view: "detail", jobId: selected.jobId, binding: selected.binding });
    jsonFetch<Detail>(`${endpoint}?${query}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setDetail(value); setDetailError(""); } })
      .catch(error => { if (!controller.signal.aborted) handleError(error, setDetailError); })
      .finally(() => { if (!controller.signal.aborted) detailReading.current = false; });
    return () => { controller.abort(); detailReading.current = false; };
  }, [open, selected, detailRefresh, workspaceChanged]);
  useEffect(() => {
    if (!open || workspaceChanged || pending || !(pollList || pollDetail)) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      if (pollList && !listReading.current) setListRefresh(value => value + 1);
      if (pollDetail && !detailReading.current) setDetailRefresh(value => value + 1);
    }, 5000);
    return () => clearInterval(timer);
  }, [open, workspaceChanged, pending, pollList, pollDetail]);
  async function perform(kind: "preview" | "cleanup" | "cancel") {
    if (action.current || kind === "cleanup" && !cache || kind === "cancel" && !selected) return;
    const controller = new AbortController(); action.current = controller; setPending(true); setError(""); setNotice("");
    try {
      if (kind === "preview") {
        const result = await jsonFetch<Cache>(`${endpoint}?view=cache`, { signal: controller.signal });
        if (alive.current) setCache(result);
      } else {
        const body = kind === "cleanup" ? { action: "cleanup", previewToken: cache!.previewToken } : { action: "cancel", jobId: selected!.jobId, binding: selected!.binding };
        const result = await jsonFetch<{ removedEntries?: number }>(endpoint, { method: "POST", body: JSON.stringify(body), signal: controller.signal });
        if (alive.current) {
          setNotice(kind === "cleanup" ? `已清理 ${result.removedEntries} 项临时缓存。` : "已处理取消请求，请查看任务最终状态。");
          if (kind === "cleanup") setCache(null);
          setConfirmCancel(false); refreshBoth();
        }
      }
    } catch (error) {
      if (alive.current && !controller.signal.aborted) { handleError(error, setError); if (kind === "cleanup") setCache(null); }
    } finally { action.current = null; if (alive.current) setPending(false); }
  }
  return <section ref={section} aria-labelledby="mcp-tasks-title" className="min-w-0 space-y-4 border-y border-line py-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id="mcp-tasks-title" className="text-lg font-semibold">本地 Agent 任务与缓存</h2>
      <button className={btnGhost} disabled={pending} onClick={() => { setOpen(value => !value); setError(""); setListError(""); setDetailError(""); setSelected(null); setDetail(null); setListRefresh(value => value + 1); }} aria-expanded={open}><LucideActionIcon name={open ? "chevron-up" : "chevron-down"} />{open ? "收起任务管理" : "打开任务管理"}</button>
    </div>
    {open && workspaceChanged && <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-danger">工作区已切换或数据已恢复，请重新加载任务管理。</p>
      <a href={MCP_JOB_LIST_URL} className={btnGhost}><LucideActionIcon name="refresh-cw" />重新加载设置页</a>
    </div>}
    {open && !workspaceChanged && <>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm"><LucideActionIcon name="list-filter" />任务状态 <select aria-label="筛选任务状态" className="rounded border border-line bg-card p-2" value={status} disabled={pending} onChange={event => { setStatus(event.target.value); setCursor(null); setPage(null); setSelected(null); setDetail(null); setConfirmCancel(false); setError(""); setListError(""); setDetailError(""); }}>
          <option value="">全部</option>{Object.entries(statuses).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select></label>
        <button className={btnGhost} title="刷新任务" aria-label="刷新任务" disabled={loading || pending} onClick={() => { setError(""); setListError(""); setDetailError(""); refreshBoth(); }}><LucideActionIcon name="refresh-cw" /></button>
        <button className={btnGhost} disabled={pending} onClick={() => void perform("preview")}><LucideActionIcon name="trash-2" />预览缓存清理</button>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {listError && <p role="alert" className="text-sm text-danger">{listError}</p>}
      {detailError && <p role="alert" className="text-sm text-danger">{detailError}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {loading && <p role="status" className="text-sm text-muted">正在读取任务…</p>}
      {!loading && page?.items.length === 0 && <p className="text-sm text-muted">{page.nextCursor
        ? "本页没有符合条件的任务，可继续查看更早的任务。"
        : page.cursor ? "没有更多符合条件的任务。" : "没有符合条件的任务。"}</p>}
      {page && <ul aria-label="本地任务列表" className="divide-y divide-line">{page.items.map(job => <li key={job.jobId} className="py-3">
        <div className="flex flex-wrap items-center justify-between gap-2"><div><span className="font-medium">{operations[job.operation] ?? job.operation}</span> · {statuses[job.status] ?? job.status}
          <p className="text-xs text-muted">{time(job.createdAt)} · 耗时 {(job.elapsedMs / 1000).toFixed(1)} 秒</p>
          {job.progress && <p className="text-sm">{phases[job.progress.phase] ?? job.progress.phase} · {job.progress.completed}{job.progress.total !== null && `/${job.progress.total}`} {units[job.progress.unit]}</p>}
        </div><button className={btnGhost} title="查看任务详情" aria-label="查看任务详情" disabled={pending} onClick={() => { setSelected({ jobId: job.jobId, binding: page.binding, status: job.status }); setDetail(null); setDetailError(""); setConfirmCancel(false); }}><LucideActionIcon name="chevron-right" /></button></div>
      </li>)}</ul>}
      <div className="flex gap-2">{page?.cursor && <button className={btnGhost} aria-label="返回第一页" title="返回第一页" disabled={loading} onClick={() => { setCursor(null); setListRefresh(value => value + 1); }}><LucideActionIcon name="chevrons-left" /></button>}
        {page?.nextCursor && <button className={btnGhost} aria-label="下一页任务" title="下一页任务" disabled={loading} onClick={() => { setCursor(page.nextCursor); setListRefresh(value => value + 1); }}><LucideActionIcon name="chevron-right" /></button>}</div>
      {detail && <div aria-label="任务详情" className="min-w-0 space-y-3 border-t border-line pt-4">
        <h3 className="font-semibold">{operations[detail.job.operation]} · {statuses[detail.job.status]}</h3>
        <p className="break-all text-xs text-muted">任务编号：{detail.job.jobId}</p>
        {detail.job.progress && <p className="text-sm">最近阶段：{phases[detail.job.progress.phase] ?? detail.job.progress.phase} · {detail.job.progress.completed}{detail.job.progress.total !== null && `/${detail.job.progress.total}`} {units[detail.job.progress.unit]}</p>}
        <p className="text-sm">最近心跳：{time(detail.job.lastHeartbeatAt)}{detail.job.errorCode ? ` · 错误：${detail.job.errorCode}` : ""}</p>
        <p className="text-sm">结果：{resultStates[detail.job.resultState]}{detail.job.expiresAt ? ` · 保留至 ${time(detail.job.expiresAt)}` : ""}</p>
        <p className="text-sm text-muted">{detail.job.guidance}</p>
        {detail.resultError && <p role="alert" className="text-sm text-danger">{detail.resultError}</p>}
        {detail.records?.length ? <ul className="flex flex-wrap gap-3">{detail.records.map(row => <li key={row.href}><a className="text-sm underline" href={row.href}>{row.label}</a></li>)}</ul>
          : detail.job.record ? <Link className="text-sm underline" href={detail.job.record.href}>{detail.job.record.label}</Link>
          : detail.job.operation === "extract_uploaded_file" && <p className="text-sm text-muted">没有关联的正式导入记录。</p>}
        {detail.download && <p><a className={`${btnPrimary} max-w-full`} href={detail.download.href}><LucideActionIcon name="download" /><span className="min-w-0 break-all whitespace-normal">下载 {detail.download.filename}（{size(detail.download.byteLength)}）</span></a></p>}
        {detail.result && <details><summary className="cursor-pointer text-sm">查看任务结果与读取入口</summary><pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(detail.result, null, 2)}</pre></details>}
        {detail.job.status === "running" && <div>{confirmCancel ? <div className="space-y-2"><p className="text-sm">取消会停止尚未提交的工作。确认后以返回的最终状态为准。</p><button className={btnGhost} disabled={pending} onClick={() => void perform("cancel")}>确认取消任务</button><button className={btnGhost} disabled={pending} onClick={() => setConfirmCancel(false)}>继续等待</button></div>
          : <button className={btnGhost} disabled={pending} onClick={() => setConfirmCancel(true)}>取消此任务</button>}</div>}
      </div>}
      {cache && <div aria-label="缓存清理预览" className="space-y-3 border-t border-line pt-4">
        <h3 className="font-semibold">缓存清理预览</h3><p className="text-sm">已使用 {size(cache.totalBytes)} / {size(cache.policy.maxBytes)}。</p>
        <p className="text-sm">本次可清理 {cache.candidates.length} 项，共 {size(cache.candidates.reduce((n, row) => n + row.bytes, 0))}；另有 {cache.remainingCandidates} 项需下一次预览。</p>
        <ul className="max-h-48 overflow-auto text-xs text-muted">{cache.candidates.map(row => <li key={`${row.kind}:${row.id}`}>{row.kind} · {row.reason === "expired" ? "已过期" : row.reason === "restored" ? "恢复后失效" : "无引用临时产物"} · {size(row.bytes)}</li>)}</ul>
        <p className="text-sm text-muted">清理临时结果和过期文件，保留正式资料、历史记录与防重回执。预览变化时需要重新读取。</p>
        <button className={btnGhost} disabled={pending || !cache.candidates.length} onClick={() => void perform("cleanup")}>确认清理这批缓存</button>
      </div>}
    </>}
  </section>;
}
