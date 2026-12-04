import { escapeLike, getDb, inTransaction, now } from "@/lib/db";
import { linkApplicationNotebooks } from "@/lib/application-notebook";
import { resolveResumeVersionId } from "@/lib/resume-versions";
import { jobSourceUrl } from "./job-source-url";
import { loadResume, type ResumeWithModules } from "@/lib/resumes";
import { assertBackupRecordBytes, BackupLimitError } from "@/lib/backup-limits";
import { calculateBatchFunnelMetrics, calculateFunnelMetrics } from "@/lib/application-funnel";
import {
  createCursorPage,
  encodeUpdatedAtCursor,
  type CursorPage,
  type UpdatedAtCursor,
} from "@/lib/cursor-pagination";
import {
  INTERVIEW_ROUND_STATUSES,
  APPLICATION_STAGES,
  APPLICATION_TERMINAL_STAGES,
  type ApplicationFlowStatus,
  type ApplicationTerminalStage,
  type ApplicationStageHistory,
  type FunnelApplication,
  type Application,
  type ApplicationInterview,
  type ApplicationStage,
  type ApplicationStats,
  type ApplicationResumeSnapshot,
  type ApplicationVersions,
  type CreateApplicationInput,
  type CreateApplicationInterviewInput,
  type InterviewRoundStatus,
  type UpdateApplicationInterviewInput,
} from "@/lib/applications-types";

export * from "@/lib/applications-types";

/**
 * 入参校验失败：路由层据此返回 400，且不写入 server-error 日志。
 * 与之相对，其余异常一律视为内部故障（500 + requestId），避免把持久层错误伪装成 4xx。
 */
export class ApplicationInputError extends Error {}

export class DuplicateApplicationSource extends ApplicationInputError {
  constructor(readonly applicationId: number) { super("该职位已有投递记录"); }
}

export class ApplicationSubmissionChanged extends Error {}

export function confirmBrowserSubmission(id: number, updatedAt: unknown, resumeId: unknown, versionId: unknown) {
  if (typeof updatedAt !== "string" || !updatedAt || typeof resumeId !== "number" || typeof versionId !== "number") {
    throw new ApplicationInputError("请核对岗位并选择本次使用的简历发布版");
  }
  const ids = parseApplicationRelatedIds({ resume_id: resumeId, resume_version_id: versionId });
  return inTransaction(() => {
    const current = getApplicationById(id);
    if (!current || current.updated_at !== updatedAt || current.stage !== "interested" || current.submitted_at) {
      throw new ApplicationSubmissionChanged("投递记录已变化，请重新核对当前阶段和简历版本");
    }
    return updateApplication(id, { stage: "applied", resume_id: ids.resume_id, resume_version_id: ids.resume_version_id });
  });
}

function checkedSource(value: unknown) {
  const url = jobSourceUrl(value);
  if (!url) throw new ApplicationInputError("职位原链接必须是有效的 HTTP 或 HTTPS 地址");
  return url;
}

export function findApplicationSource(value: unknown): { id: number; company: string; role: string } | null {
  const url = checkedSource(value);
  const db = getDb();
  const exact = db.prepare(`SELECT a.id, a.company, a.role FROM application_sources s
    JOIN applications a ON a.id=s.application_id WHERE s.url=?`).get(url) as
    { id: number; company: string; role: string } | undefined;
  if (exact) return exact;
  // Older records may retain tracking parameters, fragments or legacy query encodings.
  const parsed = new URL(url);
  const candidates = db.prepare(`SELECT a.id, a.company, a.role, s.url FROM application_sources s
    JOIN applications a ON a.id=s.application_id WHERE s.url LIKE ? ESCAPE '\\' OR s.url LIKE ? ESCAPE '\\' ORDER BY a.id`)
    .iterate(`${escapeLike(parsed.origin + parsed.pathname)}?%`, `${escapeLike(parsed.origin + parsed.pathname)}#%`) as Iterable<{ id: number; company: string; role: string; url: string }>;
  for (const { url: storedUrl, ...application } of candidates) {
    if (jobSourceUrl(storedUrl) === url) return application;
  }
  return null;
}

/** 只有创建入口传 fallback：保留省略/null/空串默认值；PATCH 显式提供必须合法。 */
export function parseApplicationStage(value: unknown, fallback?: ApplicationStage): ApplicationStage {
  if (fallback !== undefined && (value === undefined || value === null || value === "")) return fallback;
  if (typeof value !== "string" || !APPLICATION_STAGES.includes(value as ApplicationStage)) {
    throw new ApplicationInputError("投递阶段无效");
  }
  return value as ApplicationStage;
}

export function parseInterviewRoundStatus(value: unknown, fallback?: InterviewRoundStatus): InterviewRoundStatus {
  if (fallback !== undefined && (value === undefined || value === null || value === "")) return fallback;
  if (typeof value !== "string" || !INTERVIEW_ROUND_STATUSES.includes(value as InterviewRoundStatus)) {
    throw new ApplicationInputError("面试轮次状态无效");
  }
  return value as InterviewRoundStatus;
}

/** HTTP 与领域入口共用，错误类型不能被转换为空值或当作未更新。 */
export function assertApplicationTextInput(input: {
  company?: unknown; role?: unknown; salary_range?: unknown;
  jd?: unknown; next_interview_at?: unknown; notes?: unknown;
}): void {
  for (const field of ["company", "role", "salary_range", "jd", "next_interview_at", "notes"] as const) {
    if (input[field] !== undefined && typeof input[field] !== "string") {
      throw new ApplicationInputError("公司、岗位、薪资、JD、面试时间和备注必须是字符串");
    }
  }
}

export function assertApplicationInterviewTextInput(input: {
  round_name?: unknown; interview_time?: unknown; interviewer?: unknown;
  location?: unknown; meeting_url?: unknown; notes?: unknown;
}): void {
  for (const field of ["round_name", "interview_time", "interviewer", "location", "meeting_url", "notes"] as const) {
    if (input[field] !== undefined && typeof input[field] !== "string") {
      throw new ApplicationInputError("轮次名称、面试时间、面试官、地点、会议链接和备注必须是字符串");
    }
  }
}

export function parseInterviewAdvanceStage(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ApplicationInputError("推进投递阶段必须是布尔值");
  return value;
}

type ApplicationRelatedIds = Pick<CreateApplicationInput,
  "resume_id" | "resume_version_id" | "interview_id" | "interview_series_id">;

/** undefined=未提供，null/空字符串=清空，其余必须是数字类型的正安全整数。 */
function parseOptionalRelatedId(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ApplicationInputError("关联记录 ID 无效");
  }
  return value;
}

/** HTTP 与领域写入共用，禁止把布尔值、字符串或数组转换成其他记录 ID。 */
export function parseApplicationRelatedIds(input: { [Key in keyof ApplicationRelatedIds]?: unknown }): ApplicationRelatedIds {
  return {
    resume_id: parseOptionalRelatedId(input.resume_id),
    resume_version_id: parseOptionalRelatedId(input.resume_version_id),
    interview_id: parseOptionalRelatedId(input.interview_id),
    interview_series_id: parseOptionalRelatedId(input.interview_series_id),
  };
}

/** HTTP 与领域写入共用，保证成功保存的 INTEGER 值始终可备份。 */
export function parseInterviewReminderMinutes(value: unknown): number {
  if (value === undefined) return 15;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ApplicationInputError("提醒分钟数必须是非负安全整数");
  }
  return value;
}

// 用类型别名而非 interface：类型别名对全部字段都可赋值给 SQLOutputValue 的对象字面量类型
// 会获得隐式索引签名，因此 `all() as RawApplicationRow[]` 是单次断言，无需 `as unknown as`。
type RawApplicationRow = {
  id: number;
  company: string;
  role: string;
  salary_range: string;
  stage: string;
  flow_status: ApplicationFlowStatus;
  batch_name: string;
  hiring_stage: ApplicationTerminalStage | null;
  stage_changed_at: string;
  terminal_stage: ApplicationTerminalStage | null;
  terminal_reason: string;
  terminal_at: string;
  resume_id: number | null;
  resume_version_id: number | null;
  jd: string;
  interview_id: number | null;
  interview_series_id: number | null;
  next_interview_at: string;
  notes: string;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
  resume_title?: string | null;
  interview_rounds?: number | null;
  interview_status?: string | null;
  interview_series_rounds_done?: number | null;
  interview_series_status?: string | null;
};

type RawApplicationInterviewRow = {
  id: number;
  application_id: number;
  round_name: string;
  interview_time: string;
  status: string;
  interviewer: string;
  location?: string;
  meeting_url?: string;
  reminder_minutes?: number;
  notes: string;
  created_at: string;
  updated_at: string;
};

// 看板和统计只取快照时间；正文仍按需读取。近期面试视图替换时间投影，不额外暴露 SQL 辅助列。
function applicationColumns(nextTime = "a.next_interview_at") {
  return `a.id, a.company, a.role, a.salary_range, a.stage,
    (SELECT url FROM application_sources WHERE application_id=a.id) AS source_url,
    a.resume_id, a.resume_version_id, a.jd, a.interview_id, a.interview_series_id, ${nextTime} AS next_interview_at,
    a.notes, a.created_at, a.updated_at, a.submitted_at,
    a.flow_status, a.batch_name, a.hiring_stage, a.stage_changed_at,
    a.terminal_stage, a.terminal_reason, a.terminal_at`;
}

// A stored summary ages even when nobody edits the application. Use real upcoming rounds when they exist.
const NEXT_ROUND_JOIN = `LEFT JOIN application_interviews next ON next.id = (SELECT r2.id FROM application_interviews r2
  WHERE r2.application_id = a.id AND r2.status = 'scheduled' AND interview_epoch_ms(r2.interview_time) >= ?
  ORDER BY interview_epoch_ms(r2.interview_time), r2.id LIMIT 1)`;
const UPCOMING_TIME = `CASE WHEN next.id IS NOT NULL THEN next.interview_time
  WHEN NOT EXISTS (SELECT 1 FROM application_interviews any_round WHERE any_round.application_id = a.id) THEN a.next_interview_at END`;

/** 保留 PATCH 的“未提供”语义，非法类型显式返回 400。 */
export function parseApplicationLifecycleInput(body: {
  batch_name?: unknown; hiring_stage?: unknown; terminal_stage?: unknown; terminal_reason?: unknown;
}): Pick<CreateApplicationInput, 'batch_name' | 'hiring_stage' | 'terminal_stage' | 'terminal_reason'> {
  for (const key of ['batch_name', 'terminal_reason'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'string') {
      throw new ApplicationInputError(key === 'batch_name' ? '投递批次必须是文本' : '终止原因必须是文本');
    }
  }
  for (const key of ['hiring_stage', 'terminal_stage'] as const) {
    if (body[key] !== undefined && body[key] !== null &&
        !APPLICATION_TERMINAL_STAGES.includes(body[key] as ApplicationTerminalStage)) {
      throw new ApplicationInputError('招聘环节无效');
    }
  }
  return {
    batch_name: body.batch_name as string | undefined,
    hiring_stage: body.hiring_stage as ApplicationTerminalStage | null | undefined,
    terminal_stage: body.terminal_stage as ApplicationTerminalStage | null | undefined,
    terminal_reason: body.terminal_reason as string | undefined,
  };
}

function lifecycleText(value: string | undefined, current = '') {
  return value === undefined || value === current ? current : value.trim();
}

function saveLifecycle(id: number, input: Partial<CreateApplicationInput>, existing?: Application): void {
  const stage = input.stage ?? existing?.stage ?? 'interested';
  if (!APPLICATION_STAGES.includes(stage)) throw new ApplicationInputError('投递阶段无效');
  const fields = parseApplicationLifecycleInput(input);
  const batch = lifecycleText(fields.batch_name, existing?.batch_name);
  if (batch.trim().length > 100) throw new ApplicationInputError('投递批次不能超过 100 字');
  const status: ApplicationFlowStatus = stage === 'rejected' ? 'terminated' : stage === 'offer' ? 'passed' : 'active';
  let hiring = fields.hiring_stage !== undefined ? fields.hiring_stage : existing?.hiring_stage ?? null;
  if (fields.hiring_stage === undefined && stage !== existing?.stage) {
    if (stage === 'applied') hiring = 'resume_screening';
    else if (stage === 'interested' || (hiring === 'resume_screening' && ['interviewing', 'interview', 'reviewing'].includes(stage))) hiring = null;
  }
  const wasTerminated = existing?.stage === 'rejected';
  const terminalStage = status === 'terminated'
    ? fields.terminal_stage !== undefined ? fields.terminal_stage : wasTerminated ? existing.terminal_stage : null
    : null;
  const reason = status === 'terminated'
    ? lifecycleText(fields.terminal_reason, wasTerminated ? existing.terminal_reason : '') : '';
  if (status === 'terminated') {
    if (!terminalStage) throw new ApplicationInputError('请选择终止阶段');
    if (!reason.trim()) throw new ApplicationInputError('请填写终止原因');
  }
  if (reason.trim().length > 1000) throw new ApplicationInputError('终止原因不能超过 1000 字');
  if (status === 'terminated') hiring = terminalStage;
  const changed = !existing || stage !== existing.stage || hiring !== existing.hiring_stage;
  const attributionChanged = !!existing && (terminalStage !== existing.terminal_stage || reason !== existing.terminal_reason);
  const ts = now();
  const terminalAt = status === 'terminated' ? wasTerminated ? existing.terminal_at : ts : '';
  const lifecycleChanged = changed || attributionChanged || batch !== existing?.batch_name;
  getDb().prepare(`UPDATE applications SET flow_status = ?, batch_name = ?, hiring_stage = ?,
    stage_changed_at = ?, terminal_stage = ?, terminal_reason = ?, terminal_at = ?,
    updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE id = ?`)
    .run(status, batch, hiring, changed ? ts : existing!.stage_changed_at, terminalStage, reason, terminalAt, Number(lifecycleChanged), ts, id);
  if (changed || attributionChanged) {
    getDb().prepare(`INSERT INTO application_stage_history
      (application_id, from_stage, to_stage, from_hiring_stage, to_hiring_stage, terminal_stage, changed_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, existing?.stage ?? null, stage, existing?.hiring_stage ?? null, hiring, terminalStage, ts, reason);
  }
}

function attachStageHistory<T extends FunnelApplication>(apps: T[], all = false): T[] {
  if (!apps.length) return apps;
  const rows = getDb().prepare(`SELECT * FROM application_stage_history
    ${all ? '' : `WHERE application_id IN (${apps.map(() => '?').join(',')})`} ORDER BY id`)
    .all(...(all ? [] : apps.map(a => a.id))) as (ApplicationStageHistory & Record<string, string | number | null>)[];
  const byId = new Map(apps.map(app => [app.id, app]));
  for (const app of apps) app.stage_history = [];
  for (const row of rows) byId.get(row.application_id)?.stage_history?.push(row);
  return apps;
}

function resumeSnapshot(data: ResumeWithModules): ApplicationResumeSnapshot {
  const { id, title, template, style_overrides } = data.resume;
  return {
    id, title, template, style_overrides,
    modules: data.modules.map(({ key, type, label, sort, content }) => ({ key, type, label, sort, content })),
  };
}

/** 仅在首次标记已投递的事务内调用，快照不再随关联记录变化。 */
function captureSubmission(app: Application): void {
  if (app.submitted_at) return;
  const data = app.resume_id === null ? null : loadResume(app.resume_id, app.resume_version_id);
  if (data?.warnings.length) {
    throw new ApplicationInputError("关联简历内容损坏，请修复后再标记已投递");
  }
  getDb().prepare(`UPDATE applications
    SET submitted_at = ?, submitted_resume = ?, submitted_jd = ?
    WHERE id = ? AND submitted_at IS NULL`)
    .run(now(), data ? JSON.stringify(resumeSnapshot(data)) : null, app.jd, app.id);
}

type SubmissionRow = { submitted_at: string | null; submitted_resume: string | null; submitted_jd: string | null };

function decodeSubmission(row: SubmissionRow): ApplicationVersions["submitted"] {
  return row.submitted_at === null ? null : {
    captured_at: row.submitted_at,
    resume: row.submitted_resume === null ? null : JSON.parse(row.submitted_resume) as ApplicationResumeSnapshot,
    jd: row.submitted_jd ?? "",
  };
}

/** Only the immutable submitted material, even if the current resume has changed or been deleted. */
export function getApplicationSubmission(id: number) {
  const row = getDb().prepare("SELECT submitted_at, submitted_resume, submitted_jd FROM applications WHERE id = ?").get(id) as SubmissionRow | undefined;
  return row ? { application_id: id, submitted: decodeSubmission(row) } : null;
}

export function getApplicationVersions(id: number): ApplicationVersions | null {
  return inTransaction(() => {
    const row = getDb().prepare(`SELECT resume_id, resume_version_id, jd, submitted_at, submitted_resume, submitted_jd
      FROM applications WHERE id = ?`).get(id) as (SubmissionRow & { resume_id: number | null; resume_version_id: number | null; jd: string }) | undefined;
    if (!row) return null;
    const current = row.resume_id === null ? null : loadResume(row.resume_id, row.resume_version_id);
    return { submitted: decodeSubmission(row), current: { resume: current ? resumeSnapshot(current) : null, jd: row.jd, warnings: current?.warnings ?? [] } };
  });
}

function assertSubmissionFitsBackup(id: number): void {
  const row = getDb().prepare("SELECT * FROM applications WHERE id = ? AND submitted_at IS NOT NULL").get(id);
  if (!row) return;
  try {
    // 使用与备份流相同的序列化外层，连同 JD、备注和 JSON 转义开销一起计入。
    assertBackupRecordBytes(Buffer.byteLength(`${JSON.stringify({ kind: "row", table: "applications", data: row })}\n`, "utf8"));
  } catch (error) {
    if (!(error instanceof BackupLimitError)) throw error;
    throw new ApplicationInputError("投递记录（含简历快照）超出备份容量，请精简简历、JD 或备注后重试");
  }
}

function mapRow(r: RawApplicationRow): Application {
  return {
    ...r,
    stage: r.stage as ApplicationStage,
  };
}

function mapInterviewRow(row: RawApplicationInterviewRow): ApplicationInterview {
  return {
    ...row,
    location: row.location ?? "",
    meeting_url: row.meeting_url ?? "",
    reminder_minutes: row.reminder_minutes ?? 15,
    status: row.status as InterviewRoundStatus,
  };
}

function attachInterviews(apps: Application[]): Application[] {
  if (apps.length === 0) return apps;
  const db = getDb();
  const ids = apps.map((a) => a.id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM application_interviews WHERE application_id IN (${placeholders}) ORDER BY interview_epoch_ms(interview_time) IS NULL, interview_epoch_ms(interview_time), id ASC`
    )
    .all(...ids) as RawApplicationInterviewRow[];

  const map = new Map<number, ApplicationInterview[]>();
  for (const rawRow of rows) {
    const row = mapInterviewRow(rawRow);
    const list = map.get(row.application_id) || [];
    list.push(row);
    map.set(row.application_id, list);
  }

  for (const app of apps) {
    const list = map.get(app.id) || [];
    app.interviews = list;
    app.interview_rounds_count = list.length;
    // 优先显示待面试（scheduled）中最近的，否则显示最后一个已完成的轮次
    const pending = list.find(item => item.status === "scheduled" && item.interview_time === app.next_interview_at)
      ?? list.find(item => item.status === "scheduled");
    const latest = pending || (list.length > 0 ? list[list.length - 1] : undefined);
    if (latest) {
      app.latest_round = latest.round_name;
      app.latest_round_status = latest.status;
    }
  }

  // 批量补充准备待办，供日历视图等跨维度联动
  const taskRows = db
    .prepare(
      `SELECT id, application_id, title, done, due_time, created_at FROM application_preparation_tasks WHERE application_id IN (${placeholders}) ORDER BY done ASC, CASE WHEN due_time != '' THEN 0 ELSE 1 END, due_time ASC, id DESC`
    )
    .all(...ids) as { id: number; application_id: number; title: string; done: number; due_time?: string; created_at: string }[];

  const taskMap = new Map<number, { id: number; title: string; done: boolean; due_time?: string; created_at: string }[]>();
  for (const tr of taskRows) {
    const tList = taskMap.get(tr.application_id) || [];
    tList.push({
      id: tr.id,
      title: tr.title,
      done: Boolean(tr.done),
      due_time: tr.due_time || "",
      created_at: tr.created_at,
    });
    taskMap.set(tr.application_id, tList);
  }

  for (const app of apps) {
    app.preparation_tasks = taskMap.get(app.id) || [];
  }

  return attachStageHistory(apps);
}

export function listApplications(options?: {
  stage?: string;
  q?: string;
  upcomingOnly?: boolean;
  limit?: number;
  cursor?: UpdatedAtCursor | null;
}): CursorPage<Application> {
  const db = getDb();
  const cursorIndex = options?.stage && options.stage !== "all"
    ? "idx_applications_stage_updated_at_id"
    : "idx_applications_updated_at_id";
  const upcomingFrom = options?.upcomingOnly ? Date.now() : undefined;
  let sql = `
    SELECT
      ${applicationColumns(upcomingFrom === undefined ? undefined : UPCOMING_TIME)},
      COALESCE(json_extract(rv.snapshot, '$.title'), r.title) AS resume_title, rv.version AS resume_version, rv.name AS resume_version_name,
      i.rounds AS interview_rounds,
      i.status AS interview_status,
      s.rounds AS interview_series_rounds_done,
      s.status AS interview_series_status
    FROM applications a INDEXED BY ${cursorIndex}
    LEFT JOIN resumes r ON a.resume_id = r.id
    LEFT JOIN resume_versions rv ON a.resume_version_id = rv.id
    LEFT JOIN interviews i ON a.interview_id = i.id
    LEFT JOIN interview_series s ON a.interview_series_id = s.id
    ${upcomingFrom === undefined ? "" : NEXT_ROUND_JOIN}
    WHERE 1=1
  `;
  const params: (string | number | null)[] = upcomingFrom === undefined ? [] : [upcomingFrom];

  if (options?.stage && options.stage !== "all") {
    sql += ` AND a.stage = ?`;
    params.push(options.stage);
  }

  if (options?.q?.trim()) {
    const term = `%${escapeLike(options.q.trim())}%`;
    sql += ` AND (a.company LIKE ? ESCAPE '\\' OR a.role LIKE ? ESCAPE '\\' OR a.notes LIKE ? ESCAPE '\\')`;
    params.push(term, term, term);
  }

  if (upcomingFrom !== undefined) {
    sql += ` AND interview_epoch_ms(${UPCOMING_TIME}) >= ?`;
    params.push(upcomingFrom);
  }

  if (options?.cursor) {
    sql += ` AND (a.updated_at, a.id) < (?, ?)`;
    params.push(options.cursor.updatedAt, options.cursor.id);
  }

  const limit = options?.limit ?? 50;
  sql += ` ORDER BY a.updated_at DESC, a.id DESC LIMIT ?`;
  params.push(limit + 1);

  const rows = db.prepare(sql).all(...params) as RawApplicationRow[];
  const mapped = attachInterviews(rows.map(mapRow));
  return createCursorPage(mapped, limit, (application) =>
    encodeUpdatedAtCursor({ updatedAt: application.updated_at, id: application.id })
  );
}

export function getApplicationById(id: number): Application | null {
  const db = getDb();
  const row = db
    .prepare(
      `
    SELECT
      ${applicationColumns()},
      COALESCE(json_extract(rv.snapshot, '$.title'), r.title) AS resume_title, rv.version AS resume_version, rv.name AS resume_version_name,
      i.rounds AS interview_rounds,
      i.status AS interview_status,
      s.rounds AS interview_series_rounds_done,
      s.status AS interview_series_status
    FROM applications a
    LEFT JOIN resumes r ON a.resume_id = r.id
    LEFT JOIN resume_versions rv ON a.resume_version_id = rv.id
    LEFT JOIN interviews i ON a.interview_id = i.id
    LEFT JOIN interview_series s ON a.interview_series_id = s.id
    WHERE a.id = ?
  `
    )
    .get(id) as RawApplicationRow | undefined;

  if (!row) return null;
  const mapped = attachInterviews([mapRow(row)]);
  return mapped[0] || null;
}

export function createApplication(input: CreateApplicationInput): Application {
  assertApplicationTextInput(input);
  input = { ...input, stage: parseApplicationStage(input.stage, "interested"), ...parseApplicationRelatedIds(input) };
  return inTransaction(() => {
    const url = input.source_url === undefined ? null : checkedSource(input.source_url);
    const prior = url && findApplicationSource(url);
    if (prior) throw new DuplicateApplicationSource(prior.id);
    const app = insertApplication(input);
    if (url) getDb().prepare("INSERT INTO application_sources(application_id,url) VALUES (?,?)").run(app.id, url);
    linkApplicationNotebooks(getDb(), app.id);
    saveLifecycle(app.id, input);
    if (app.stage === "applied") captureSubmission(app);
    assertSubmissionFitsBackup(app.id);
    return getApplicationById(app.id)!;
  });
}

/** company/role 一类短字段与 jd/notes 一类长字段的入库上限：误粘贴的超长文本会原样进入列表与日历渲染 */
export const MAX_APPLICATION_ACTOR_CHARS = 200;
export const MAX_APPLICATION_NOTE_CHARS = 20_000;

/** 与界面输入能力匹配的入库上限；超限属于输入错误，走统一的 400 通道 */
function assertApplicationTextLimits(partial: Partial<CreateApplicationInput>): void {
  if (typeof partial.company === "string" && partial.company.trim().length > MAX_APPLICATION_ACTOR_CHARS) {
    throw new ApplicationInputError(`公司名称不能超过 ${MAX_APPLICATION_ACTOR_CHARS} 字`);
  }
  if (typeof partial.role === "string" && partial.role.trim().length > MAX_APPLICATION_ACTOR_CHARS) {
    throw new ApplicationInputError(`岗位名称不能超过 ${MAX_APPLICATION_ACTOR_CHARS} 字`);
  }
  if (typeof partial.jd === "string" && partial.jd.length > MAX_APPLICATION_NOTE_CHARS) {
    throw new ApplicationInputError(`JD 内容不能超过 ${MAX_APPLICATION_NOTE_CHARS} 字`);
  }
  if (typeof partial.notes === "string" && partial.notes.length > MAX_APPLICATION_NOTE_CHARS) {
    throw new ApplicationInputError(`备注不能超过 ${MAX_APPLICATION_NOTE_CHARS} 字`);
  }
}

function insertApplication(input: CreateApplicationInput): Application {
  assertApplicationTextLimits(input);
  const company = input.company.trim();
  const role = input.role.trim();
  if (!company) throw new ApplicationInputError("公司名称不能为空");
  if (!role) throw new ApplicationInputError("岗位名称不能为空");

  const stage = input.stage || "interested";
  const salaryRange = input.salary_range?.trim() || "";
  const resumeId = input.resume_id ?? null;
  if (resumeId === null && input.resume_version_id != null) throw new ApplicationInputError("请选择版本所属的简历");
  const resumeVersionId = resumeId === null ? null : resolveResumeVersionId(resumeId, input.resume_version_id);
  const jd = input.jd?.trim() || "";
  const interviewId = input.interview_id ?? null;
  const seriesId = input.interview_series_id ?? null;
  const nextInterviewAt = input.next_interview_at?.trim() || "";
  const notes = input.notes?.trim() || "";
  const ts = now();

  const db = getDb();
  const res = db
    .prepare(
      `
    INSERT INTO applications (
      company, role, salary_range, stage, resume_id, resume_version_id, jd,
      interview_id, interview_series_id, next_interview_at, notes,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `
    )
    .run(
      company,
      role,
      salaryRange,
      stage,
      resumeId,
      resumeVersionId,
      jd,
      interviewId,
      seriesId,
      nextInterviewAt,
      notes,
      ts,
      ts
    );

  const inserted = getApplicationById(Number(res.lastInsertRowid));
  if (!inserted) throw new Error("创建投递记录失败");
  return inserted;
}

export function updateApplication(
  id: number,
  partial: Partial<CreateApplicationInput>
): Application {
  assertApplicationTextInput(partial);
  if (partial.stage !== undefined) parseApplicationStage(partial.stage);
  partial = { ...partial, ...parseApplicationRelatedIds(partial) };
  return inTransaction(() => {
    const existing = getApplicationById(id);
    if (!existing) throw new ApplicationInputError("未找到对应投递记录");
    const updated = updateApplicationFields(id, partial, existing);
    if (partial.interview_id !== undefined || partial.interview_series_id !== undefined) linkApplicationNotebooks(getDb(), id);
    saveLifecycle(id, partial, existing);
    if (existing.stage !== "applied" && updated.stage === "applied") captureSubmission(updated);
    assertSubmissionFitsBackup(id);
    return getApplicationById(id)!;
  });
}

function updateApplicationFields(
  id: number,
  partial: Partial<CreateApplicationInput>,
  existing: Application,
): Application {
  assertApplicationTextLimits(partial);
  const db = getDb();
  const fields: string[] = [];
  const params: (string | number | null)[] = [];

  if (typeof partial.company === "string") {
    const comp = partial.company.trim();
    if (!comp) throw new ApplicationInputError("公司名称不能为空");
    fields.push("company = ?");
    params.push(comp);
  }

  if (typeof partial.role === "string") {
    const r = partial.role.trim();
    if (!r) throw new ApplicationInputError("岗位名称不能为空");
    fields.push("role = ?");
    params.push(r);
  }

  if (typeof partial.salary_range === "string") {
    fields.push("salary_range = ?");
    params.push(partial.salary_range.trim());
  }

  if (typeof partial.stage === "string") {
    fields.push("stage = ?");
    params.push(partial.stage);
  }

  if (partial.resume_id !== undefined || partial.resume_version_id !== undefined) {
    const resumeId = partial.resume_id !== undefined ? partial.resume_id : existing.resume_id;
    if (resumeId === null && partial.resume_version_id != null) throw new ApplicationInputError("请选择版本所属的简历");
    const versionId = resumeId === null ? null :
      partial.resume_version_id === undefined && resumeId === existing.resume_id && existing.resume_version_id
        ? existing.resume_version_id : resolveResumeVersionId(resumeId, partial.resume_version_id);
    fields.push("resume_id = ?", "resume_version_id = ?");
    params.push(resumeId, versionId);
  }

  if (typeof partial.jd === "string") {
    fields.push("jd = ?");
    params.push(partial.jd.trim());
  }

  if (partial.interview_id !== undefined) {
    fields.push("interview_id = ?");
    params.push(partial.interview_id ?? null);
  }

  if (partial.interview_series_id !== undefined) {
    fields.push("interview_series_id = ?");
    params.push(partial.interview_series_id ?? null);
  }

  if (typeof partial.next_interview_at === "string") {
    fields.push("next_interview_at = ?");
    params.push(partial.next_interview_at.trim());
  }

  if (typeof partial.notes === "string") {
    fields.push("notes = ?");
    params.push(partial.notes.trim());
  }

  if (fields.length === 0) {
    return existing;
  }

  fields.push("updated_at = ?");
  params.push(now());
  params.push(id);

  db.prepare(`UPDATE applications SET ${fields.join(", ")} WHERE id = ?`).run(...params);

  const updated = getApplicationById(id);
  if (!updated) throw new Error("更新投递记录失败");
  return updated;
}

export function deleteApplication(id: number): boolean {
  return inTransaction(() => {
    const db = getDb();
    return db.prepare(`DELETE FROM applications WHERE id = ?`).run(id).changes > 0;
  });
}

export function listApplicationInterviews(applicationId: number): ApplicationInterview[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM application_interviews WHERE application_id = ? ORDER BY interview_epoch_ms(interview_time) IS NULL, interview_epoch_ms(interview_time), id ASC`
    )
    .all(applicationId) as RawApplicationInterviewRow[];
  return rows.map(mapInterviewRow);
}

export function getApplicationInterviewById(id: number): ApplicationInterview | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM application_interviews WHERE id = ?`)
    .get(id) as RawApplicationInterviewRow | undefined;
  return row ? mapInterviewRow(row) : null;
}

export function syncApplicationNextInterview(applicationId: number): void {
  return inTransaction(() => {
    const db = getDb();
    // 查找还未完成的待面试（scheduled）且带时间的轮次，优先未过期的，其次最早的 scheduled
    const pendingRow = db
      .prepare(
        `SELECT interview_time FROM application_interviews
         WHERE application_id = ? AND status = 'scheduled' AND interview_time != '' AND interview_epoch_ms(interview_time) IS NOT NULL
         ORDER BY CASE WHEN interview_epoch_ms(interview_time) >= ? THEN 0 ELSE 1 END, interview_epoch_ms(interview_time), id
         LIMIT 1`
      )
      .get(applicationId, Date.now()) as { interview_time: string } | undefined;

    const nextTime = pendingRow ? pendingRow.interview_time : "";
    db.prepare(`UPDATE applications SET next_interview_at = ?, updated_at = ? WHERE id = ?`).run(
      nextTime,
      now(),
      applicationId
    );
  });
}

export function createApplicationInterview(
  applicationId: number,
  input: CreateApplicationInterviewInput,
  options: { advanceStage?: boolean } = {},
): ApplicationInterview {
  assertApplicationInterviewTextInput(input);
  const advanceStage = parseInterviewAdvanceStage(options.advanceStage);
  return inTransaction(() => {
    const app = getApplicationById(applicationId);
    if (!app) throw new ApplicationInputError("未找到对应投递记录");

    const roundName = input.round_name?.trim();
    if (!roundName) throw new ApplicationInputError("面试轮次名称不能为空");

    const status = parseInterviewRoundStatus(input.status, "scheduled");

    const interviewTime = input.interview_time?.trim() || "";
    const interviewer = input.interviewer?.trim() || "";
    const location = input.location?.trim() || "";
    const meetingUrl = input.meeting_url?.trim() || "";
    const reminderMinutes = parseInterviewReminderMinutes(input.reminder_minutes);
    const notes = input.notes?.trim() || "";
    const ts = now();

    const db = getDb();
    const res = db
      .prepare(
        `INSERT INTO application_interviews (
          application_id, round_name, interview_time, status, interviewer, location, meeting_url, reminder_minutes, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(applicationId, roundName, interviewTime, status, interviewer, location, meetingUrl, reminderMinutes, notes, ts, ts);

    const newId = Number(res.lastInsertRowid);
    syncApplicationNextInterview(applicationId);

    // 轮次、下次面试时间、阶段及阶段历史属于一次用户操作，共享外层事务。
    if (advanceStage && ["interested", "applied", "interviewing"].includes(app.stage)) {
      updateApplication(applicationId, { stage: "interview" });
    }

    const inserted = getApplicationInterviewById(newId);
    if (!inserted) throw new Error("创建面试轮次记录失败");
    return inserted;
  });
}

export function updateApplicationInterview(
  id: number,
  partial: UpdateApplicationInterviewInput
): ApplicationInterview {
  assertApplicationInterviewTextInput(partial);
  if (partial.status !== undefined) parseInterviewRoundStatus(partial.status);
  return inTransaction(() => {
    const existing = getApplicationInterviewById(id);
    if (!existing) throw new ApplicationInputError("未找到对应面试轮次记录");

    const db = getDb();
    const fields: string[] = [];
    const params: (string | number | null)[] = [];

    if (typeof partial.round_name === "string") {
      const r = partial.round_name.trim();
      if (!r) throw new ApplicationInputError("面试轮次名称不能为空");
      fields.push("round_name = ?");
      params.push(r);
    }

    if (typeof partial.status === "string") {
      fields.push("status = ?");
      params.push(partial.status);
    }

    if (typeof partial.interview_time === "string") {
      fields.push("interview_time = ?");
      params.push(partial.interview_time.trim());
    }

    if (typeof partial.interviewer === "string") {
      fields.push("interviewer = ?");
      params.push(partial.interviewer.trim());
    }

    if (typeof partial.location === "string") {
      fields.push("location = ?");
      params.push(partial.location.trim());
    }

    if (typeof partial.meeting_url === "string") {
      fields.push("meeting_url = ?");
      params.push(partial.meeting_url.trim());
    }

    if (partial.reminder_minutes !== undefined) {
      fields.push("reminder_minutes = ?");
      params.push(parseInterviewReminderMinutes(partial.reminder_minutes));
    }

    if (typeof partial.notes === "string") {
      fields.push("notes = ?");
      params.push(partial.notes.trim());
    }

    if (fields.length > 0) {
      fields.push("updated_at = ?");
      params.push(now());
      params.push(id);
      db.prepare(`UPDATE application_interviews SET ${fields.join(", ")} WHERE id = ?`).run(...params);
    }

    syncApplicationNextInterview(existing.application_id);

    const updated = getApplicationInterviewById(id);
    if (!updated) throw new Error("更新面试轮次记录失败");
    return updated;
  });
}

export function deleteApplicationInterview(id: number): void {
  return inTransaction(() => {
    const existing = getApplicationInterviewById(id);
    if (!existing) return;
    const db = getDb();
    db.prepare(`DELETE FROM application_interviews WHERE id = ?`).run(id);
    syncApplicationNextInterview(existing.application_id);
  });
}

export function getApplicationAggregateStats() {
  const db = getDb();
  // 统计从全量轻量履历读取，不受看板分页或当前搜索结果限制。
  const applications = attachStageHistory(db.prepare(`SELECT id, stage, batch_name, hiring_stage,
    terminal_stage, terminal_reason FROM applications ORDER BY id`).all() as Omit<FunnelApplication, 'stage_history'>[], true);
  const funnel = calculateFunnelMetrics(applications);
  const { counts, totalActive } = funnel;
  const appliedRate = funnel.steps.find(s => s.stage === 'interested')?.conversionRate ?? 0;
  const interviewRate = funnel.hiringSteps.find(s => s.stage === 'resume_screening')?.conversionRate ?? 0;
  const offerRate = funnel.winRate;

  return { counts, totalActive, funnel, batchStats: calculateBatchFunnelMetrics(applications), rates: { appliedRate, interviewRate, offerRate } };
}

/** Share scheduling semantics without loading private application or interview details for the stats tool. */
function upcomingStatsRows(summary: boolean) {
  const start = Date.now();
  const end = start + 7 * 86_400_000;
  const columns = summary ? `a.id, a.company, a.role, next.round_name, ${UPCOMING_TIME} AS next_interview_at` : `${applicationColumns(UPCOMING_TIME)},
    COALESCE(json_extract(rv.snapshot, '$.title'), r.title) AS resume_title, rv.version AS resume_version, rv.name AS resume_version_name,
    i.rounds AS interview_rounds, i.status AS interview_status, s.rounds AS interview_series_rounds_done, s.status AS interview_series_status`;
  const joins = summary ? "" : `LEFT JOIN resumes r ON a.resume_id = r.id
    LEFT JOIN resume_versions rv ON a.resume_version_id = rv.id LEFT JOIN interviews i ON a.interview_id = i.id
    LEFT JOIN interview_series s ON a.interview_series_id = s.id`;
  return getDb().prepare(`WITH candidates AS (
    SELECT ${columns} FROM applications a ${joins} ${NEXT_ROUND_JOIN}
    WHERE a.stage != 'rejected')
    SELECT * FROM candidates WHERE interview_epoch_ms(next_interview_at) BETWEEN ? AND ?
    ORDER BY interview_epoch_ms(next_interview_at), id`).all(start, start, end);
}

export function getUpcomingInterviewSummaries() {
  return upcomingStatsRows(true) as { id: number; company: string; role: string; round_name: string | null; next_interview_at: string }[];
}

export function getApplicationStats(): ApplicationStats {
  const totals = getApplicationAggregateStats();
  const rows = upcomingStatsRows(false) as RawApplicationRow[];
  return { ...totals, upcomingInterviews: attachInterviews(rows.map(mapRow)) };
}
