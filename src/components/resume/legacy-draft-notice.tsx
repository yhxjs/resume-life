"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { workspaceHref } from "@/lib/api-fetch";
import { listRecoverableResumeDrafts } from "@/lib/browser-draft-keys";

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

export function LegacyDraftNotice({ resumeId, binding }: { resumeId?: string; binding: string }) {
  const present = useSyncExternalStore(subscribe, () => {
    try { return listRecoverableResumeDrafts(binding).some(entry => entry.resumeId === (resumeId ?? null)); }
    catch { return false; }
  }, () => false);
  if (!present) return null;
  return <p className="my-3 text-sm text-muted">此标签页还有旧版本或其他工作区的{resumeId === undefined ? "导入暂存" : "同编号编辑草稿"}。
    <Link href={workspaceHref("/settings#legacy-resume-drafts", binding)} className="text-primary underline">查看暂存草稿</Link>
  </p>;
}
