import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { dataGeneration, withReadSnapshot } from "./db";
import { parsePaginationParams } from "./cursor-pagination";
import { McpOperationError } from "./mcp-errors";
import { APPLICATION_STAGES, type ApplicationStage } from "./applications-types";
import { extractSnippetsFromText } from "./search-snippet";
import { MCP_LIST_BUDGET } from "./mcp-output";
import { assertOperationActive } from "./operation-deadline";

import { searchDomainPermissions } from "./mcp-search-policy.mjs";

export const MCP_SEARCH_DOMAINS = ["resume", "project", "project_material", "application", "interview", "practice_session", "practice_question",
  "intro", "jd_portrait", "interview_series", "bank_entry", "notebook", "resume_defense", "career_gap_remedy", "salary_negotiation", "jargon_decoding"] as const;
export type SearchDomain = typeof MCP_SEARCH_DOMAINS[number];
type ChildText = { table: string; parent: string; text: string };
type Spec = { from: string; title: string; texts: (string | ChildText)[]; created?: string; project?: string; stage?: string;
  tool: string; kind?: string; candidates?: string };
const child = (table: string, parent: string, text: string): ChildText => ({ table, parent, text });
// Only domains whose *entire* literal search surface is indexed may use these candidate IDs.
const indexed = (table: string) => `SELECT rowid AS id FROM search_fts_${table} WHERE search_fts_${table} MATCH :term`;
const resumeTitle = "COALESCE(json_extract(v.snapshot,'$.title'),s.title,'')";
const specs: Record<SearchDomain, Spec> = {
  resume: { from: "resumes r", title: "r.title", texts: ["r.title", child("resume_modules", "c.resume_id=r.id", "c.content")],
    candidates: indexed("resumes") + " UNION ALL SELECT m.resume_id AS id FROM search_fts_resume_modules JOIN resume_modules m ON m.id=search_fts_resume_modules.rowid WHERE search_fts_resume_modules MATCH :term",
    tool: "get_resume" },
  project: { from: "projects r", title: "r.name", texts: ["r.name", "r.summary"], project: "r.id", candidates: indexed("projects"), tool: "get_project" },
  project_material: { from: "project_materials r", title: "r.title", texts: ["r.title", "r.content", "r.filename"], project: "r.project_id",
    tool: "read_record_section", kind: "project_material" },
  application: { from: "applications r", title: "r.company||' · '||r.role", texts: ["r.company", "r.role", "r.jd", "r.notes"], stage: "r.stage",
    candidates: indexed("applications"),
    tool: "get_application" },
  interview: { from: "interviews r JOIN resumes s ON s.id=r.resume_id LEFT JOIN resume_versions v ON v.id=r.resume_version_id",
    title: resumeTitle, texts: [resumeTitle, "r.jd", "r.report", child("interview_turns", "c.interview_id=r.id", "c.question||' '||c.answer||' '||c.comment||' '||c.reference")],
    tool: "get_interview" },
  practice_session: { from: "drills r", title: "COALESCE(NULLIF(r.direction,''),(SELECT p.name FROM projects p WHERE p.id=r.project_id),r.focus)",
    texts: ["r.direction", "r.jd", "r.focus"], project: "r.project_id", tool: "read_record_section", kind: "practice_session" },
  practice_question: { from: "drill_questions r JOIN drills d ON d.id=r.drill_id", title: "r.question", texts: ["r.question", "r.answer", "r.comment", "r.reference"],
    candidates: indexed("drill_questions"),
    project: "d.project_id", created: "d.created_at", tool: "get_practice_question" },
  intro: { from: "intros r JOIN resumes s ON s.id=r.resume_id LEFT JOIN resume_versions v ON v.id=r.resume_version_id", title: resumeTitle,
    texts: [resumeTitle, "r.jd", child("intro_versions", "c.intro_id=r.id", "c.sentences")], tool: "get_intro" },
  jd_portrait: { from: "jd_portraits r", title: "r.jd", texts: ["r.jd", "r.result"], tool: "get_jd_portrait" },
  interview_series: { from: "interview_series r", title: "r.jd", texts: ["r.jd", "r.final_report"], tool: "get_interview_series" },
  bank_entry: { from: "bank_entries r", title: "r.question", texts: ["r.question", "r.direction"], tool: "read_record_section", kind: "bank_entry" },
  notebook: { from: "notebook_entries r", title: "r.question", texts: ["r.question", "r.answer", "r.reference", "r.comment", child("notebook_notes", "c.notebook_id=r.id", "c.content")], tool: "get_notebook_entry" },
  resume_defense: { from: "resume_defenses r", title: "r.title", texts: ["r.title", "r.target_role", "r.source_content"], tool: "get_career_record", kind: "resume_defense" },
  career_gap_remedy: { from: "resignation_gap_remedies r", title: "r.target_role", texts: ["r.target_role", "r.raw_story", "r.result"], tool: "get_career_record", kind: "career_gap_remedy" },
  salary_negotiation: { from: "salary_negotiations r", title: "r.target_role", texts: ["r.target_role", "r.target_company_tier", "r.report",
    child("salary_negotiation_turns", "c.negotiation_id=r.id", "c.user_message||' '||c.hr_response")], tool: "get_career_record", kind: "salary_negotiation" },
  jargon_decoding: { from: "jargon_decodings r", title: "r.source_text", texts: ["r.source_text", "r.result"], tool: "get_career_record", kind: "jargon_decoding" },
};
export type SearchInput = { query: string; domains?: SearchDomain[]; projectId?: number; stages?: ApplicationStage[];
  createdFrom?: string; createdTo?: string; limit?: number; cursor?: string };
type Cursor = { r: string; d: number; i: number };
type Row = { id: number; title: string; created_at: string; project_id: number | null; stage: string | null; snippet: string };
type SearchRow = Omit<Row, "snippet"> & { snippet: string | Uint8Array };
function decodeWindow(window: string | Uint8Array) {
  if (typeof window === "string") return window;
  // A bounded byte slice can start or end inside a UTF-8 character.
  let start = 0;
  while ((window[start]! & 0xc0) === 0x80) start++;
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(window.subarray(start), { stream: true });
}
function cursorOf(value: Cursor) { return Buffer.from(JSON.stringify(value)).toString("base64url"); }
function readCursor(raw?: string): Cursor | null {
  if (raw === undefined) return null;
  try {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw new Error();
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (cursorOf(parsed) !== raw || Object.keys(parsed).join(",") !== "r,d,i" || !/^[a-f0-9]{64}$/.test(parsed.r) ||
      !Number.isInteger(parsed.d) || parsed.d < 0 || parsed.d >= MCP_SEARCH_DOMAINS.length || !Number.isSafeInteger(parsed.i) || parsed.i < 1) throw new Error();
    return parsed;
  } catch { throw new McpOperationError("INVALID_ARGUMENT", "检索游标无效，请使用上一页返回的 nextCursor"); }
}
function dateBound(value?: string) {
  if (value === undefined) return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw new McpOperationError("INVALID_ARGUMENT", "时间筛选必须包含时区");
  return new Date(milliseconds).toISOString();
}
// Broad terms (including multiple matching modules for one resume) fall back to a scan rather
// than building an unbounded ID list. MATCH can fold more characters than SQLite lower().
const CANDIDATE_LIMIT = 256;
function candidateIds(db: DatabaseSync, domain: SearchDomain, term: string | null): string | undefined {
  const source = specs[domain].candidates;
  if (!term || !source) return;
  const rows = db.prepare(source + " LIMIT :cap").all({ ":term": term, ":cap": CANDIDATE_LIMIT + 1 });
  if (rows.length <= CANDIDATE_LIMIT) return JSON.stringify(rows.map(row => row.id));
}

/** Filters and exact membership are shared by COUNT and keyset paging; COUNT never projects a body. */
function queryRows(db: DatabaseSync, domain: SearchDomain, input: SearchInput, from: string | null, to: string | null,
  candidates: string | undefined, options: { count: true } | { count?: false; after: number | null; take: number }) {
  const spec = specs[domain], params: Record<string, SQLInputValue> = { ":query": input.query };
  const fold = /[a-zA-Z]/.test(input.query);
  const position = (text: string) => fold ? `instr(lower(${text}),lower(:query))` : `instr(${text},:query)`;
  // SQLite LIKE folds ASCII without allocating a lowercased body, but stops at NUL. A miss
  // on text containing NUL must still check the full literal. Never interpret caller wildcards.
  const fastAscii = fold && !/[^\x20-\x7e]|[%_\\]/.test(input.query);
  if (fastAscii) params[":like"] = `%${input.query}%`;
  const match = (text: string) => fastAscii ?
    `(${text} LIKE :like OR (instr(${text},char(0))>0 AND ${position(text)}>0))` : `${position(text)}>0`;
  const children = (field: ChildText) => `FROM ${field.table} c WHERE ${field.parent} AND ${match(field.text)}`;
  const created = spec.created ?? "r.created_at", where: string[] = [];
  if (candidates !== undefined) { where.push("r.id IN (SELECT value FROM json_each(:ids))"); params[":ids"] = candidates; }
  if (input.projectId !== undefined) { where.push(`${spec.project}=:project`); params[":project"] = input.projectId; }
  if (input.stages !== undefined) {
    const placeholders = input.stages.map((value, index) => { params[":stage" + index] = value; return ":stage" + index; });
    where.push(`${spec.stage} IN (${placeholders.join(",")})`);
  }
  if (from) { where.push(`julianday(${created})>=julianday(:from)`); params[":from"] = from; }
  if (to) { where.push(`julianday(${created})<julianday(:to)`); params[":to"] = to; }
  if (!options.count && options.after !== null) { where.push("r.id<:after"); params[":after"] = options.after; }
  where.push("(" + spec.texts.map(field => typeof field === "string" ? match(field) : `EXISTS (SELECT 1 ${children(field)})`).join(" OR ") + ")");
  const source = ` FROM ${spec.from} WHERE ${where.join(" AND ")}`;
  if (options.count) return { statement: db.prepare(`WITH documents AS (SELECT r.id${source}) SELECT COUNT(*) AS count FROM documents`), params };

  // Preserve field priority and earliest matching child. Only result rows need a snippet.
  const window = (text: string) => {
    // SQLite's text substr stops at NUL. BLOB instr/substr retain it and keep
    // only the matching bytes plus bounded context, even for a very large field.
    const bytes = (value: string) => `CAST(${fold ? `lower(${value})` : value} AS BLOB)`;
    const bytePos = `instr(${bytes(text)},${bytes(":query")})`;
    return `CASE WHEN instr(${text},char(0))>0 THEN substr(CAST(${text} AS BLOB),max(1,${bytePos}-80),length(CAST(:query AS BLOB))+180) ` +
      `ELSE substr(${text},max(1,${position(text)}-80),280) END`;
  };
  const snippets = spec.texts.map(field => typeof field === "string" ? `CASE WHEN ${match(field)} THEN ${window(field)} END` :
    `(SELECT ${window(field.text)} ${children(field)} ORDER BY c.id LIMIT 1)`);
  params[":take"] = options.take;
  const sql = `WITH documents AS (SELECT r.id,substr(${spec.title},1,160) AS title,${created} AS created_at,` +
    `${spec.project ?? "NULL"} AS project_id,${spec.stage ?? "NULL"} AS stage,COALESCE(${snippets.join(",")}) AS snippet${source}) ` +
    "SELECT * FROM documents ORDER BY id DESC LIMIT :take";
  return { statement: db.prepare(sql), params };
}
type DomainHits = { count: number; candidates?: string };
const countCache = new Map<string, { total: number; domains: Map<SearchDomain, DomainHits>; at: number }>();
export function searchRecordsPage(input: SearchInput, permits: (tool: string) => boolean) {
  return withReadSnapshot(db => {
    const query = input.query.trim();
    if (query.length < 2 || query.length > 100) throw new McpOperationError("INVALID_ARGUMENT", "搜索词须为 2–100 个字符");
    if (input.domains && (!input.domains.length || new Set(input.domains).size !== input.domains.length || input.domains.some(domain => !MCP_SEARCH_DOMAINS.includes(domain)))) throw new McpOperationError("INVALID_ARGUMENT", "检索领域无效或重复");
    if (input.stages && (!input.stages.length || new Set(input.stages).size !== input.stages.length || input.stages.some(stage => !APPLICATION_STAGES.includes(stage)))) throw new McpOperationError("INVALID_ARGUMENT", "投递阶段筛选无效或重复");
    if (input.projectId !== undefined && (!Number.isSafeInteger(input.projectId) || input.projectId < 1)) throw new McpOperationError("INVALID_ARGUMENT", "项目 ID 无效");
    const supported = (domain: SearchDomain) => (input.projectId === undefined || !!specs[domain].project) && (input.stages === undefined || !!specs[domain].stage);
    if (input.domains?.some(domain => !supported(domain)) || (input.projectId !== undefined && input.stages !== undefined)) throw new McpOperationError("INVALID_ARGUMENT", "所选领域不支持这些筛选条件的组合");
    if (input.domains?.some(domain => searchDomainPermissions[domain].some(tool => !permits(tool)))) throw new McpOperationError("FORBIDDEN", "缺少所选领域的来源读取权限");
    const domains = MCP_SEARCH_DOMAINS.filter(domain => (!input.domains || input.domains.includes(domain)) && supported(domain) && searchDomainPermissions[domain].every(permits));
    const from = dateBound(input.createdFrom), to = dateBound(input.createdTo);
    if (from && to && from >= to) throw new McpOperationError("INVALID_ARGUMENT", "开始时间必须早于结束时间");
    const pagination = parsePaginationParams(new URLSearchParams(input.limit === undefined ? {} : { limit: String(input.limit) }), "none");
    if (!pagination.ok || pagination.limit > 50) throw new McpOperationError("INVALID_ARGUMENT", "检索分页大小必须为 1–50");
    const cursor = readCursor(input.cursor);
    const identity = db.prepare("SELECT instance_id FROM mcp_runtime_identity WHERE id=1").get();
    const epochs = domains.map(domain => [domain, db.prepare("SELECT revision FROM mcp_search_epochs WHERE domain=?").get(domain)]);
    const revision = createHash("sha256").update(JSON.stringify([identity, dataGeneration(db), query, epochs, input.projectId ?? null, input.stages?.slice().sort() ?? null, from, to])).digest("hex");
    if (cursor && cursor.r !== revision) throw new McpOperationError("CONFLICT", "筛选、权限或查询领域已变化，请从第一页重新检索");
    let cached = countCache.get(revision);
    if (!cached || cached.at + 60_000 < Date.now()) {
      let total = 0;
      const hits = new Map<SearchDomain, DomainHits>();
      // Scoped queries may already have a cheaper index. Short/NUL terms cannot be FTS phrases.
      const term = input.projectId === undefined && !input.stages && !from && !to && !query.includes("\0") &&
        query.isWellFormed() && [...query].length >= 3 ? `"${query.replaceAll('"', '""')}"` : null;
      for (const domain of domains) {
        assertOperationActive();
        const candidates = candidateIds(db, domain, term);
        const { statement, params } = queryRows(db, domain, { ...input, query }, from, to, candidates, { count: true });
        const { count } = statement.get(params) as { count: number };
        if (count) hits.set(domain, { count, candidates });
        total += count;
      }
      cached = { total, domains: hits, at: Date.now() };
      countCache.delete(revision);
      while (countCache.size >= 128) countCache.delete(countCache.keys().next().value!);
      countCache.set(revision, cached);
    }
    const items: (Row & { domain: SearchDomain; fullContent: { tool: string; arguments: { id: number; kind?: string } } })[] = [];
    let more = false, size = 0;
    for (const domain of domains) {
      const position = MCP_SEARCH_DOMAINS.indexOf(domain);
      const hits = cached.domains.get(domain);
      if (!hits || (cursor && position < cursor.d)) continue;
      // An untouched nonempty domain proves a continuation without loading its first body.
      if (items.length === pagination.limit) { more = true; break; }
      assertOperationActive();
      const { statement, params } = queryRows(db, domain, { ...input, query }, from, to, hits.candidates,
        { after: cursor && position === cursor.d ? cursor.i : null, take: Math.min(hits.count, pagination.limit - items.length + 1) });
      for (const row of statement.iterate(params) as IterableIterator<SearchRow>) {
        const source = decodeWindow(row.snippet);
        const snippet = extractSnippetsFromText(source, query, { maxSnippets: 1, contextBefore: 60, contextAfter: 100 })[0]?.text ?? source;
        const spec = specs[domain], item = { ...row, snippet, domain, fullContent: { tool: spec.tool, arguments: { id: row.id, ...(spec.kind ? { kind: spec.kind } : {}) } } };
        const itemBytes = JSON.stringify(item).length;
        if (items.length >= pagination.limit || (items.length > 0 && size + itemBytes > MCP_LIST_BUDGET - 1000)) { more = true; break; }
        items.push(item); size += itemBytes;
      }
      if (more) break;
    }
    const last = items.at(-1);
    return { query, domains, revision, total: cached.total, items, nextCursor: more && last ? cursorOf({ r: revision, d: MCP_SEARCH_DOMAINS.indexOf(last.domain), i: last.id }) : null };
  });
}
