/** Domain permissions shared by the search executor and the native-JS workflow preflight.
 * @satisfies {Record<import('./mcp-search').SearchDomain, (keyof typeof import('../mcp/config.mjs').toolAccess)[]>}
 */
export const searchDomainPermissions = Object.freeze({
  resume: ["list_resumes", "get_resume"],
  project: ["list_projects", "get_project"],
  project_material: ["get_project", "list_project_materials", "read_record_section"],
  application: ["list_applications", "get_application"],
  interview: ["list_interviews", "get_interview"],
  practice_session: ["list_practice_sessions", "read_record_section"],
  practice_question: ["list_practice_questions", "get_practice_question"],
  intro: ["list_intros", "get_intro"],
  jd_portrait: ["list_jd_portraits", "get_jd_portrait"],
  interview_series: ["list_interview_series", "get_interview_series"],
  bank_entry: ["list_bank_entries", "read_record_section"],
  notebook: ["list_notebook", "get_notebook_entry"],
  resume_defense: ["list_career_records", "get_career_record"],
  career_gap_remedy: ["list_career_records", "get_career_record"],
  salary_negotiation: ["list_career_records", "get_career_record"],
  jargon_decoding: ["list_career_records", "get_career_record"],
});

/** Omitted domains are filtered by the server. Deferred explicit domains can select any domain. */
export function searchRequiredTools(domains) {
  if (domains === undefined) return [];
  const all = Object.values(searchDomainPermissions).flat();
  return Array.isArray(domains) ? domains.flatMap(domain =>
    typeof domain === "string" && Object.hasOwn(searchDomainPermissions, domain) ? searchDomainPermissions[domain] : all) : all;
}
