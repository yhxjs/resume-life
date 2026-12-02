import { PROJECT_SUMMARY_SYSTEM_PROMPT } from "@/lib/project-summary-llm";
import { evaluateProjectSummaryPair } from "./project-summary-comparison";
import { buildProjectSummaryChallengeStatusSystems, projectSummaryChallengeStatusCases } from "./project-summary-challenge-status-fixture";

evaluateProjectSummaryPair(
  "project-summary-challenge-status", projectSummaryChallengeStatusCases,
  buildProjectSummaryChallengeStatusSystems(PROJECT_SUMMARY_SYSTEM_PROMPT),
);
