"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { MCP_JOB_LIST_URL, WORKSPACE_BINDING_QUERY } from "@/lib/data-generation-contract";
import { btnGhost } from "@/lib/ui";

// Only link to collection or entry pages. An old record ID may identify a different record after a restore.
const destinations = [
  ["/resumes", "重新打开简历目录"],
  ["/knowledge", "重新打开项目知识库"],
  ["/drills", "重新打开题目练习"],
  ["/interviews", "重新打开模拟面试"],
  ["/intros", "重新打开自我介绍"],
  ["/review", "重新打开复盘看板"],
  ["/tools/jd", "重新打开 JD 考点画像"],
  ["/tools/gap", "重新打开空窗沟通准备"],
  ["/tools/salary", "重新打开薪酬谈判"],
  ["/tools/decoder", "重新打开面试解码器"],
  ["/tools/defense", "重新打开简历防御演练"],
  ["/tools/portfolio", "重新打开作品集"],
  ["/settings/usage", "重新打开用量统计"],
  ["/settings", "重新打开设置"],
] as const;

export function WorkspaceRecoveryLinks() {
  const pathname = usePathname();
  const query = useSearchParams();
  const [href, label] = destinations.find(([path]) => pathname === path || pathname?.startsWith(path + "/"))
    ?? ["/", "重新打开首页"];
  const taskList = pathname === "/settings" && query?.get("view") === "mcp-jobs";

  // Native links create a new document with its own generation and binding.
  return <>
    {!taskList && <a className={btnGhost} href={href}>{label}</a>}
    {(taskList || query?.has(WORKSPACE_BINDING_QUERY)) && <a className={btnGhost} href={MCP_JOB_LIST_URL}>返回任务列表</a>}
  </>;
}
