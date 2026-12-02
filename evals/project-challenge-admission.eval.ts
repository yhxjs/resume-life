import { PROJECT_SUMMARY_SYSTEM_PROMPT } from "@/lib/project-summary-llm";
import { evaluateProjectSummaryPair } from "./project-summary-comparison";
import { buildProjectChallengeAdmissionSystems, projectChallengeAdmissionCases } from "./project-challenge-admission-fixture";

evaluateProjectSummaryPair(
  "project-challenge-admission", projectChallengeAdmissionCases,
  buildProjectChallengeAdmissionSystems(PROJECT_SUMMARY_SYSTEM_PROMPT),
);
