import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeContent } from "../modules";

const prefix = "resume-life-browser-recruitment-";
let directory: string;
let db: DatabaseSync;
let apps: typeof import("../applications");
let publishedId: number;
const input = { company: "测试公司", role: "开发", jd: "第一行\n第二行", source_url: "https://jobs.example.test/job?id=15&utm_source=demo#apply" };

beforeEach(async () => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("../db")).getDb();
  apps = await import("../applications");
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'发布时标题','',''),(2,'另一份','','')");
  db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,'basic','basic','基本信息',0,?,'')")
    .run(JSON.stringify(normalizeContent("basic", { name: "发布时姓名", phone: "12345678901" })));
  const { publishResumeVersion } = await import("../resume-versions");
  publishedId = publishResumeVersion(1, { name: "指定版本" }).id;
  db.exec("UPDATE resumes SET title='后来的草稿' WHERE id=1");
  db.prepare("UPDATE resume_modules SET content=? WHERE resume_id=1").run(JSON.stringify(normalizeContent("basic", { name: "草稿姓名" })));
  publishResumeVersion(1, { name: "较新版本" });
});

afterEach(() => {
  db?.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  const resolved = path.resolve(directory);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith(prefix)) throw new Error("Unsafe cleanup");
  fs.rmSync(resolved, { recursive: true, force: true });
});

const request = (body: unknown, method = "POST") => new Request("http://localhost/api/applications", {
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const context = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });

it("归一化原链接，重复创建返回已有编号，删除后可重新采集", async () => {
  const route = await import("@/app/api/applications/route");
  const created = await route.POST(request(input));
  expect(created.status).toBe(201);
  const app = await created.json();
  expect(app.source_url).toBe("https://jobs.example.test/job?id=15");
  const duplicate = await route.POST(request({ ...input, source_url: app.source_url }));
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toMatchObject({ applicationId: app.id });
  const match = await route.GET(new Request("http://localhost/api/applications?sourceUrl=" + encodeURIComponent(input.source_url)));
  expect(await match.json()).toEqual({ application: { id: app.id, company: input.company, role: input.role } });
  expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM application_stage_history").get()).toEqual({ n: 1 });
  apps.deleteApplication(app.id);
  expect(apps.findApplicationSource(input.source_url)).toBeNull();
  expect((await route.POST(request(input))).status).toBe(201);
});

it.each([false, true])("含转义查询的职位链接去重，先采集跟踪链接 %s", async trackedFirst => {
  const route = await import("@/app/api/applications/route");
  const source = "https://jobs.example.test/job?id=abc%20def~ghi";
  const tracked = source + "&utm_source=mail";
  const created = await route.POST(request({ ...input, source_url: trackedFirst ? tracked : source }));
  expect(created.status).toBe(201);
  const app = await created.json();
  const duplicate = await route.POST(request({ ...input, source_url: trackedFirst ? source : tracked }));
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toMatchObject({ applicationId: app.id });
  expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 });
});

it.each([
  "https://jobs.example.test/job?id=abc%20def~ghi",
  "https://www.zhipin.com/job_detail/abc123.html?_security_check=first&lid=abc%20def~ghi",
  "https://www.liepin.com/job/123.shtml?ckId=first",
])("旧链接仍能查询和去重，并原样往返加密备份：%s", async legacyUrl => {
  const app = apps.createApplication(input);
  db.prepare("UPDATE application_sources SET url=? WHERE application_id=?").run(legacyUrl, app.id);
  const tracked = legacyUrl + "&utm_source=mail";
  const route = await import("@/app/api/applications/route");
  const match = await route.GET(new Request("http://localhost/api/applications?sourceUrl=" + encodeURIComponent(tracked)));
  expect(await match.json()).toMatchObject({ application: { id: app.id } });
  expect((await route.POST(request({ ...input, source_url: tracked }))).status).toBe(409);

  const exported = await (await import("@/app/api/backup/export/route")).POST(request({ password: "test-backup-password", confirmation: "test-backup-password" }));
  expect(exported.status).toBe(200);
  const bytes = await exported.arrayBuffer();
  apps.deleteApplication(app.id);
  const { encodeBackupPasswordHeader } = await import("../backup-container");
  const restored = await (await import("@/app/api/backup/restore/route")).POST(new Request("http://localhost/api/backup/restore", {
    method: "POST", headers: { "X-Resume-Life-Backup-Password": encodeBackupPasswordHeader("test-backup-password") }, body: bytes,
  }));
  expect(restored.status).toBe(200);
  expect(apps.getApplicationById(app.id)?.source_url).toBe(legacyUrl);
  expect(apps.findApplicationSource(tracked)?.id).toBe(app.id);
});

it("已保存的猎聘详情页锚点链接不会生成重复职位", async () => {
  const app = apps.createApplication(input);
  db.prepare("UPDATE application_sources SET url=? WHERE application_id=?").run("https://www.liepin.com/a/123.shtml#company", app.id);
  expect(apps.findApplicationSource("https://www.liepin.com/a/123.shtml?ckId=new")?.id).toBe(app.id);
  expect(() => apps.createApplication({ ...input, source_url: "https://www.liepin.com/a/123.shtml" })).toThrow();
});

it.each([null, 123, "file:///tmp/resume", "javascript:alert(1)", "https://user:pass@jobs.example.test/", ""]) (
  "无效原链接 %s 返回 400，事务中没有半条投递", async source_url => {
    const response = await (await import("@/app/api/applications/route")).POST(request({ ...input, source_url }));
    expect(response.status).toBe(400);
    expect(db.prepare("SELECT * FROM applications").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM application_sources").all()).toEqual([]);
  },
);

it("确认投递采用明确指定的发布版，重复和过期确认不改变原快照", async () => {
  const app = apps.createApplication(input);
  const route = await import("@/app/api/applications/[id]/route");
  const body = { confirm_submission: app.updated_at, resume_id: 1, resume_version_id: publishedId };
  const result = await route.PATCH(request(body, "PATCH"), context(app.id));
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ stage: "applied", resume_version_id: publishedId });
  const snapshot = apps.getApplicationVersions(app.id)?.submitted;
  expect(snapshot).toMatchObject({ jd: input.jd, resume: { title: "发布时标题" } });
  expect((await route.PATCH(request(body, "PATCH"), context(app.id))).status).toBe(409);
  expect(apps.getApplicationVersions(app.id)?.submitted).toEqual(snapshot);
  const changed = apps.createApplication({ company: "新公司", role: "岗位" });
  apps.updateApplication(changed.id, { stage: "interviewing" });
  expect((await route.PATCH(request({ ...body, confirm_submission: changed.updated_at }, "PATCH"), context(changed.id))).status).toBe(409);
  expect(apps.getApplicationVersions(changed.id)?.submitted).toBeNull();
});

it("错误版本和旧更新时间的确认整体回滚", async () => {
  const app = apps.createApplication(input);
  expect(() => apps.confirmBrowserSubmission(app.id, "old", 1, publishedId)).toThrow(/已变化/);
  expect(() => apps.confirmBrowserSubmission(app.id, app.updated_at, 2, publishedId)).toThrow(/不属于/);
  expect(() => apps.confirmBrowserSubmission(app.id, app.updated_at, null, publishedId)).toThrow(/发布版/);
  expect(apps.getApplicationById(app.id)).toEqual(app);
  expect(apps.getApplicationVersions(app.id)?.submitted).toBeNull();
});

it("填表接口读取指定发布版或已保存草稿，并校验归属、格式和损坏正文", async () => {
  const route = await import("@/app/api/resumes/[id]/route");
  const read = (id: number, query = "") => route.GET(new Request("http://localhost/api/resumes/" + id + "?format=autofill" + query), context(id));
  const released = await read(1, "&version=" + publishedId);
  expect(released.status).toBe(200);
  expect(await released.json()).toMatchObject({ title: "发布时标题", groups: [{ fields: [{ key: "name", value: "发布时姓名" }, { key: "phone", value: "12345678901" }] }] });
  expect(await (await read(1)).json()).toMatchObject({ title: "后来的草稿", groups: [{ fields: [{ key: "name", value: "草稿姓名" }] }] });
  expect((await read(2, "&version=" + publishedId)).status).toBe(404);
  expect((await read(1, "&version=1.0")).status).toBe(400);
  db.exec("UPDATE resume_modules SET content='broken' WHERE resume_id=1");
  expect((await read(1)).status).toBe(422);
  expect((await read(1, "&version=" + publishedId)).status).toBe(200);
});

it("原链接随加密备份恢复，非法地址拒绝导出", async () => {
  const app = apps.createApplication(input);
  const exported = await (await import("@/app/api/backup/export/route")).POST(request({ password: "test-backup-password", confirmation: "test-backup-password" }));
  expect(exported.status).toBe(200);
  const bytes = await exported.arrayBuffer();
  apps.deleteApplication(app.id);
  const { encodeBackupPasswordHeader } = await import("../backup-container");
  const restored = await (await import("@/app/api/backup/restore/route")).POST(new Request("http://localhost/api/backup/restore", {
    method: "POST", headers: { "X-Resume-Life-Backup-Password": encodeBackupPasswordHeader("test-backup-password") }, body: bytes,
  }));
  expect(restored.status).toBe(200);
  expect(apps.findApplicationSource(input.source_url)?.id).toBe(app.id);
  db.exec("UPDATE application_sources SET url='javascript:alert(1)'");
  const invalid = await (await import("@/app/api/backup/export/route")).POST(request({ password: "test-backup-password", confirmation: "test-backup-password" }));
  await expect(invalid.arrayBuffer()).rejects.toThrow();
});

it.each(["pdf", "docx"])("%s 导出指定发布版正文，拒绝无效、重复及越权版本", async format => {
  const route = format === "pdf" ? await import("@/app/api/resumes/[id]/export/pdf/route") : await import("@/app/api/resumes/[id]/export/docx/route");
  const read = (version: string, id = 1) => route.GET(new Request(`http://localhost/api/resumes/${id}/export/${format}?${version}`), context(id));
  expect((await read("version=1.0")).status).toBe(400);
  expect((await read(`version=${publishedId}&version=${publishedId}`)).status).toBe(400);
  expect((await read(`version=${publishedId}`, 2)).status).toBe(404);
  const exported = await read(`version=${publishedId}`);
  expect(exported.status).toBe(200);
  const bytes = Buffer.from(await exported.arrayBuffer());
  const text = format === "docx"
    ? (await (await import("mammoth")).extractRawText({ buffer: bytes })).value
    : await (await import("../parse-file")).extractTextFromFile("resume.pdf", bytes);
  expect(text).toContain("发布时姓名");
  expect(text).not.toContain("草稿姓名");
});

it("插件分析仅展示当前 JD、发布版和投递所属报告", async () => {
  const app = apps.createApplication({ ...input, resume_id: 1, resume_version_id: publishedId });
  const other = apps.createApplication({ company: "其他公司", role: "开发", jd: input.jd, resume_id: 1, resume_version_id: publishedId });
  const { saveJdPortrait } = await import("../jd-portrait-store");
  saveJdPortrait(input.jd, { role: "开发", mustSkills: [{ name: "TypeScript", weight: 8, why: "负责开发" }], followups: [], companyStyle: { style: "协作", signals: [] } }, app.id);
  const { saveDiagnosis } = await import("../diagnosis-history");
  saveDiagnosis({ resume_id: 1, resume_version_id: publishedId, job_id: "browser", job_title: "开发", jd: input.jd,
    report: JSON.stringify({ textFormat: "plain-text", match: 8, summary: "匹配依据", modules: [] }), resume_snapshot: JSON.stringify({ title: "发布时标题", modules: [] }), created_at: "2026-01-01" }, app.id);
  const route = await import("@/app/api/applications/[id]/browser-analysis/route");
  const read = async (id: number) => (await route.GET(new Request("http://localhost/api/applications/" + id + "/browser-analysis"), context(id))).json();
  expect(await read(app.id)).toMatchObject({ portrait: { role: "开发" }, diagnosis: { summary: "匹配依据" } });
  expect(await read(other.id)).toMatchObject({ portrait: null, diagnosis: null });
  const latest = (await import("../resume-versions")).publishResumeVersion(1, { name: "分析之后发布" }).id;
  apps.updateApplication(app.id, { resume_version_id: latest });
  expect(await read(app.id)).toMatchObject({ portrait: { role: "开发" }, diagnosis: null });
  apps.updateApplication(app.id, { jd: "新 JD" });
  expect(await read(app.id)).toMatchObject({ portrait: null, diagnosis: null });
});
