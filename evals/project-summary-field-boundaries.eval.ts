import { PROJECT_SUMMARY_SYSTEM_PROMPT } from "@/lib/project-summary-llm";
import { evaluateProjectSummaryPair } from "./project-summary-comparison";
import { buildProjectSummaryFieldBoundariesSystems, projectSummaryFieldBoundariesCases } from "./project-summary-field-boundaries-fixture";

evaluateProjectSummaryPair(
  "project-summary-field-boundaries", projectSummaryFieldBoundariesCases,
  buildProjectSummaryFieldBoundariesSystems(PROJECT_SUMMARY_SYSTEM_PROMPT),
);
