import { PROJECT_SUMMARY_SYSTEM_PROMPT } from "@/lib/project-summary-llm";
import { evaluateProjectSummaryPair } from "./project-summary-comparison";
import { buildProjectArchitectureEvidenceSystems, projectArchitectureEvidenceCases } from "./project-architecture-evidence-fixture";

evaluateProjectSummaryPair(
  "project-architecture-evidence", projectArchitectureEvidenceCases,
  buildProjectArchitectureEvidenceSystems(PROJECT_SUMMARY_SYSTEM_PROMPT),
);
