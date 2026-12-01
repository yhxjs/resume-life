"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { LucideActionIcon } from "@/components/common/lucide-action-icon";
import { documentWorkspaceBinding } from "@/lib/api-fetch";
import { listRecoverableResumeDrafts, type RecoverableResumeDraft } from "@/lib/browser-draft-keys";
import { WORKSPACE_BINDING_HEADER } from "@/lib/data-generation-contract";
import { errorMessage } from "@/lib/error-message";
import { jsonFetch } from "@/lib/fetcher";
import { readResumeCreationReceipt } from "@/lib/resume-creation-contract";
import { inspectLegacyResumeImport, redactResumeImportRecovery } from "@/lib/resume-import-session";
import { btnGhost, textareaCls } from "@/lib/ui";

type Field = { label: string; text: string };
type Preview = { fields: Field[]; token?: string; note?: string };

function readPreview(entry: RecoverableResumeDraft, raw: string): Preview {
  if (entry.resumeId !== null) {
    let text = raw;
    try { text = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* Preserve partially written drafts. */ }
    return { fields: [{ label: "编辑草稿", text }] };
  }
  try {
    const { editor, pending, sameGeneration } = inspectLegacyResumeImport(raw);
    const fields: Field[] = [{ label: "导入原文", text: editor.text }];
    if (editor.recoveredText !== null) fields.push({ label: "提取原文", text: editor.recoveredText });
    if (editor.draft) fields.push({ label: "导入校对稿", text: JSON.stringify(editor.draft, null, 2) });
    if (!pending) return { fields };
    const localId = pending.id === undefined ? "" : ` 旧记录中的简历编号为 #${pending.id}，归属尚待核对。`;
    if (entry.binding !== null) return { fields, note: `请到原工作区核对创建请求 ${pending.token}。${localId}` };
    const note = `待核对的创建请求 ${pending.token}。${localId}` + (sameGeneration
      ? "请在原工作区查询回执；重新创建可能生成重复简历。"
      : "此记录来自不同的数据世代，请到原工作区核对。");
    return { fields, token: sameGeneration ? pending.token : undefined, note };
  } catch {
    return { fields: [{ label: "受损的导入暂存", text: redactResumeImportRecovery(raw) }] };
  }
}

export function LegacyResumeDrafts() {
  const [entries, setEntries] = useState<RecoverableResumeDraft[] | null>(null);
  const [selected, setSelected] = useState<{ key: string; raw: string; preview: Preview } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);

  function open() {
    request.current?.abort();
    request.current = null;
    setBusy(false); setSelected(null); setMessage("");
    if (entries !== null) { setEntries(null); return; }
    try { setEntries(listRecoverableResumeDrafts(documentWorkspaceBinding())); }
    catch (error) { setMessage(errorMessage(error)); }
  }

  function select(entry: RecoverableResumeDraft) {
    request.current?.abort();
    request.current = null;
    setBusy(false); setSelected(null); setMessage("");
    try {
      const raw = sessionStorage.getItem(entry.key);
      if (raw === null) throw new Error("草稿已移除，请重新打开草稿列表。");
      setSelected({ key: entry.key, raw, preview: readPreview(entry, raw) });
    } catch (error) { setMessage(errorMessage(error)); }
  }

  async function checkReceipt() {
    const token = selected?.preview.token;
    if (!selected || !token || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setMessage("");
    try {
      const binding = documentWorkspaceBinding();
      if (!binding || !/^[a-f0-9]{64}$/.test(binding)) throw new Error("无法确认当前工作区，请重新打开设置。");
      if (sessionStorage.getItem(selected.key) !== selected.raw) throw new Error("暂存已变化，请重新选择草稿。");
      const body = await jsonFetch<unknown>(`/api/resumes/requests/${token}`, {
        cache: "no-store", headers: { [WORKSPACE_BINDING_HEADER]: binding }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (sessionStorage.getItem(selected.key) !== selected.raw) throw new Error("暂存已变化，请重新选择草稿。");
      const receipt = readResumeCreationReceipt(body, token);
      setMessage(receipt.status === "deleted" ? "当前工作区的回执显示，原请求创建的简历已删除。"
        : `当前工作区的回执显示，原请求创建了简历 #${receipt.id}。`);
    } catch (error) {
      if (!controller.signal.aborted) setMessage(`未能确认创建结果。${errorMessage(error)}`);
    } finally {
      if (request.current === controller && !controller.signal.aborted) { request.current = null; setBusy(false); }
    }
  }

  return <div id="legacy-resume-drafts" className="scroll-mt-20 space-y-3">
    <button type="button" className={btnGhost} aria-expanded={entries !== null} onClick={open}>
      <LucideActionIcon name={entries === null ? "chevron-down" : "chevron-up"} />{entries === null ? "查看暂存草稿" : "收起暂存草稿"}
    </button>
    {entries && (entries.length ? <>
      <p className="text-sm text-muted">这些草稿来自此标签页的旧版本或其他工作区。请核对归属，再复制所需内容。</p>
      <div className="flex flex-wrap gap-2">{entries.map(entry =>
        <button type="button" key={entry.key} title={entry.binding ?? undefined} aria-pressed={selected?.key === entry.key} className={btnGhost} onClick={() => select(entry)}>
          <LucideActionIcon name="chevron-right" />{entry.binding ? `工作区 ${entry.binding.slice(0, 8)} · ` : "旧版"}{entry.resumeId === null ? "导入暂存" : `简历 #${entry.resumeId} 编辑草稿`}</button>)}</div>
    </> : <p className="text-sm text-muted">此标签页没有可找回的旧草稿。</p>)}
    {selected?.preview.fields.map(({ label, text }) => <label key={label} className="block text-sm">{label}
      <textarea className={textareaCls} value={text} readOnly spellCheck={false} onFocus={e => e.currentTarget.select()} />
    </label>)}
    {selected?.preview.note && <p className="break-words text-sm text-muted">{selected.preview.note}</p>}
    {selected?.preview.token && <button type="button" className={btnGhost} disabled={busy} onClick={() => void checkReceipt()}>
      {busy ? "正在核对回执" : "在当前工作区核对原请求"}</button>}
    {message && <p role="status" className="text-sm text-muted">{message}</p>}
  </div>;
}
