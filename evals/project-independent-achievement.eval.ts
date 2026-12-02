import { PROJECT_SUMMARY_SYSTEM_PROMPT } from "@/lib/project-summary-llm";
import { evaluateProjectSummaryPair } from "./project-summary-comparison";
import { buildProjectIndependentAchievementSystems, projectIndependentAchievementCases } from "./project-independent-achievement-fixture";

evaluateProjectSummaryPair(
  "project-independent-achievement", projectIndependentAchievementCases,
  buildProjectIndependentAchievementSystems(PROJECT_SUMMARY_SYSTEM_PROMPT),
);
