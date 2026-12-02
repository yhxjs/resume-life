import { it } from "vitest";
import { buildProjectSummaryMessages, serializeProjectSummaryMaterial } from "@/lib/project-summary-llm";
import { LLM_FEATURES, safeChatStream } from "@/lib/safe-llm";
import { emptySummary, isGeneratedProjectSummary } from "@/lib/summary";
import { createEvaluationSuite } from "./harness";

type SummaryCase = { id: string; projectName: string; source: string; rubric: readonly string[] };

export function evaluateProjectSummaryPair(
  suite: Parameters<typeof createEvaluationSuite>[0],
  cases: readonly SummaryCase[],
  systems: { baseline: string; candidate: string },
) {
  const evaluate = createEvaluationSuite(suite, cases.length * 2, 8192);
  for (const [index, sample] of cases.entries()) {
    const materials = [{ title: "合成项目记录", content: sample.source }];
    const input = {
      projectName: sample.projectName, materials, materialText: materials.map(serializeProjectSummaryMaterial).join(""),
      archive: emptySummary(), mode: "full" as const,
    };
    const messages = buildProjectSummaryMessages(input);
    const arms = index % 2 === 0 ? ["baseline", "candidate"] as const : ["candidate", "baseline"] as const;
    for (const arm of arms) {
      const id = `${sample.id}/full/${arm}`;
      const system = systems[arm];
      it(id, () => evaluate({
        id, input, system, messages, rubric: [...sample.rubric],
        call: options => safeChatStream("summary", { feature: LLM_FEATURES.projectSummarize }, system, messages, () => {}, options),
        validate: isGeneratedProjectSummary,
      }));
    }
  }
}
