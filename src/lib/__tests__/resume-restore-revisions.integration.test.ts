import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/server", async original => ({
  ...await original<typeof import("next/server")>(), connection: async () => {},
}));
vi.mock("next/navigation", async original => ({
  ...await original<typeof import("next/navigation")>(), usePathname: () => "/settings",
}));

const PREFIX = "resume-life-restore-revisions-";
let directory: string;
let db: DatabaseSync;

beforeEach(async () => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("../db")).getDb();
  db.prepare("INSERT INTO resumes (id,title,created_at,updated_at) VALUES (1,'简历','','')").run();
  db.prepare("INSERT INTO resume_modules (resume_id,module_key,type,label,content,updated_at) VALUES (1,'summary','summary','简介',?,'')")
    .run(JSON.stringify({ text: "原内容" }));
});

afterEach(() => {
  db?.close();
  vi.unstubAllEnvs();
  const resolved = path.resolve(directory);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith(PREFIX)) {
    throw new Error("Unsafe cleanup path");
  }
  fs.rmSync(resolved, { recursive: true, force: true });
});

const context = { params: Promise.resolve({ id: "1" }) };
const patch = (body: unknown) => new Request("http://localhost/api/resumes/1", {
  method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

async function read() {
  const { GET } = await import("@/app/api/resumes/[id]/route");
  return (await GET(new Request("http://localhost/api/resumes/1"), context)).json();
}

async function restore() {
  const { exportAllData, restoreAllData } = await import("./backup-fixture");
  const payload = exportAllData();
  restoreAllData({
    stats: payload.meta.stats,
    sequences: payload.meta.sequences,
    files: [],
    readTableBatch(table: string, afterRowId = 0, limit = 200) {
      return (payload.data[table] ?? []).map((data, index) => ({ cursor: index + 1, data }))
        .filter((row) => row.cursor > afterRowId).slice(0, limit);
    },
    readFileBytes() { throw new Error("No files"); },
  }, false);
}

describe("简历客户端令牌跨备份恢复", () => {
  it("无查询参数的打印和备份页面在工作区切换后拒绝同世代的读取、写入和下载", async () => {
    const { mcpWorkspaceBinding } = await import("../mcp-runtime");
    const { DATA_GENERATION_META, WORKSPACE_BINDING_CONFLICT_CODE, WORKSPACE_BINDING_META } = await import("../data-generation-contract");
    const { default: RootLayout } = await import("@/app/layout");
    const html = renderToStaticMarkup(await RootLayout({ children: null, params: Promise.resolve({}) }));
    const before = mcpWorkspaceBinding(db);
    expect(html).toContain(`name="${WORKSPACE_BINDING_META}" content="${before}"`);
    expect(html).toContain(`name="${DATA_GENERATION_META}" content="initial"`);
    vi.stubGlobal("window", { location: { search: "" } });
    vi.stubGlobal("document", { querySelector: (selector: string) =>
      selector.includes(DATA_GENERATION_META) ? { content: "initial" } : { content: before } });
    const resume = await import("@/app/api/resumes/[id]/route");
    const markdown = await import("@/app/api/resumes/[id]/export/route");
    const pdf = await import("@/app/api/resumes/[id]/export/pdf/route");
    const stats = await import("@/app/api/backup/stats/route");
    const backup = await import("@/app/api/backup/export/route");
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const req = new Request(new URL(path, "http://localhost"), init);
      if (path === "/api/resumes/1/export/pdf") return pdf.POST(req, context);
      if (path === "/api/resumes/1/export") return markdown.GET(req, context);
      if (path === "/api/backup/stats") return stats.GET(req);
      if (path === "/api/backup/export") return backup.POST(req);
      return req.method === "PATCH" ? resume.PATCH(req, context) : resume.GET(req, context);
    });
    const { apiFetch, workspaceHref } = await import("../api-fetch");
    try {
      const write = { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template: "modern", dataGeneration: null }) };
      expect((await apiFetch("/api/resumes/1")).status).toBe(200);
      expect((await apiFetch("/api/resumes/1", write)).status).toBe(200);
      expect((await apiFetch("/api/resumes/1/export")).status).toBe(200);
      expect((await apiFetch("/api/backup/stats")).status).toBe(200);
      db.exec("UPDATE mcp_runtime_identity SET instance_id='another-workspace' WHERE id=1");
      db.exec("UPDATE resumes SET template='classic',title='另一工作区' WHERE id=1");
      for (const [path, init] of [
        ["/api/resumes/1"], ["/api/resumes/1", write], ["/api/resumes/1/export"],
        ["/api/resumes/1/export/pdf", { method: "POST" }], ["/api/backup/export", { method: "POST" }],
      ] as const) {
        const response = await apiFetch(path, init);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: WORKSPACE_BINDING_CONFLICT_CODE });
      }
      expect(workspaceHref("/resumes/1")).toContain(before);
      expect(db.prepare("SELECT template FROM resumes WHERE id=1").get()).toEqual({ template: "classic" });
    } finally { vi.unstubAllGlobals(); }
  });
  it("首次登录页可以输出初始世代且不创建数据库", async () => {
    const empty = path.join(directory, "first-run");
    vi.stubEnv("RESUME_LIFE_DATA_DIR", empty);
    vi.resetModules();
    const { default: RootLayout } = await import("@/app/layout");
    const { DATA_GENERATION_META, WORKSPACE_BINDING_META } = await import("../data-generation-contract");
    const html = renderToStaticMarkup(await RootLayout({ children: null, params: Promise.resolve({}) }));
    expect(html).toContain(`name="${DATA_GENERATION_META}" content="initial"`);
    expect(html).not.toContain(WORKSPACE_BINDING_META);
    expect(fs.existsSync(empty)).toBe(false);
  });
  it("目录返回的绑定可用于打印页读取及 Markdown 导出，恢复后生成新绑定", async () => {
    const { GET: list } = await import("@/app/api/resumes/route");
    const { GET: markdown } = await import("@/app/api/resumes/[id]/export/route");
    const { GET: detail } = await import("@/app/api/resumes/[id]/route");
    const { WORKSPACE_BINDING_HEADER } = await import("../data-generation-contract");
    const getBinding = async () => {
      const response = await list(new Request("http://localhost/api/resumes"));
      expect(response.status).toBe(200);
      const binding = response.headers.get(WORKSPACE_BINDING_HEADER);
      expect(binding).toMatch(/^[a-f0-9]{64}$/);
      return binding!;
    };
    const readWith = async (binding: string, expected: number) => {
      const headers = { [WORKSPACE_BINDING_HEADER]: binding };
      const exported = await markdown(new Request("http://localhost/api/resumes/1/export", { headers }), context);
      const resume = await detail(new Request("http://localhost/api/resumes/1", { headers }), context);
      expect(exported.status).toBe(expected);
      expect(resume.status).toBe(expected);
      if (expected === 200) expect(await exported.text()).toContain("原内容");
    };
    const original = await getBinding();
    await readWith(original, 200);
    await restore();
    const current = await getBinding();
    expect(current).not.toBe(original);
    await readWith(original, 409);
    await readWith(current, 200);
  });
  it("恢复历史主键后，目录、详情与版本可读，复制草稿获得新的正编号", async () => {
    const { publishResumeVersion } = await import("../resume-versions");
    const published = publishResumeVersion(1, { name: "旧版" });
    db.exec("INSERT INTO resumes (id,title,created_at,updated_at) VALUES (-1,'旧简历','',''), (0,'零号简历','','')");
    db.prepare("INSERT INTO resume_versions (id,resume_id,version,name,created_at,snapshot) VALUES (0,-1,1,'历史版','',?)").run(JSON.stringify(published.snapshot));
    db.exec("UPDATE resumes SET base_version_id=0 WHERE id=-1");
    db.exec("INSERT INTO resume_modules (resume_id,module_key,type,label,content,updated_at) SELECT -1,module_key,type,label,content,updated_at FROM resume_modules WHERE resume_id=1");
    await restore();
    const { GET: list } = await import("@/app/api/resumes/route");
    const { readResumeList, validateExistingResume } = await import("../resume-history");
    const req = new Request("http://localhost/api/resumes");
    const directory = readResumeList(await (await list(req)).json());
    expect(directory.map(row => row.id).sort((a, b) => a - b)).toEqual([-1, 0, 1]);
    expect(directory.find(row => row.id === -1)?.versions).toEqual([{ id: 0, version: 1, name: "历史版" }]);
    const source = { params: Promise.resolve({ id: "-1" }) };
    const { GET, DELETE } = await import("@/app/api/resumes/[id]/route");
    const detail = await (await GET(req, source)).json();
    validateExistingResume(detail, -1);
    expect(detail.resume.base_version_id).toBe(0);
    expect((await DELETE(new Request(req, { method: "DELETE" }), source)).status).toBe(400);
    const { GET: version } = await import("@/app/api/resumes/[id]/versions/[versionId]/route");
    expect(await (await version(req, { params: Promise.resolve({ id: "-1", versionId: "0" }) })).json()).toMatchObject({ id: 0, snapshot: published.snapshot });
    const { POST: copy } = await import("@/app/api/resumes/[id]/copy/route");
    const response = await copy(new Request(req, { method: "POST" }), source);
    expect(response.status).toBe(201);
    const { id } = await response.json();
    expect(id).toBeGreaterThan(1);
    const { loadResume } = await import("../resumes");
    expect(loadResume(id)?.modules[0]?.content).toEqual(detail.modules[0].content);
  });

  it.each(["title", "module"])("恢复同一基线后旧 %s 令牌拒绝写入，新令牌正常", async (field) => {
    const { PATCH } = await import("@/app/api/resumes/[id]/route");
    const initial = await read();
    await restore();
    const body = (state: typeof initial) => field === "title"
      ? { title: "新标题", titleRevision: state.resume.titleRevision }
      : { modules: { summary: { text: "新内容" } }, moduleRevisions: { summary: state.modules[0].revision } };
    expect((await PATCH(patch(body(initial)), context)).status).toBe(409);
    expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "简历" });
    expect(db.prepare("SELECT content FROM resume_modules WHERE resume_id=1").get()).toEqual({ content: '{"text":"原内容"}' });
    const fresh = await read();
    expect(fresh.resume.draftRevision).not.toBe(initial.resume.draftRevision);
    expect((await PATCH(patch(body(fresh)), context)).status).toBe(200);
  });

  it.each([
    { template: "modern" }, { styleOverrides: { baseSize: 14 } },
    { addModule: { type: "custom", label: "补充" } },
    { renameModule: { key: "summary", label: "改名" } },
    { removeModule: "summary" }, { moduleOrder: ["summary"] },
  ])("结构与样式写入 %j 也必须使用当前世代", async (operation) => {
    const { PATCH } = await import("@/app/api/resumes/[id]/route");
    const initial = await read();
    await restore();
    const restored = await read();
    expect((await PATCH(patch({ ...operation, dataGeneration: initial.resume.dataGeneration }), context)).status).toBe(409);
    expect(await read()).toEqual(restored);
    expect((await PATCH(patch(operation), context)).status).toBe(409);
    expect((await PATCH(patch({ ...operation, dataGeneration: restored.resume.dataGeneration,
      styleRevision: restored.resume.styleRevision }), context)).status).toBe(200);
  });

  it.each(["title", "module"])("显式旧世代不能借助新的 %s 令牌写入", async (field) => {
    const { PATCH } = await import("@/app/api/resumes/[id]/route");
    const initial = await read();
    await restore();
    const fresh = await read();
    const body = field === "title"
      ? { title: "新标题", titleRevision: fresh.resume.titleRevision }
      : { modules: { summary: { text: "新内容" } }, moduleRevisions: { summary: fresh.modules[0].revision } };
    expect((await PATCH(patch({ ...body, dataGeneration: initial.resume.dataGeneration }), context)).status).toBe(409);
    expect(await read()).toEqual(fresh);
    expect((await PATCH(patch({ ...body, dataGeneration: fresh.resume.dataGeneration }), context)).status).toBe(200);
  });

  it("不同简历和模块的相同内容不能共用令牌", async () => {
    db.prepare("INSERT INTO resumes (id,title,created_at,updated_at) VALUES (2,'简历','','')").run();
    db.prepare("INSERT INTO resume_modules (resume_id,module_key,type,label,content,updated_at) VALUES (2,'summary','summary','简介',?,'')")
      .run(JSON.stringify({ text: "原内容" }));
    db.prepare("INSERT INTO resume_modules (resume_id,module_key,type,label,content,updated_at) VALUES (1,'other','summary','其他',?,'')")
      .run(JSON.stringify({ text: "原内容" }));
    const { loadResume } = await import("../resumes");
    const first = loadResume(1)!;
    const second = loadResume(2)!;
    expect(first.resume.titleRevision).not.toBe(second.resume.titleRevision);
    expect(first.modules[0]!.revision).not.toBe(second.modules[0]!.revision);
    expect(first.modules[0]!.revision).not.toBe(first.modules[1]!.revision);
  });

  it("恢复后消失的模块不能被当作保存成功并丢弃草稿、升级世代", async () => {
    db.prepare("INSERT INTO resume_modules (resume_id,module_key,type,label,content,updated_at) VALUES (1,'obsolete','summary','旧模块',?,'')")
      .run(JSON.stringify({ text: "旧模块内容" }));
    const initial = await read();
    const { PATCH } = await import("@/app/api/resumes/[id]/route");
    const { ResumeSaveQueue } = await import("../resume-save-queue");
    const { HttpError } = await import("../fetcher");
    let stored = "";
    const request = vi.fn(async (body: Record<string, unknown>) => {
      const response = await PATCH(patch(body), context);
      const result = await response.json();
      if (!response.ok) throw new HttpError(result.error, response.status);
      return result;
    });
    const queue = new ResumeSaveQueue(request, { read: () => "", write: (value) => { stored = value; } });
    await queue.load(async () => initial);
    db.prepare("DELETE FROM resume_modules WHERE module_key='obsolete'").run();
    await restore();
    queue.edit({ modules: { obsolete: { text: "仍需保留的旧草稿" } } });
    try {
      await expect(queue.mutate({ template: "modern" })).rejects.toMatchObject({ status: 409 });
      expect(request).toHaveBeenCalledTimes(1);
      const firstCall = request.mock.calls[0];
      if (!firstCall) throw new Error("保存请求没有记录调用参数");
      expect(firstCall[0].dataGeneration).toBe(initial.resume.dataGeneration);
      expect(stored).toContain("仍需保留的旧草稿");
      expect(db.prepare("SELECT template FROM resumes WHERE id=1").get()).toEqual({ template: "classic" });
      const revision = initial.modules.find((module: { key: string }) => module.key === "obsolete").revision;
      expect((await PATCH(patch({ modules: { obsolete: { text: "旧草稿" } }, moduleRevisions: { obsolete: revision } }), context)).status).toBe(409);
    } finally {
      queue.disposeAutoWork();
    }
  });
});
