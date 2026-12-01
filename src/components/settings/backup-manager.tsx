"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { confirmDialog } from "@/components/common/confirm-dialog";
import { apiFetch, backupWorkspaceFetch } from "@/lib/api-fetch";
import { DATA_GENERATION_HEADER, WORKSPACE_BINDING_HEADER } from "@/lib/data-generation-contract";
import type { DatabaseStats } from "@/lib/backup";
import { BackupExportSection } from "./backup-export-section";
import { BackupRestoreSection } from "./backup-restore-section";
import {
  BACKUP_MEDIA_TYPE,
  VALIDATION_DEBOUNCE_MS,
  backupFilename,
  encodePasswordHeader,
  isCompatibleBackup,
  passwordError,
  readBackupValidation,
  readBackupRestoreConfirmation,
  describeBackupRestoreTarget,
  type BackupManifest,
  type BackupValidation,
  type Feedback,
} from "./backup-manager-utils";
import { errorMessage } from "@/lib/error-message";

export interface BackupManagerHandle {
  refreshStats: () => Promise<void>;
}

type BackupCommand = { kind: "export" | "restore"; controller: AbortController; allowingRetry?: boolean };
type RestoreTarget = { headers: Record<string, string>; description: string };
type ValidatedSelection = { file: File; password: string; sequence: number; backup: BackupValidation; target: RestoreTarget; retryTarget?: RestoreTarget };

function readWorkspaceHeaders(response: Response) {
  const generation = response.headers.get(DATA_GENERATION_HEADER);
  const binding = response.headers.get(WORKSPACE_BINDING_HEADER);
  if (!generation || !binding || !/^[a-f0-9]{64}$/.test(binding)) {
    throw new Error("当前工作区校验信息不完整，请刷新页面后重新核对");
  }
  return { [DATA_GENERATION_HEADER]: generation, [WORKSPACE_BINDING_HEADER]: binding };
}

export const BackupManager = forwardRef<BackupManagerHandle>(function BackupManager(_, ref) {
  const [dbStats, setDbStats] = useState<DatabaseStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);
  const [exportPassword, setExportPassword] = useState("");
  const [exportConfirmation, setExportConfirmation] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<Feedback | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const validationSequence = useRef(0);
  const validationAbort = useRef<AbortController | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [importPassword, setImportPassword] = useState("");
  const [validatedBackup, setValidatedBackup] = useState<BackupValidation | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [validating, setValidating] = useState(false);
  const [preserveAiConfig, setPreserveAiConfig] = useState(true);
  const [restorePhase, setRestorePhase] = useState<"idle" | "confirming" | "restoring" | "unknown" | "completed">("idle");
  const [allowingRetry, setAllowingRetry] = useState(false);
  const [restoreFeedback, setRestoreFeedback] = useState<Feedback | null>(null);
  const pageSession = useRef<AbortController | null>(null);
  const command = useRef<BackupCommand | null>(null);
  const selection = useRef<ValidatedSelection | null>(null);
  const statsTarget = useRef<RestoreTarget | null>(null);
  const statsRequest = useRef<Promise<RestoreTarget | null> | null>(null);
  const statsAbort = useRef<AbortController | null>(null);
  const preserveRef = useRef(true);
  const exportInput = useRef({ password: "", confirmation: "" });
  const restoring = restorePhase === "restoring";
  const locked = exporting || restorePhase !== "idle";

  useLayoutEffect(() => {
    const controller = new AbortController(); pageSession.current = controller;
    return () => { controller.abort(); statsAbort.current?.abort(); command.current?.controller.abort(); command.current = null; selection.current = null; pageSession.current = null; };
  }, []);
  function isCurrent(operation: BackupCommand) { return Boolean(pageSession.current && !pageSession.current.signal.aborted && command.current === operation && !operation.controller.signal.aborted); }

  const loadStats = useCallback((): Promise<RestoreTarget | null> => {
    const session = pageSession.current;
    if (!session || session.signal.aborted) return Promise.resolve(null);
    statsAbort.current?.abort();
    const controller = new AbortController();
    statsAbort.current = controller;
    setLoadingStats(true);
    async function read() {
      const previous = statsTarget.current;
      const response = await apiFetch("/api/backup/stats", { cache: "no-store", headers: previous?.headers, signal: controller.signal });
      if (response.status === 409) return null;
      const result = await response.json() as { ok?: boolean; stats?: DatabaseStats };
      if (!response.ok || result.ok !== true || !result.stats) throw new Error("无法读取当前工作区");
      const headers = readWorkspaceHeaders(response);
      if (previous && Object.entries(headers).some(([key, value]) => previous.headers[key] !== value)) return null;
      const target = { headers, description: describeBackupRestoreTarget(result.stats, headers[WORKSPACE_BINDING_HEADER]) };
      return { stats: result.stats, target };
    }
    const request: Promise<RestoreTarget | null> = read().catch(() => undefined).then(result => {
      if (session.signal.aborted) return null;
      if (statsRequest.current !== request) return statsRequest.current;
      statsAbort.current = null;
      // Retry transient reads on the next validation. A workspace conflict stays blocked.
      if (result === undefined) statsRequest.current = null;
      if (result) statsTarget.current = result.target;
      setDbStats(result?.stats ?? null);
      setLoadingStats(false);
      return result?.target ?? null;
    });
    statsRequest.current = request;
    return request;
  }, []);

  useImperativeHandle(ref, () => ({ refreshStats: async () => { await loadStats(); } }), [loadStats]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  function invalidateValidation() {
    selection.current = null;
    validationSequence.current += 1;
    validationAbort.current?.abort();
    validationAbort.current = null;
    setValidatedBackup(null);
    setValidationError(null);
    setValidating(false);
  }

  useEffect(() => {
    const sequence = ++validationSequence.current;
    validationAbort.current?.abort();
    validationAbort.current = null;
    setValidatedBackup(null);
    setValidating(false);

    if (!selectedFile || importPassword.length === 0) return;
    setValidationError(null);
    const invalidPassword = passwordError(importPassword);
    if (invalidPassword) {
      setValidationError(invalidPassword);
      return;
    }

    let controller: AbortController | null = null;
    const timeout = window.setTimeout(() => {
      controller = new AbortController();
      validationAbort.current = controller;
      setValidating(true);

      void (async () => {
        try {
          const target = await (statsRequest.current ?? loadStats());
          if (controller.signal.aborted || sequence !== validationSequence.current) return;
          if (!target) throw new Error(statsRequest.current ? "无法读取当前工作区，请刷新页面后重新核对" : "无法读取当前工作区，请重新选择备份文件或输入密码重试");
          const response = await apiFetch("/api/backup/validate", {
            method: "POST",
            headers: {
              "Content-Type": BACKUP_MEDIA_TYPE,
              "X-Resume-Life-Backup-Password": encodePasswordHeader(importPassword),
              ...target.headers,
            },
            body: selectedFile,
            signal: controller.signal,
          });
          const result = (await response.json()) as {
            ok?: boolean;
            error?: string;
            manifest?: BackupManifest;
            stats?: Record<string, number>;
            totalRecords?: number;
          };
          if (controller.signal.aborted || sequence !== validationSequence.current) return;
          if (!response.ok) throw new Error(result?.error ?? "备份校验失败");
          const backup = readBackupValidation(result);
          const workspaceHeaders = readWorkspaceHeaders(response);
          if (Object.entries(workspaceHeaders).some(([key, value]) => target.headers[key] !== value)) {
            throw new Error("工作区已切换，请刷新页面后重新核对");
          }
          selection.current = { file: selectedFile, password: importPassword, sequence, backup, target };
          setValidatedBackup(backup);
        } catch (error) {
          if (controller.signal.aborted || sequence !== validationSequence.current) return;
          setValidationError(error instanceof Error ? error.message : "备份校验失败");
        } finally {
          if (sequence === validationSequence.current) {
            setValidating(false);
            validationAbort.current = null;
          }
        }
      })();
    }, VALIDATION_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timeout);
      controller?.abort();
    };
  }, [selectedFile, importPassword, loadStats]);

  async function handleExport() {
    if (!pageSession.current || pageSession.current.signal.aborted || command.current || restorePhase === "completed") return;
    const { password, confirmation } = exportInput.current;
    setExportFeedback(null);
    const invalidPassword = passwordError(password);
    if (invalidPassword) {
      setExportFeedback({ kind: "err", text: invalidPassword });
      return;
    }
    if (password !== confirmation) {
      setExportFeedback({ kind: "err", text: "两次输入的导出密码不一致" });
      return;
    }

    const controller = new AbortController();
    const operation: BackupCommand = { kind: "export", controller }; command.current = operation;
    setExporting(true);
    setExportFeedback({ kind: "progress", text: "正在生成加密备份…" });
    try {
      const response = await apiFetch("/api/backup/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, confirmation }),
        signal: controller.signal,
      });
      if (!isCurrent(operation)) return;
      if (!response.ok) {
        const failure = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(failure?.error ?? `HTTP ${response.status}`);
      }

      const blob = await response.blob();
      if (!isCurrent(operation)) return;
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = backupFilename(response.headers.get("Content-Disposition"));
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.URL.revokeObjectURL(url);

      setExportPassword("");
      setExportConfirmation("");
      exportInput.current = { password: "", confirmation: "" };
      setExportFeedback({ kind: "ok", text: "加密备份导出成功" });
    } catch (error) {
      if (!isCurrent(operation)) return;
      setExportFeedback({
        kind: "err",
        text: `导出失败：${errorMessage(error)}`,
      });
    } finally {
      if (isCurrent(operation)) {
        command.current = null;
        setExporting(false);
      }
    }
  }

  function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    if (command.current || restorePhase === "completed") return;
    const file = event.target.files?.[0];
    invalidateValidation();
    setRestoreFeedback(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (!isCompatibleBackup(file)) {
      setSelectedFile(null);
      event.target.value = "";
      setValidationError(file.name.toLowerCase().endsWith(".json")
        ? "不支持 JSON 文件，请选择 .rlbackup 加密备份"
        : "不兼容的备份文件，仅支持 .rlbackup 加密备份");
      return;
    }
    setSelectedFile(file);
  }

  function chooseBackupFile() {
    if (!fileInputRef.current || command.current || restorePhase === "completed") return;
    fileInputRef.current.value = "";
    fileInputRef.current.click();
  }

  async function handleRestore() {
    const current = selection.current;
    if (!pageSession.current || pageSession.current.signal.aborted || command.current || restorePhase === "completed" || !current || current.sequence !== validationSequence.current || passwordError(current.password)) return;
    const operation: BackupCommand = { kind: "restore", controller: new AbortController() }; command.current = operation;
    const preserve = preserveRef.current;
    setRestorePhase("confirming"); setRestoreFeedback(null);

    let targetChanged = false;
    let target: RestoreTarget;
    try {
      const expected = current.retryTarget ?? current.target;
      const response = await backupWorkspaceFetch("/api/backup/stats", {
        cache: "no-store", headers: expected.headers, signal: operation.controller.signal,
      });
      const result = await response.json() as { ok?: boolean; error?: string; stats?: unknown };
      if (!isCurrent(operation)) return;
      targetChanged = response.status === 409;
      if (!response.ok || result.ok !== true) throw new Error(result.error ?? "无法读取当前工作区");
      const headers = readWorkspaceHeaders(response);
      targetChanged = Object.entries(headers).some(([key, value]) => expected.headers[key] !== value);
      if (targetChanged) throw new Error("工作区已切换或数据已恢复，请重新核对");
      target = { headers, description: describeBackupRestoreTarget(result.stats, headers[WORKSPACE_BINDING_HEADER]) };
    } catch (error) {
      if (!isCurrent(operation)) return;
      if (targetChanged) {
        delete current.retryTarget;
        setRestorePhase("unknown");
      } else {
        command.current = null;
        setRestorePhase("idle");
      }
      setRestoreFeedback({ kind: "err", text: `核对恢复目标失败：${errorMessage(error)}。本次未提交恢复，文件与密码已保留。` });
      return;
    }

    const confirmed = await confirmDialog({
      danger: true,
      title: "危险操作：完全覆盖现有数据",
      message: `${target.description}文件：${current.file.name}（${current.file.size} 字节）；导出时间：${current.backup.manifest.createdAt}；数据库版本：${current.backup.manifest.dbVersion}；共 ${current.backup.totalRecords} 条记录。${preserve ? "保留当前设备的 AI Key 与模型配置" : "使用备份中的 AI 配置覆盖当前设备配置"}。恢复将完全覆盖简历、项目知识库、投递及提交快照、面试、练习、题库、错题与复习历史等全部业务数据。服务端会先建立恢复前灾备，完成后请保存灾备位置；离页取消本地等待不会撤销可能已提交的恢复。确认继续？`,
      confirmText: "确认完全覆盖并恢复",
      cancelText: "取消",
      signal: operation.controller.signal,
    });
    if (!isCurrent(operation)) return;
    if (!confirmed) {
      if (current.retryTarget) {
        delete current.retryTarget;
        setRestorePhase("unknown");
        setRestoreFeedback({ kind: "err", text: "再次恢复已取消。文件与密码已保留，重新核对后可再次授权。" });
      } else { command.current = null; setRestorePhase("idle"); }
      return;
    }

    setRestorePhase("restoring");
    setRestoreFeedback({ kind: "progress", text: "正在恢复并覆盖系统数据…" });
    try {
      // 首次提交固定校验时的实例与世代，重新核对只授予这份备份新的恢复身份。
      const response = await backupWorkspaceFetch("/api/backup/restore", {
        method: "POST",
        headers: {
          "Content-Type": BACKUP_MEDIA_TYPE,
          "X-Resume-Life-Backup-Password": encodePasswordHeader(current.password),
          "X-Resume-Life-Preserve-Ai-Config": String(preserve),
          ...target.headers,
        },
        body: current.file, signal: operation.controller.signal,
      });
      if (!isCurrent(operation)) return;
      const result = (await response.json()) as {
        ok: boolean;
        error?: string;
        stats?: Record<string, number>;
        snapshotCreated?: string;
      };
      if (!isCurrent(operation)) return;
      if (!response.ok) {
        if (response.status === 409) {
          delete current.retryTarget;
          setRestorePhase("unknown");
          setRestoreFeedback({ kind: "err", text: "本次恢复已被拒绝，工作区已切换或数据已恢复。文件与密码已保留，请核对当前数据后允许再次恢复。" });
          return;
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 499) {
          command.current = null; setRestorePhase("idle");
          setRestoreFeedback({ kind: "err", text: `恢复失败：${result?.error ?? `HTTP ${response.status}`}。文件与校验结果已保留，核对后可重新确认。` }); return;
        }
        throw new Error(result?.error ?? `HTTP ${response.status}`);
      }
      const snapshotCreated = readBackupRestoreConfirmation(result, current.backup);

      validationSequence.current += 1;
      validationAbort.current?.abort();
      validationAbort.current = null;
      setSelectedFile(null);
      selection.current = null;
      setValidatedBackup(null);
      setValidationError(null);
      setImportPassword("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      setRestoreFeedback({
        kind: "ok",
        text: "数据恢复成功。请保存灾备位置，确认完成后刷新页面以同步最新数据。",
        snapshotCreated,
      });
      setRestorePhase("completed");
    } catch (error) {
      if (!isCurrent(operation)) return;
      delete current.retryTarget;
      setRestorePhase("unknown");
      setRestoreFeedback({
        kind: "err",
        text: `恢复结果尚未确认：${errorMessage(error)}。恢复可能已完成或仍会稍后完成，请先在其他页面核对业务数据和恢复前灾备。不要直接重复覆盖；本页保留文件、密码与校验结果。`,
      });
    }
  }

  async function allowRestoreRetry() {
    const operation = command.current;
    const current = selection.current;
    if (!operation || operation.kind !== "restore" || !isCurrent(operation) || restorePhase !== "unknown" || operation.allowingRetry || !current) return;
    operation.allowingRetry = true; setAllowingRetry(true);
    delete current.retryTarget;
    let retryTarget: RestoreTarget;
    let confirmed: boolean;
    try {
      // 同一响应的绑定与目标统计一起展示和保存，直到最终恢复确认。
      const response = await backupWorkspaceFetch("/api/backup/stats", { cache: "no-store", signal: operation.controller.signal });
      const result = await response.json() as { ok?: boolean; error?: string; stats?: unknown };
      if (!response.ok || result.ok !== true) throw new Error(result.error ?? "无法读取当前工作区");
      const headers = readWorkspaceHeaders(response);
      retryTarget = { headers, description: describeBackupRestoreTarget(result.stats, headers[WORKSPACE_BINDING_HEADER]) };
      if (!isCurrent(operation)) return;
      confirmed = await confirmDialog({ title: "允许再次覆盖恢复", confirmText: "允许再次恢复", danger: true, signal: operation.controller.signal,
        message: `${retryTarget.description}请核对当前数据及恢复前灾备，并确认上述目标与预期一致。再次覆盖会清除恢复后新增或修改的数据，并建立新的灾备。确认已核对风险并允许再次恢复？此确认仅解除本页锁，不会提交恢复。` });
    } catch (error) {
      if (isCurrent(operation)) setRestoreFeedback({ kind: "err", text: `核对当前工作区失败：${errorMessage(error)}。请核对后重试，本页保留文件与密码。` });
      return;
    } finally {
      operation.allowingRetry = false;
      if (isCurrent(operation)) setAllowingRetry(false);
    }
    if (!isCurrent(operation) || !confirmed) return;
    current.retryTarget = retryTarget;
    command.current = null; setRestorePhase("idle");
    setRestoreFeedback({ kind: "err", text: "已允许再次恢复，文件与密码已保留。再次覆盖可能清除新数据；仍需点击恢复并明确确认，不会自动重复提交。" });
  }

  return (
    <div className="rounded-2xl border border-line bg-card p-6 shadow-sm space-y-6">
      <div>
        <h3 className="font-serif text-lg font-bold text-ink">数据管理与灾备恢复</h3>
        <p className="text-xs text-muted mt-1 leading-relaxed text-pretty">
          将全量数据导出为加密的 .rlbackup 文件。备份密码不可找回；API Key 已位于加密密文中。
          {dbStats ? ` 当前数据库版本 ${dbStats.dbVersion}。` : ""}
        </p>
      </div>

      <BackupExportSection
        dbStats={dbStats}
        loadingStats={loadingStats}
        exportPassword={exportPassword}
        exportConfirmation={exportConfirmation}
        exporting={exporting}
        locked={locked}
        exportFeedback={exportFeedback}
        onExportPasswordChange={(value) => { if (command.current || restorePhase === "completed") return; exportInput.current.password = value; setExportPassword(value); }}
        onExportConfirmationChange={(value) => { if (command.current || restorePhase === "completed") return; exportInput.current.confirmation = value; setExportConfirmation(value); }}
        onExport={handleExport}
      />

      <BackupRestoreSection
        fileInputRef={fileInputRef}
        selectedFile={selectedFile}
        importPassword={importPassword}
        validatedBackup={validatedBackup}
        validationError={validationError}
        validating={validating}
        preserveAiConfig={preserveAiConfig}
        restoring={restoring}
        locked={locked}
        confirming={restorePhase === "confirming"}
        unknown={restorePhase === "unknown"}
        allowingRetry={allowingRetry}
        onAllowRetry={allowRestoreRetry}
        restoreFeedback={restoreFeedback}
        onImportPasswordChange={(password) => {
          if (command.current || restorePhase === "completed") return;
          invalidateValidation();
          setImportPassword(password);
        }}
        onFileSelect={handleFileSelect}
        onChooseFile={chooseBackupFile}
        onPreserveAiConfigChange={(value) => { if (command.current || restorePhase === "completed") return; preserveRef.current = value; setPreserveAiConfig(value); }}
        onRestore={handleRestore}
      />
    </div>
  );
});
