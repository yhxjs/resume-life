// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { emptySummary } from "@/lib/summary";
import { ProjectSummaryWorkbench } from "../project-summary-workbench";

function workbench(overrides: Partial<ComponentProps<typeof ProjectSummaryWorkbench>> = {}) {
  return <ProjectSummaryWorkbench summaryDraft={null} pendingDraft={false} summarizing={false}
    sumStatus={null} typewriter={{ displayedText: "", isTyping: false }} materialCount={2}
    onSummarize={vi.fn()} onDiscardDraft={vi.fn()} onSaveSummary={vi.fn()} onChange={vi.fn()} {...overrides} />;
}

describe("项目总结", () => {
  afterEach(cleanup);

  it("有材料时可以发起生成，生成中可以读取进度且不能重复发起", () => {
    const onSummarize = vi.fn();
    const view = render(workbench({ onSummarize }));
    const generate = () => screen.getByRole("button", { name: /提炼/ });
    fireEvent.click(generate());
    expect(onSummarize).toHaveBeenCalledWith("full");

    const progress = "已分析业务难点";
    view.rerender(workbench({ onSummarize, summarizing: true, typewriter: { displayedText: progress, isTyping: true } }));
    expect(screen.getByRole("status").textContent?.trim()).toBeTruthy();
    expect(screen.getByText(progress)).toBeTruthy();
    fireEvent.click(generate());
    expect(onSummarize).toHaveBeenCalledTimes(1);
  });

  it("项目档案与简历素材可按字段查看和修改", () => {
    const onChange = vi.fn();
    const draft = { ...emptySummary(), overview: "项目概述示例", techStack: "SQLite", brief: "项目简述示例", achievements: ["成果甲", "成果乙"] };
    render(workbench({ summaryDraft: draft, onChange }));
    expect(screen.getByDisplayValue(draft.overview)).toBe(screen.getByRole("textbox", { name: /项目概述/ }));
    expect(screen.getByDisplayValue(draft.brief)).toBe(screen.getByRole("textbox", { name: /项目简要概述/ }));
    for (const [index, item] of draft.achievements.entries()) {
      expect(screen.getByDisplayValue(item)).toBe(screen.getByRole("textbox", { name: `项目成果${index + 1}` }));
    }
    const stack = screen.getByRole("textbox", { name: /技术栈/ });
    expect(screen.getByDisplayValue("SQLite")).toBe(stack);
    fireEvent.change(stack, { target: { value: "SQLite、TypeScript" } });
    expect(onChange).toHaveBeenCalledWith("techStack", "SQLite、TypeScript");
  });
});
