"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { alertDialog } from "@/components/common/confirm-dialog";
import { ToolHistoryDeletionFeedback } from "@/components/common/tool-history-deletion-feedback";
import { Empty, Loading, LoadError } from "@/components/common/ui-bits";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { jsonFetch } from "@/lib/fetcher";
import { btnGhost, btnPrimary, inputCls } from "@/lib/ui";
import { errorMessage } from "@/lib/error-message";
import { readResumeList, readResumeListBinding, type ResumeListItem } from "@/lib/resume-history";
import { useResumeDeletion } from "@/hooks/use-resume-deletion";
import { workspaceHref } from "@/lib/api-fetch";
import { WORKSPACE_BINDING_HEADER } from "@/lib/data-generation-contract";
import { downloadDirectoryMarkdown } from "@/lib/resume-export-client";

export default function ResumesPage() {
  const router = useRouter();
  const [directory, setDirectory] = useState<{ items: ResumeListItem[]; binding: string } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [copyingId, setCopyingId] = useState<number | null>(null);
  const [loadRequest, setLoadRequest] = useState<{ binding?: string }>({});
  const titleRef = useRef(title);
  const pageSession = useRef<AbortController | null>(null);
  const mutation = useRef<"create" | "copy" | null>(null);
  const deletion = useResumeDeletion(retryLoad);
  const visibleItems = directory?.items.filter(item => !deletion.deletedIds.has(item.id)) ?? [];
  const locked = creating || copyingId !== null || deletion.busy;

  useLayoutEffect(() => {
    const controller = new AbortController(); pageSession.current = controller;
    return () => { controller.abort(); if (pageSession.current === controller) pageSession.current = null; };
  }, []);
  function isCurrent(session: AbortController) { return pageSession.current === session && !session.signal.aborted; }

  function retryLoad() {
    if (!pageSession.current || pageSession.current.signal.aborted) return;
    setLoadError("");
    setLoadRequest({ binding: directory?.binding });
  }

  useEffect(() => {
    const controller = new AbortController();
    let binding: string;
    jsonFetch<unknown>("/api/resumes", {
      signal: controller.signal, cache: "no-store",
      headers: loadRequest.binding ? { [WORKSPACE_BINDING_HEADER]: loadRequest.binding } : undefined,
    }, headers => {
      binding = readResumeListBinding(headers);
      if (loadRequest.binding && binding !== loadRequest.binding) throw new Error("简历目录所属工作区已改变，请重新打开目录");
    })
      .then((data) => {
        if (!controller.signal.aborted) {
          setDirectory({ items: readResumeList(data), binding });
          setLoadError("");
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) setLoadError(errorMessage(err));
      });
    return () => {
      controller.abort();
    };
  }, [loadRequest]);

  async function create() {
    const session = pageSession.current; const name = titleRef.current.trim();
    if (!directory || !session || !isCurrent(session) || mutation.current || !deletion.canStart() || !name) return;
    mutation.current = "create";
    setCreating(true);
    try {
      const data = await jsonFetch<{ id: number }>("/api/resumes", {
        method: "POST",
        headers: { "Content-Type": "application/json", [WORKSPACE_BINDING_HEADER]: directory.binding },
        body: JSON.stringify({ title: name }), signal: session.signal,
      });
      if (!isCurrent(session)) return;
      if (!data || !Number.isSafeInteger(data.id) || data.id <= 0) throw new Error("创建简历响应不完整，请先核对简历目录再决定是否重新创建");
      router.push(workspaceHref(`/resumes/${data.id}`, directory.binding));
    } catch (err) {
      if (!isCurrent(session)) return;
      await alertDialog({ title: "创建失败", message: errorMessage(err), signal: session.signal });
      if (!isCurrent(session)) return;
      mutation.current = null;
      setCreating(false);
    }
  }

  async function copyResume(id: number) {
    const session = pageSession.current;
    if (!directory || !session || !isCurrent(session) || mutation.current || !deletion.canStart() || !visibleItems.some(item => item.id === id)) return;
    mutation.current = "copy";
    setCopyingId(id);
    try {
      const data = await jsonFetch<{ id: number }>(`/api/resumes/${id}/copy`, {
        method: "POST", signal: session.signal, headers: { [WORKSPACE_BINDING_HEADER]: directory.binding },
      });
      if (!isCurrent(session)) return;
      if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 || data.id === id) throw new Error("复制简历响应不完整，请先核对简历目录再决定是否重新复制");
      retryLoad();
    } catch (err) {
      if (!isCurrent(session)) return;
      await alertDialog({ title: "复制失败", message: errorMessage(err), signal: session.signal });
    } finally {
      if (isCurrent(session)) { mutation.current = null; setCopyingId(null); }
    }
  }

  async function downloadMarkdown(id: number) {
    const session = pageSession.current;
    if (!directory || !session || !isCurrent(session)) return;
    try {
      await downloadDirectoryMarkdown(id, directory.binding, session.signal);
    } catch (err) {
      if (isCurrent(session)) await alertDialog({ title: "导出失败", message: errorMessage(err), signal: session.signal });
    }
  }

  function remove(id: number) {
    if (!directory || mutation.current || !deletion.canStart()) return;
    const item = visibleItems.find(item => item.id === id);
    if (item) void deletion.remove(item, directory.binding);
  }

  return (
    <div className="mx-auto min-w-0 max-w-7xl space-y-8 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-5">
        <div>
          <h1 className="font-serif text-[28px] sm:text-[32px] font-bold text-ink leading-tight">简历管理中心</h1>
          <p className="mt-1 max-w-prose text-sm text-muted leading-relaxed">
            为不同岗位维护多份简历，可导入 PDF 或 Word、调整模块并添加自定义内容。
          </p>
        </div>
        {directory && (
          <Link href={workspaceHref("/resumes/import", directory.binding)} className={btnGhost}>
            <svg
              viewBox="0 0 20 20"
              fill="currentColor"
              className="h-4 w-4 shrink-0 text-muted"
              aria-hidden
            >
              <path d="M10.75 2.75a.75.75 0 0 0-1.5 0v8.614L6.295 8.235a.75.75 0 1 0-1.09 1.03l4.25 4.5a.75.75 0 0 0 1.09 0l4.25-4.5a.75.75 0 0 0-1.09-1.03l-2.955 3.129V2.75Z" />
              <path d="M3.5 12.75a.75.75 0 0 0-1.5 0v2.5A2.75 2.75 0 0 0 4.75 18h10.5A2.75 2.75 0 0 0 18 15.25v-2.5a.75.75 0 0 0-1.5 0v2.5c0 .69-.56 1.25-1.25 1.25H4.75c-.69 0-1.25-.56-1.25-1.25v-2.5Z" />
            </svg>
            <span>导入已有简历 (PDF/Word)</span>
          </Link>
        )}
      </div>

      {/* 快速新建简历横幅 */}
      <div className="rounded-2xl border border-line bg-card p-5 shadow-card-subtle flex flex-col sm:flex-row items-center justify-between gap-4 bg-grain">
        <div className="space-y-1 w-full sm:w-auto">
          <div className="flex items-center gap-2">
            <span aria-hidden className="h-[9px] w-[9px] rounded-[1px] bg-primary" />
            <span className="font-serif font-bold text-sm text-ink">创建新简历</span>
          </div>
          <p className="text-xs text-muted">按目标岗位建立简历，编辑后手动发布版本（例如：前端工程师 / 架构师）</p>
        </div>
        <div className="flex w-full sm:w-auto items-center gap-2.5">
          <input
            className={`${inputCls} sm:w-80`}
            aria-label="新简历标题"
            value={title}
            disabled={locked}
            onChange={(e) => { if (mutation.current || !deletion.canStart()) return; titleRef.current = e.target.value; setTitle(e.target.value); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void create(); }}
            placeholder="例如：高级前端工程师-外企远程..."
          />
          <button
            className={btnPrimary}
            onClick={create}
            disabled={locked || !directory || !title.trim()}
          >
            {creating ? "创建中…" : "立即创建"}
          </button>
        </div>
      </div>

      {loadError && <LoadError message={`简历列表加载失败：${loadError}`} onRetry={retryLoad} />}
      <ToolHistoryDeletionFeedback deletion={deletion} deletingLabel="正在删除简历及关联记录…" />
      {directory === null ? (
        !loadError && <Loading label="加载简历列表中…" />
      ) : visibleItems.length === 0 ? (
        <Empty
          action={
            <Link href={workspaceHref("/resumes/import", directory.binding)} className={btnPrimary}>
              导入 PDF / Word 简历
            </Link>
          }
        >
          还没有创建任何简历。输入标题创建第一份，或导入已有的本地简历快速提炼。
        </Empty>
      ) : (
        /* 现代化简历卡片阵列 */
        <div className="space-y-4">
          <div className="flex items-center justify-between text-xs text-muted border-b border-line pb-2.5 px-1">
            <span>共维护 {visibleItems.length} 份简历</span>
            <span>按最后更新时间排序</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {visibleItems.map((item, index) => item.id <= 0 ? (
              <article key={item.id} className="space-y-3 rounded-2xl border border-line bg-card p-5 shadow-card-subtle">
                <h2 className="font-serif text-lg font-bold text-ink">{item.title}</h2>
                <p className="text-sm text-muted">历史简历 #{item.id}。复制当前草稿后即可编辑，已发布版本保存在原记录中。</p>
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" className={btnGhost} disabled={locked} onClick={() => copyResume(item.id)}>
                    {copyingId === item.id ? "复制中…" : "复制当前草稿"}
                  </button>
                  {!!item.versions?.length && <Link href={workspaceHref(`/resumes/${item.id}/versions`, directory.binding)} className="text-sm text-primary underline">查看历史版本（{item.versions.length}）</Link>}
                </div>
              </article>
            ) : (
              <article
                key={item.id}
                aria-label={item.title}
                className="group relative flex flex-col justify-between rounded-2xl border border-line bg-card p-5 shadow-card-subtle transition-all duration-200 hover:border-primary/40 hover:shadow-card-float"
              >
                {/* 第一份或首推版本标记 */}
                {index === 0 && (
                  <div className="absolute right-0 top-0 rounded-bl-xl bg-primary px-3 py-0.5 text-[10px] font-bold text-on-primary shadow-xs">
                    常用主投版
                  </div>
                )}

                <div className="space-y-3">
                  <div className="flex items-start justify-between pr-14">
                    <div>
                      <Link
                        href={workspaceHref(`/resumes/${item.id}`, directory.binding)}
                        className="font-serif text-base sm:text-lg font-bold text-ink hover:text-primary transition-colors line-clamp-1"
                      >
                        {item.title}
                      </Link>
                      <p className="mt-1 font-mono text-[11px] text-faint">
                        最后修改：{new Date(item.updated_at).toLocaleString()}
                      </p>
                      <Link className="mt-2 inline-block text-xs text-primary underline underline-offset-4" href={workspaceHref(`/resumes/${item.id}/versions`, directory.binding)}>
                        {item.versions?.length ? `版本树 · ${item.versions.length} 个已发布版本` : "版本树 · 尚未发布"}
                      </Link>
                    </div>
                  </div>

                  {/* 模块标签胶囊 */}
                  <div className="flex flex-wrap gap-1.5 pt-1 text-[11px]">
                    <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-muted">
                      基本信息
                    </span>
                    <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-muted">
                      专业技能
                    </span>
                    <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-muted">
                      工作经历
                    </span>
                    <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-muted">
                      项目经历
                    </span>
                    <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-muted">
                      教育背景
                    </span>
                  </div>
                </div>

                {/* 底部操作集 */}
                <div className="mt-5 flex items-center justify-between border-t border-line/60 pt-3.5 text-xs">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => copyResume(item.id)}
                      disabled={locked}
                      className="text-muted hover:text-ink font-medium px-2 py-1 rounded hover:bg-surface transition-colors"
                      title="复制为此简历的新副本"
                    >
                      {copyingId === item.id ? "复制中…" : "复制"}
                    </button>
                    <Link
                      href={workspaceHref(`/resumes/${item.id}/print`, directory.binding)}
                      target="_blank"
                      className="text-muted hover:text-ink font-medium px-2 py-1 rounded hover:bg-surface transition-colors"
                      title="打开打印与 PDF 导出视图"
                    >
                      导出 PDF
                    </Link>
                    <button
                      type="button"
                      onClick={() => void downloadMarkdown(item.id)}
                      className="text-muted hover:text-ink font-medium px-2 py-1 rounded hover:bg-surface transition-colors"
                      title="导出为 Markdown (.md) 文件"
                    >
                      导出 MD
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(item.id)}
                      disabled={creating || copyingId !== null || (deletion.busy && deletion.phase !== "confirming")}
                      className="text-danger hover:underline px-2 py-1"
                      title="彻底删除此简历"
                    >
                      删除
                    </button>
                  </div>

                  <Link
                    href={workspaceHref(`/resumes/${item.id}`, directory.binding)}
                    className="inline-flex items-center gap-1 font-serif font-bold text-primary hover:underline"
                  >
                    <span>进入工作台精修</span>
                    <span aria-hidden>→</span>
                  </Link>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
