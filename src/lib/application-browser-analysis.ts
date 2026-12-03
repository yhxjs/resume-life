import { getApplicationById } from "./applications";
import { getDb, inTransaction } from "./db";
import { loadDiagnosis } from "./diagnosis-history";
import { parseJdPortraitResult } from "./jd-portrait";
import { stripRichText } from "./rich-text";

/** Only show reports linked to this application and still describing its exact JD/version. */
export function getBrowserApplicationAnalysis(id: number) {
  return inTransaction(() => {
    const application = getApplicationById(id);
    if (!application) return null;
    const db = getDb();
    const portrait = db.prepare(`SELECT j.result FROM application_preparation_resources p
      JOIN jd_portraits j ON j.id=p.portrait_id WHERE p.application_id=? AND j.jd=?
      ORDER BY j.created_at DESC,j.id DESC LIMIT 1`).get(id, application.jd.trim()) as { result: string } | undefined;
    const match = db.prepare(`SELECT d.id FROM application_preparation_resources p
      JOIN resume_diagnoses d ON d.id=p.diagnosis_id WHERE p.application_id=? AND d.jd=?
      AND d.resume_id=? AND d.resume_version_id=? ORDER BY d.created_at DESC,d.id DESC LIMIT 1`)
      .get(id, application.jd.trim(), application.resume_id, application.resume_version_id ?? null) as { id: number } | undefined;
    const report = match && application.resume_id ? loadDiagnosis(application.resume_id, match.id)?.report : null;
    const text = (value: string) => report?.textFormat === "plain-text" ? value : stripRichText(value);
    return {
      resume_id: application.resume_id, resume_version_id: application.resume_version_id,
      portrait: portrait ? parseJdPortraitResult(portrait.result) : null,
      diagnosis: report ? { match: report.match, summary: text(report.summary), modules: report.modules.map(module => ({
        label: module.label, gaps: text(module.gaps), suggestions: module.suggestions.map(suggestion => ({ reason: text(suggestion.reason) })),
      })) } : null,
    };
  });
}
