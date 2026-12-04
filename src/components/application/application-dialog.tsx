"use client";

import Link from "next/link";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InlineError } from "@/components/common/inline-error";
import { LoadingOverlay } from "@/components/common/loading-overlay";
import { modalOverlayCls, dialogCardCls, btnPrimary, btnGhost, inputCls, textareaCls, textareaShortCls, labelCls } from "@/lib/ui";
import { STAGE_CONFIG, ROUND_STATUS_CONFIG, type Application, type ApplicationStage, type CreateApplicationInput } from "@/lib/applications-types";
import { HttpError, jsonFetch } from "@/lib/fetcher";
import { readSavedApplication } from "@/lib/application-save-response";
import { formatFriendlyDateTime, fromLocalDateTime, toLocalDateTime } from "@/lib/application-datetime";
import { useModalFocus } from "@/hooks/use-modal-focus";
import { useResumeOptions } from "@/hooks/use-resume-options";
import { useResumeVersionSelection } from "@/hooks/use-resume-version-selection";
import { useCursorList } from "@/hooks/use-cursor-list";
import { ResumeVersionSelect } from "@/components/resume/resume-version-select";
import { errorMessage } from "@/lib/error-message";
import { DateTimePicker } from "@/components/common/date-time-picker";
import { APPLICATION_TERMINAL_STAGES, APPLICATION_TERMINAL_STAGE_CONFIG, type ApplicationTerminalStage } from "@/lib/applications-types";
import { changedTextRanges } from "@/lib/resume-inline-diff";

function CapturedJdComparison({ before, after }: { before: string; after: string }) {
  const ranges = useMemo(() => changedTextRanges(before, after), [before, after]);
  return <details className="my-2 rounded border border-line p-3 text-xs">
    <summary className="cursor-pointer">对照原 JD 与本次采集内容</summary>
    <div className="mt-3 grid gap-4 sm:grid-cols-2">{(["before", "after"] as const).map(side => {
      const content = side === "before" ? before : after;
      const spans = ranges[side];
      return <div key={side}><h3 className="font-semibold">{side === "before" ? "原 JD（删除内容）" : "本次采集（新增内容）"}</h3>
        <p className="mt-2 whitespace-pre-wrap">{spans.flatMap(({ start, end }, index) => [
          content.slice(spans[index - 1]?.end ?? 0, start), side === "before"
            ? <del key={index} className="bg-danger/15 text-danger">{content.slice(start, end)}</del>
            : <ins key={index} className="bg-primary/15 text-primary">{content.slice(start, end)}</ins>,
        ])}{content.slice(spans.at(-1)?.end ?? 0) || (!content ? "（空）" : "")}</p>
      </div>;
    })}</div>
  </details>;
}

interface InterviewOption {
  id: number;
  jd: string;
  created_at: string;
  answered: number;
  rounds: number;
}

interface SeriesOption {
  id: number;
  jd: string;
  created_at: string;
  rounds_done: number;
  rounds_total: number;
}

interface ApplicationDialogProps {
  initialData?: Application | null;
  capture?: { company: string; role: string; jd: string; source_url: string; salary_range?: string; location?: string; warning?: string };
  onDuplicate?: () => void;
  defaultStage?: ApplicationStage;
  stageOverride?: ApplicationStage;
  initialInterviewDate?: Date;
  onClose: () => void;
  onSuccess: (saved: Application) => void;
}

export function ApplicationDialog(props: ApplicationDialogProps) {
  const key = JSON.stringify([props.initialData?.id ?? null, props.stageOverride ?? null, props.initialData ? null : props.defaultStage ?? "interested", props.initialData ? null : props.initialInterviewDate?.getTime() ?? null]);
  return <ApplicationDialogContent key={key} {...props} />;
}

function ApplicationDialogContent({
  initialData,
  capture,
  onDuplicate,
  defaultStage = "interested",
  stageOverride,
  initialInterviewDate,
  onClose,
  onSuccess,
}: ApplicationDialogProps) {
  const isEdit = Boolean(initialData);
  const formId = useId();
  const active = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const unknownResult = useRef(false);
  const pendingSave = useRef<{ payload: CreateApplicationInput; id: number | null } | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useModalFocus(true, close, '[data-initial-focus]');

  const [company, setCompany] = useState(initialData?.company ?? capture?.company ?? "");
  const [role, setRole] = useState(initialData?.role ?? capture?.role ?? "");
  const [salaryRange, setSalaryRange] = useState(initialData?.salary_range ?? capture?.salary_range ?? "");
  const [stage, setStage] = useState<ApplicationStage>(stageOverride ?? initialData?.stage ?? defaultStage);
  const [batchName, setBatchName] = useState(initialData?.batch_name ?? "");
  const [hiringStage, setHiringStage] = useState<ApplicationTerminalStage | "">(initialData?.hiring_stage ?? "");
  const [terminalStage, setTerminalStage] = useState<ApplicationTerminalStage | "">(initialData?.terminal_stage ?? initialData?.hiring_stage ?? "");
  const [terminalReason, setTerminalReason] = useState(initialData?.terminal_reason ?? "");
  const requireTermination = stage === "rejected";
  const [resumeId, setResumeId] = useState<string>(
    initialData?.resume_id ? String(initialData.resume_id) : ""
  );
  const [jd, setJd] = useState(initialData?.jd ?? capture?.jd ?? "");
  const [interviewId, setInterviewId] = useState<string>(
    initialData?.interview_id ? String(initialData.interview_id) : ""
  );
  const [interviewSeriesId, setInterviewSeriesId] = useState<string>(
    initialData?.interview_series_id ? String(initialData.interview_series_id) : ""
  );
  const [nextInterviewAt, setNextInterviewAt] = useState(
    toLocalDateTime(initialData?.next_interview_at ?? "")
  );
  const [notes, setNotes] = useState(initialData?.notes ?? (capture?.location ? "工作地点：" + capture.location : ""));

  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [error, setError] = useState("");
  const [optionsReloadVersion, setOptionsReloadVersion] = useState(0);
  const locked = saving || unconfirmed;

  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; operation.current?.abort(); operation.current = null; };
  }, []);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  function close() { if (active.current && !operation.current) onClose(); }
  function isCurrent(controller: AbortController) { return active.current && operation.current === controller && !controller.signal.aborted; }
  function freezeInput(event: React.SyntheticEvent) { if (operation.current || unknownResult.current) event.stopPropagation(); }

  const interviewOptions = useCursorList<InterviewOption>({
    queryKey: "application-interview-options",
    buildUrl: (cursor) => `/api/interviews${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    delay: 0,
  });
  const seriesOptions = useCursorList<SeriesOption>({
    queryKey: "application-series-options",
    buildUrl: (cursor) => `/api/interviews/series${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    delay: 0,
  });
  const interviews = interviewOptions.items ?? [];
  const series = seriesOptions.items ?? [];

  const { resumes, resumesError } = useResumeOptions(optionsReloadVersion);
  const selectedResume = resumes?.find((resume) => String(resume.id) === resumeId);
  const { resumeVersionId, setResumeVersionId } = useResumeVersionSelection(
    selectedResume,
    initialData?.resume_id === Number(resumeId) ? initialData.resume_version_id : null,
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!active.current || operation.current || unknownResult.current) return;
    if (!company.trim()) {
      setError("公司名称不能为空");
      return;
    }
    if (!role.trim()) {
      setError("岗位名称不能为空");
      return;
    }
    if (resumeId && !resumeVersionId) {
      setError("请选择已发布的简历版本；尚未发布时，请先到简历编辑器发布。");
      return;
    }

    if (requireTermination && (!terminalStage || !terminalReason.trim())) {
      setError("请选择终止阶段并填写终止原因");
      return;
    }
    let payload: CreateApplicationInput;
    try {
      payload = {
        company: company.trim(),
        role: role.trim(),
        ...(!isEdit && capture && { source_url: capture.source_url }),
        salary_range: salaryRange.trim(),
        stage,
        ...(batchName !== initialData?.batch_name && { batch_name: batchName.trim() }),
        hiring_stage: hiringStage || (stage === "applied" ? "resume_screening" : null),
        ...(requireTermination && { terminal_stage: terminalStage as ApplicationTerminalStage }),
        ...(requireTermination && (initialData?.stage !== "rejected" || terminalReason !== initialData.terminal_reason)
          && { terminal_reason: terminalReason.trim() }),
        resume_id: resumeId ? Number(resumeId) : null,
        resume_version_id: resumeId && resumeVersionId ? resumeVersionId : null,
        jd: jd.trim(),
        interview_id: interviewId ? Number(interviewId) : null,
        interview_series_id: interviewSeriesId ? Number(interviewSeriesId) : null,
        next_interview_at: fromLocalDateTime(nextInterviewAt, initialData?.next_interview_at),
        notes: notes.trim(),
      };
    } catch (err) { setError(errorMessage(err)); return; }
    const controller = new AbortController(); operation.current = controller;
    pendingSave.current = { payload, id: initialData?.id ?? null };
    setSaving(true); setError("");
    let saved: Application | undefined;
    try {
      let response: unknown;
      if (isEdit && initialData) {
        response = await jsonFetch<unknown>(`/api/applications/${initialData.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } else {
        response = await jsonFetch<unknown>("/api/applications", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      }
      if (!isCurrent(controller)) return;
      saved = readSavedApplication(response, initialData?.id ?? null, payload);
    } catch (err) {
      if (!isCurrent(controller)) return;
      if (err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        pendingSave.current = null; setError(errorMessage(err));
        if (!isEdit && capture && err.status === 409 && err.message === "该职位已有投递记录") onDuplicate?.();
      } else {
        unknownResult.current = true; setUnconfirmed(true);
        setError(`保存结果尚未确认：${errorMessage(err)}。可能已写入，请先核对投递记录，避免重复保存；草稿已保留。`);
      }
    } finally {
      if (isCurrent(controller) && !saved) { operation.current = null; setSaving(false); }
    }
    if (saved && isCurrent(controller)) onSuccess(saved);
  }

  async function checkSave() {
    const pending = pendingSave.current;
    if (!active.current || operation.current || !unknownResult.current || !pending?.id) return;
    const controller = new AbortController(); operation.current = controller;
    setSaving(true); setError("");
    let saved: Application | undefined;
    try {
      const response = await jsonFetch<unknown>(`/api/applications/${pending.id}`, { signal: controller.signal, cache: "no-store" });
      if (!isCurrent(controller)) return;
      saved = readSavedApplication(response, pending.id, pending.payload);
      unknownResult.current = false; setUnconfirmed(false);
    } catch (err) {
      if (isCurrent(controller)) setError(`核对失败：${errorMessage(err)}。保存结果仍未确认，草稿已保留，请核对记录后再决定下一步。`);
    } finally {
      if (isCurrent(controller) && !saved) { operation.current = null; setSaving(false); }
    }
    if (saved && isCurrent(controller)) onSuccess(saved);
  }

  return (
    <div ref={dialogRef} tabIndex={-1} className={modalOverlayCls} onClick={close} role="dialog" aria-modal="true" aria-labelledby={`${formId}-title`}>
      <div
        className={`relative ${dialogCardCls} max-w-2xl w-full max-h-[90vh] overflow-y-auto`}
        onClick={(e) => e.stopPropagation()}
      >
        <LoadingOverlay
          show={saving}
          message={unconfirmed ? "正在核对保存状态…" : isEdit ? "正在保存投递修改…" : "正在创建投递记录…"}
          description={unconfirmed ? "只读取当前投递，不会再次提交保存。" : "正在持久化投递档案与关联备战资料，请稍候…"}
        />
        <div className="flex items-center justify-between border-b border-line pb-3.5">
          <h2 id={`${formId}-title`} className="font-serif text-lg font-bold text-ink">
            {isEdit ? "编辑求职投递卡片" : "新建求职投递"}
          </h2>
          <button
            type="button"
            onClick={close}
            disabled={saving}
            className="text-muted hover:text-ink transition-colors p-1"
            aria-label="关闭弹窗"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {error && (
          <div ref={errorRef} role="alert" tabIndex={-1} className="mt-3 space-y-3 rounded-lg border border-danger/30 bg-danger-wash p-3 text-xs text-danger outline-none focus-visible:ring-2 focus-visible:ring-danger/40">
            {error}
            {unconfirmed && <div className="flex flex-wrap items-center gap-3">
              {isEdit && <button type="button" className={btnGhost} disabled={saving} onClick={() => void checkSave()}>重新读取保存状态</button>}
              <Link href={initialData ? `/applications/${initialData.id}/prepare` : "/applications"} target="_blank" rel="noopener noreferrer" className={btnGhost}>核对投递记录</Link>
              <p>核对记录将在新窗口打开，当前草稿继续保留。</p>
            </div>}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-4 text-sm">
          <fieldset disabled={locked} className="min-w-0 space-y-4" onChangeCapture={freezeInput} onClickCapture={freezeInput}>
          {/* 公司名称与岗位 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${formId}-company`} className={labelCls}>
                公司名称 <span className="text-danger">*</span>
              </label>
              <input
                id={`${formId}-company`}
                type="text"
                value={company}
                onChange={(e) => setCompany(e.target.value)}
                placeholder="如：字节跳动、阿里巴巴"
                className={inputCls}
                data-initial-focus
                required
              />
            </div>
            <div>
              <label htmlFor={`${formId}-role`} className={labelCls}>
                目标岗位 <span className="text-danger">*</span>
              </label>
              <input
                id={`${formId}-role`}
                type="text"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="如：资深前端架构师"
                className={inputCls}
                required
              />
            </div>
          </div>

          {/* 阶段选择与薪资 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${formId}-stage`} className={labelCls}>当前阶段</label>
              <select
                id={`${formId}-stage`}
                value={stage}
                onChange={(e) => {
                  const next = e.target.value as ApplicationStage;
                  setStage(next);
                  if (next === "applied") setHiringStage("resume_screening");
                  else if (next === "interested" || (next !== "rejected" && hiringStage === "resume_screening")) setHiringStage("");
                  if (next === "rejected" && !terminalStage) setTerminalStage(hiringStage);
                }}
                className={inputCls}
              >
                {(Object.keys(STAGE_CONFIG) as ApplicationStage[]).map((st) => (
                  <option key={st} value={st}>
                    {STAGE_CONFIG[st].label} ({STAGE_CONFIG[st].desc})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${formId}-salary`} className={labelCls}>薪资范围 / 待遇待遇期望</label>
              <input
                id={`${formId}-salary`}
                type="text"
                value={salaryRange}
                onChange={(e) => setSalaryRange(e.target.value)}
                placeholder="如：25k-35k · 16薪"
                className={inputCls}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${formId}-batch`} className={labelCls}>投递批次</label>
              <input id={`${formId}-batch`} value={batchName} onChange={e => setBatchName(e.target.value)}
                className={inputCls} maxLength={100} placeholder="如：春招第一批、简历 V2" />
              <p className="mt-1 text-xs text-muted">同名批次一起统计；留空归为未分批。</p>
            </div>
            {stage !== "rejected" && (
              <div>
                <label htmlFor={`${formId}-hiring-stage`} className={labelCls}>当前招聘环节</label>
                <select id={`${formId}-hiring-stage`} value={hiringStage} onChange={e => setHiringStage(e.target.value as ApplicationTerminalStage | "")} className={inputCls}>
                  <option value="">{stage === "applied" ? "简历筛选（投递后默认）" : "尚未确定"}</option>
                  {APPLICATION_TERMINAL_STAGES.map(s => <option key={s} value={s}>{APPLICATION_TERMINAL_STAGE_CONFIG[s].label}</option>)}
                </select>
                <p className="mt-1 text-xs text-muted">进入后续环节表示前一环节已通过；等待结果时保留当前环节。</p>
              </div>
            )}
          </div>
          {stage === "rejected" && (
            <fieldset className="space-y-3 rounded-xl border border-line p-3">
              <legend className="px-1 text-sm font-medium text-ink">已终止 · 记录归因</legend>
              <p className="text-xs text-muted">只有确认结束的流程才标记终止；暂未回应或等待安排仍属于进行中。</p>
              <div>
                <label htmlFor={`${formId}-terminal-stage`} className={labelCls}>终止阶段{requireTermination ? " *" : ""}</label>
                <select id={`${formId}-terminal-stage`} value={terminalStage} onChange={e => setTerminalStage(e.target.value as ApplicationTerminalStage | "")} className={inputCls} required={requireTermination}>
                  <option value="">请选择终止阶段</option>
                  {APPLICATION_TERMINAL_STAGES.map(s => <option key={s} value={s}>{APPLICATION_TERMINAL_STAGE_CONFIG[s].label}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor={`${formId}-terminal-reason`} className={labelCls}>终止原因{requireTermination ? " *" : ""}</label>
                <textarea id={`${formId}-terminal-reason`} value={terminalReason} onChange={e => setTerminalReason(e.target.value)}
                  required={requireTermination} maxLength={1000} className={textareaShortCls} placeholder="如：技术面未通过、薪资未谈拢、主动退出" />
              </div>
            </fieldset>
          )}
          {!!initialData?.stage_history?.length && (
            <details className="rounded-xl border border-line p-3">
              <summary className="cursor-pointer text-sm font-medium text-ink">阶段履历（{initialData.stage_history.length} 条）</summary>
              <ol className="mt-3 space-y-3 text-xs">
                {initialData.stage_history.map(entry => (
                  <li key={entry.id} className="border-l-2 border-line pl-3">
                    <p className="text-ink">{entry.from_stage ? STAGE_CONFIG[entry.from_stage].label : "开始记录"} → {STAGE_CONFIG[entry.to_stage].label}
                      {entry.to_hiring_stage && ` · ${APPLICATION_TERMINAL_STAGE_CONFIG[entry.to_hiring_stage].label}`}
                    </p>
                    <p className="mt-0.5 text-muted">{entry.changed_at ? formatFriendlyDateTime(entry.changed_at) : "历史记录，阶段时间未知"}</p>
                    {entry.reason && <p className="mt-1 break-words text-muted">{entry.reason}</p>}
                  </li>
                ))}
              </ol>
            </details>
          )}

          {/* 关联简历与面试日程 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${formId}-resume`} className={labelCls}>关联简历</label>
              <select
                id={`${formId}-resume`}
                value={resumeId}
                disabled={saving}
                onChange={(e) => setResumeId(e.target.value)}
                className={inputCls}
              >
                <option value="">-- 未关联简历 --</option>
                {(resumes ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <span id={`${formId}-time-label`} className={labelCls}>下次面试时间 (约面/待面)</span>
              <DateTimePicker
                id={`${formId}-time`}
                ariaLabelledBy={`${formId}-time-label`}
                value={nextInterviewAt}
                initialDate={initialInterviewDate}
                onChange={setNextInterviewAt}
                placeholder="选择下次面试时间..."
              />
            </div>
          </div>

          <ResumeVersionSelect resume={selectedResume} value={resumeVersionId} onChange={setResumeVersionId} disabled={saving} />

          <p className="text-xs leading-relaxed text-muted">
            {initialData?.submitted_at
              ? "已保存固定投递版。这里的简历与 JD 修改只影响当前版，不会覆盖投递版。"
              : initialData?.stage === "applied"
                ? "投递快照缺失，无法还原当时内容。"
                : "首次标记为「已投递」时，会保存所选简历发布版本与本次 JD，之后不再覆盖。"}
            {!initialData?.submitted_at && stage === "applied" && !resumeId && " 当前未关联简历，仅保存 JD；稍后关联不会补入投递版。"}
          </p>

          {/* 关联模拟面试记录 */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${formId}-interview`} className={labelCls}>关联单轮模拟面试</label>
              <select
                id={`${formId}-interview`}
                value={interviewId}
                onChange={(e) => {
                  setInterviewId(e.target.value);
                  if (e.target.value) setInterviewSeriesId("");
                }}
                className={inputCls}
              >
                <option value="">-- 未关联单轮模考 --</option>
                {interviewId && !interviews.some((item) => String(item.id) === interviewId) && (
                  <option value={interviewId}>#{interviewId} · 当前关联的单轮面试</option>
                )}
                {interviews.map((inv) => (
                  <option key={inv.id} value={inv.id}>
                    #{inv.id} · {inv.jd.slice(0, 20)} ({inv.answered}/{inv.rounds}题)
                  </option>
                ))}
              </select>
              {interviewOptions.loading && <p role="status" className="mt-1 text-xs text-muted">正在加载单轮面试...</p>}
              {interviewOptions.listError && <p role="alert" className="mt-1 text-xs text-danger">单轮面试候选加载失败：{interviewOptions.listError}</p>}
              {(interviewOptions.hasMore || interviewOptions.listError) && (
                <button type="button" className={btnGhost} disabled={interviewOptions.loadingMore}
                  onClick={interviewOptions.failedCursor === null ? interviewOptions.reload : interviewOptions.loadMore}>
                  {interviewOptions.loadingMore ? "正在加载单轮面试..." : interviewOptions.listError ? "重试加载单轮面试" : "加载更多单轮面试"}
                </button>
              )}
            </div>
            <div>
              <label htmlFor={`${formId}-series`} className={labelCls}>或 关联进阶多轮面试</label>
              <select
                id={`${formId}-series`}
                value={interviewSeriesId}
                onChange={(e) => {
                  setInterviewSeriesId(e.target.value);
                  if (e.target.value) setInterviewId("");
                }}
                className={inputCls}
              >
                <option value="">-- 未关联进阶连打 --</option>
                {interviewSeriesId && !series.some((item) => String(item.id) === interviewSeriesId) && (
                  <option value={interviewSeriesId}>#{interviewSeriesId} · 当前关联的多轮面试</option>
                )}
                {series.map((s) => (
                  <option key={s.id} value={s.id}>
                    #{s.id} · {s.jd.slice(0, 20)} ({s.rounds_done}/{s.rounds_total}轮)
                  </option>
                ))}
              </select>
              {seriesOptions.loading && <p role="status" className="mt-1 text-xs text-muted">正在加载多轮面试...</p>}
              {seriesOptions.listError && <p role="alert" className="mt-1 text-xs text-danger">多轮面试候选加载失败：{seriesOptions.listError}</p>}
              {(seriesOptions.hasMore || seriesOptions.listError) && (
                <button type="button" className={btnGhost} disabled={seriesOptions.loadingMore}
                  onClick={seriesOptions.failedCursor === null ? seriesOptions.reload : seriesOptions.loadMore}>
                  {seriesOptions.loadingMore ? "正在加载多轮面试..." : seriesOptions.listError ? "重试加载多轮面试" : "加载更多多轮面试"}
                </button>
              )}
            </div>
          </div>

          {/* 若为编辑态且已有真实面试轮次记录，展示轮次列表提示 */}
          {isEdit && initialData?.interviews && initialData.interviews.length > 0 && (
            <div className="rounded-lg border border-line/70 bg-surface/70 p-3">
              <div className="flex items-center justify-between text-xs mb-2">
                <span className="font-semibold text-ink flex items-center gap-1.5">
                  <span>🎯</span>
                  <span>已登记真实面试轮次 ({initialData.interviews.length} 轮)</span>
                </span>
                <span className="text-[11px] text-muted">可在看板卡片上直接点击或新增轮次</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {initialData.interviews.map((r) => {
                  const cfg = ROUND_STATUS_CONFIG[r.status] || ROUND_STATUS_CONFIG.scheduled;
                  return (
                    <span
                      key={r.id}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium ${cfg.bg} ${cfg.color} ${cfg.border}`}
                    >
                      <span>{r.round_name}</span>
                      <span className="text-[10px] opacity-80">({cfg.label})</span>
                      {r.interview_time && <span className="text-[10px] font-mono opacity-80">· {formatFriendlyDateTime(r.interview_time)}</span>}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {resumesError && (
            <InlineError
              message={`简历候选加载失败：${resumesError}`}
              onRetry={() => setOptionsReloadVersion((version) => version + 1)}
            />
          )}

          {/* 岗位 JD */}
          {capture?.warning && <p role="status" className="rounded-lg border border-line bg-surface p-3 text-sm text-muted">{capture.warning}</p>}
          <div>
            <div className="flex items-center justify-between">
              <label htmlFor={`${formId}-jd`} className={labelCls}>岗位 JD / 职位要求</label>
              {initialData && capture && jd !== capture.jd && <button type="button" className={btnGhost} onClick={() => setJd(capture.jd)}>采用本次采集的 JD</button>}
              <span className="text-[11px] text-faint">用于复习、针对性模考与考点画像</span>
            </div>
            {initialData && capture && initialData.jd !== capture.jd && <CapturedJdComparison before={initialData.jd} after={capture.jd} />}
            <textarea
              id={`${formId}-jd`}
              value={jd}
              onChange={(e) => setJd(e.target.value)}
              placeholder="可直接粘贴招聘网站上的详细职位描述与任职要求..."
              className={`${textareaCls} font-mono text-xs`}
            />
          </div>

          {/* 备注 / 面试手记 */}
          {(initialData?.source_url || capture?.source_url) && <a className="text-sm text-primary hover:underline" href={initialData?.source_url ?? capture?.source_url} target="_blank" rel="noreferrer">打开职位原链接 ↗</a>}
          <div>
            <label htmlFor={`${formId}-notes`} className={labelCls}>投递备注 / 面试要点手记</label>
            <textarea
              id={`${formId}-notes`}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="如：猎头微信、面试官提问侧重点、复盘短板、薪资期望..."
              className={textareaShortCls}
            />
          </div>

          {/* 操作按钮栏 */}
          </fieldset>
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-line">
            <button type="button" onClick={close} disabled={saving} className={btnGhost}>
              取消
            </button>
            <button type="submit" disabled={locked || Boolean(resumeId && !resumeVersionId)} className={btnPrimary}>
              {saving ? "正在保存..." : isEdit ? "更新卡片" : "立即创建"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
