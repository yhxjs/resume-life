"use client";

import { useEffect, useState } from "react";
import { ApplicationDialog } from "./application-dialog";
import { jsonFetch } from "@/lib/fetcher";
import { documentWorkspaceBinding } from "@/lib/api-fetch";
import { jobSourceUrl } from "@/lib/job-source-url";
import { errorMessage } from "@/lib/error-message";
import { btnGhost, btnPrimary } from "@/lib/ui";
import type { Application } from "@/lib/applications-types";

type Capture = { jd: string; company: string; role: string; source_url: string; salary_range?: string; location?: string; warning?: string };
type Match = Pick<Application, "id" | "company" | "role">;

function extensionRequest<T>(action: string, capture: string, applicationId?: number): Promise<T> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    function finish() {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
    }
    function receive(event: MessageEvent) {
      if (event.source !== window || event.origin !== location.origin || event.data?.channel !== "resume-life:reply" || event.data.requestId !== requestId) return;
      finish();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.value);
    }
    const timeout = window.setTimeout(() => { finish(); reject(new Error("未连接到浏览器扩展，请确认扩展已启用后重试")); }, 10000);
    window.addEventListener("message", receive);
    window.postMessage({ channel: "resume-life:capture", requestId, action, capture, applicationId, workspace: documentWorkspaceBinding() }, location.origin);
  });
}

export function BrowserCapture({ token, onClose, onSaved }: { token: string; onClose: () => void; onSaved: () => void }) {
  const [capture, setCapture] = useState<Capture>();
  const [existing, setExisting] = useState<Match | null>(null);
  const [editing, setEditing] = useState<Application | null>(null);
  const [saved, setSaved] = useState<Application | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const data = await extensionRequest<Capture>("read", token);
      const url = jobSourceUrl(data?.source_url);
      if (!url || typeof data.jd !== "string" || !data.jd.trim()) throw new Error("采集内容无效，请在职位页重新选择 JD");
      const result = await jsonFetch<{ application: Match | null }>(`/api/applications?sourceUrl=${encodeURIComponent(url)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setCapture({ ...data, source_url: url });
      setExisting(result.application);
      setOpen(!result.application);
    }
    load().catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [token, reload]);

  function retry() { setError(""); setOpen(false); setReload(value => value + 1); }
  async function openExisting() {
    if (!existing) return;
    setBusy(true); setError("");
    try {
      const app = await jsonFetch<Application>(`/api/applications/${existing.id}`);
      if (app.id !== existing.id || jobSourceUrl(app.source_url) !== capture?.source_url) throw new Error("原投递记录已变化，请重新核对");
      setEditing(app); setOpen(true);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  async function returnToForm(id: number) {
    setBusy(true); setError("");
    try { await extensionRequest("return", token, id); }
    catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const current = saved ?? existing;
  return <>
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface px-4 py-3 text-sm" aria-label="网页职位采集">
      <span role="status">{error || (saved ? `已保存 ${saved.company} · ${saved.role}` : existing ? `该职位已有投递：${existing.company} · ${existing.role}` : capture ? "已读取选中的 JD" : "正在读取网页选区…")}</span>
      {error && !saved && <button type="button" className={btnGhost} onClick={retry}>重新读取</button>}
      {existing && !saved && <button type="button" className={btnGhost} disabled={busy} onClick={openExisting}>打开已有投递</button>}
      {current && <button type="button" className={btnPrimary} disabled={busy} onClick={() => void returnToForm(current.id)}>返回原网页填写</button>}
      <button type="button" className={btnGhost} onClick={onClose}>关闭采集</button>
    </div>
    {open && capture && <ApplicationDialog initialData={editing} capture={capture} onDuplicate={retry}
      onClose={() => { setOpen(false); if (!existing) onClose(); }}
      onSuccess={app => { setSaved(app); setOpen(false); onSaved(); }} />}
  </>;
}
