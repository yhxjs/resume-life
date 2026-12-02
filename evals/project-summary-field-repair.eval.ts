import { PROJECT_SUMMARY_SYSTEM_PROMPT } from "@/lib/project-summary-llm";
import { evaluateProjectSummaryPair } from "./project-summary-comparison";
import { buildProjectSummaryFieldRepairSystems, projectSummaryFieldRepairCases } from "./project-summary-field-repair-fixture";

evaluateProjectSummaryPair(
  "project-summary-field-repair", projectSummaryFieldRepairCases,
  buildProjectSummaryFieldRepairSystems(PROJECT_SUMMARY_SYSTEM_PROMPT),
);
