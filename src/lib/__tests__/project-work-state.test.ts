import { describe, expect, it } from "vitest";
import { PROJECT_RESUME_SYSTEM_PROMPT, PROJECT_SUMMARY_SYSTEM_PROMPT } from "../project-summary-llm";
import { buildProjectWorkStateSystems, PROJECT_WORK_STATE_ADDITION, projectWorkStateCases } from "../../../evals/project-work-state-fixture";
import { projectPersonalScopeCases } from "../../../evals/project-personal-scope-fixture";
import { projectChallengeBoundaryCases } from "../../../evals/project-challenge-boundaries-fixture";

describe("项目工作状态候选的固定实验契约", () => {
  it.each([
    ["full", PROJECT_SUMMARY_SYSTEM_PROMPT],
    ["resume-only", PROJECT_RESUME_SYSTEM_PROMPT],
  ] as const)("%s只增加一条定义，其余生产文本逐字保留", (_mode, production) => {
    const systems = buildProjectWorkStateSystems(production);
    expect(systems.baseline).toBe(production);
    expect(systems.candidate).toBe(production.replace("工作范围：\n", "工作范围：\n" + PROJECT_WORK_STATE_ADDITION));
    expect(systems.candidate.replace(PROJECT_WORK_STATE_ADDITION, "")).toBe(production);
    expect(systems.candidate.split(PROJECT_WORK_STATE_ADDITION)).toHaveLength(2);
    expect(buildProjectWorkStateSystems(systems.candidate)).toEqual(systems);
  });

  it.each([
    ["missing-heading", (prompt: string) => prompt.replace("工作范围：\n", "工作边界：\n")],
    ["duplicate-heading", (prompt: string) => prompt + "\n工作范围：\n"],
    ["duplicate-definition", (prompt: string) => buildProjectWorkStateSystems(prompt).candidate + PROJECT_WORK_STATE_ADDITION],
    ["misplaced-definition", (prompt: string) => prompt + PROJECT_WORK_STATE_ADDITION],
    ["partial-known-definition", (prompt: string) => prompt.replace("工作范围：\n", "工作范围：\n- 职责分工只说明责任范围，未知变种。\n")],
    ["changed-known-definition", (prompt: string) => buildProjectWorkStateSystems(prompt).candidate.replace("不要求实现者已知", "要求实现者已知")],
  ] as const)("拒绝不能唯一恢复的已知范围定义：%s", (_name, change) => {
    expect(() => buildProjectWorkStateSystems(change(PROJECT_SUMMARY_SYSTEM_PROMPT))).toThrow("requires one known work-scope definition");
  });

  it("六份旧材料和原判据保留，只在流程要求之前增加状态目标", () => {
    const inherited = [...projectPersonalScopeCases, projectChallengeBoundaryCases[1], projectChallengeBoundaryCases[2]];
    expect(projectWorkStateCases).toHaveLength(8);
    inherited.forEach((previous, index) => {
      const current = projectWorkStateCases[index]!;
      expect({ id: current.id, projectName: current.projectName, source: current.source })
        .toEqual({ id: previous.id, projectName: previous.projectName, source: previous.source });
      expect(current.rubric.slice(0, -2)).toEqual(previous.rubric.slice(0, -1));
      expect(current.rubric.at(-1)).toBe(previous.rubric.at(-1));
      expect(current.rubric.length).toBe(previous.rubric.length + 1);
      expect(current.rubric.at(-2)?.trim()).toBeTruthy();
    });
    expect(projectWorkStateCases.slice(6).map(sample => sample.id)).toEqual([
      "started-work-distinct-from-complete", "implemented-flow-current-role-not-authorship",
    ]);
  });

  it("材料标识唯一，每种工作状态都保留非空审阅准则", () => {
    expect(new Set(projectWorkStateCases.map(sample => sample.id)).size).toBe(projectWorkStateCases.length);
    for (const sample of projectWorkStateCases) {
      expect(sample.rubric.length).toBeGreaterThan(0);
      expect(sample.rubric.every(item => item.trim())).toBe(true);
    }
  });
});
