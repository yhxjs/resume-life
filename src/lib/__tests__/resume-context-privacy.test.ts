import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = {
  basic: { name: "NAME_PRIVATE", phone: "PHONE_PRIVATE", email: "EMAIL_PRIVATE", location: "EXACT_ADDRESS_PRIVATE", links: "LINK_PRIVATE" },
};
let directory: string;
let db: DatabaseSync;

beforeEach(async () => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-context-privacy-"));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("../db")).getDb();
  db.prepare("INSERT INTO resumes (id, title, created_at, updated_at) VALUES (1, '求职资料', '', '')").run();
  const insert = db.prepare("INSERT INTO resume_modules (resume_id, module_key, type, label, sort, content, updated_at) VALUES (1, ?, ?, ?, ?, ?, '')");
  insert.run("basic", "basic", "基本信息", 0, JSON.stringify(fixture.basic));
  insert.run("extra-basic", "basic", "其他联系信息", 1, JSON.stringify(fixture.basic));
  insert.run("skills", "skills", "技能", 2, JSON.stringify({ items: ["TypeScript", "性能优化"] }));
});

afterEach(() => {
  db?.close();
  vi.unstubAllEnvs();
  const target = path.resolve(directory);
  if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith("resume-context-privacy-")) throw new Error("Unsafe cleanup path");
  fs.rmSync(target, { recursive: true, force: true });
});

it("草稿和发布版本的模型上下文保留技能并省略全部身份与联系字段", async () => {
  const { loadResumeContext } = await import("../resumes");
  const version = (await import("../resume-versions")).publishResumeVersion(1, { name: "投递版" });
  for (const prompt of [loadResumeContext(1), loadResumeContext(1, version.id)]) {
    expect(prompt).toContain("TypeScript");
    for (const marker of Object.values(fixture.basic)) expect(prompt).not.toContain(marker);
  }
});

it("职业投影保留工作、项目和自定义条目的结构化子项，排除未知身份字段", async () => {
  const { formatResumeContext } = await import("../resumes");
  const context = formatResumeContext([
    { type: "work", label: "工作经历", content: [{ company: "职业公司", title: "软件工程师",
      description: "优化响应性能", subItems: [{ label: "所属部门", value: "CAREER_DEPARTMENT" }], email: "PRIVATE_EXTRA_EMAIL" }] },
    { type: "projects", label: "项目经历", content: [{ name: "职业项目", role: "负责工程化",
      subItems: [{ label: "技术栈", value: "CAREER_TECH_STACK" }] }] },
    { type: "custom", label: "职业补充", content: [{ title: "认证与成果",
      subItems: [{ label: "成果", value: "CAREER_ACHIEVEMENT" }] }] },
  ]);
  for (const marker of ["CAREER_DEPARTMENT", "CAREER_TECH_STACK", "CAREER_ACHIEVEMENT"]) expect(context).toContain(marker);
  expect(context).not.toContain("PRIVATE_EXTRA_EMAIL");
});
