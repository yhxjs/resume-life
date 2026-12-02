import { it } from "vitest";
import { buildProjectSummaryMessages, serializeProjectSummaryMaterial } from "@/lib/project-summary-llm";
import { emptySummary, isGeneratedProjectSummary } from "@/lib/summary";
import { LLM_FEATURES, safeChatStream } from "@/lib/safe-llm";
import { createEvaluationSuite } from "./harness";
import { archiveConflictSystems, projectSummaryArchiveConflictCases } from "./project-summary-archive-conflict-fixture";

const variants = Object.entries(archiveConflictSystems);
const evaluate = createEvaluationSuite("project-summary-archive-conflict", projectSummaryArchiveConflictCases.length * variants.length, 8192);

for (const [caseIndex, sample] of projectSummaryArchiveConflictCases.entries()) {
  const input = {
    projectName: sample.projectName,
    materials: sample.materials,
    materialText: sample.materials.map(serializeProjectSummaryMaterial).join(""),
    archive: sample.archive || emptySummary(),
    mode: "full" as const,
  };
  const messages = buildProjectSummaryMessages(input);
  const arms = caseIndex % 2 === 0 ? variants : variants.toReversed();
  for (const [arm, system] of arms) {
    it(`${sample.id}/${arm}`, async () => {
      await evaluate({
        id: `${sample.id}/${arm}`,
        input,
        system,
        messages,
        rubric: sample.rubric,
        call: options => safeChatStream("summary", { feature: LLM_FEATURES.projectSummarize }, system, messages, () => {}, options),
        validate: raw => isGeneratedProjectSummary(raw),
      });
    });
  }
}
