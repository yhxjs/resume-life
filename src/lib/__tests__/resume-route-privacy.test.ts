import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const boundary = vi.hoisted(() => ({ chat: vi.fn(), basic: {
  name: "NAME_PRIVATE", phone: "PHONE_PRIVATE", email: "EMAIL_PRIVATE", location: "LOCATION_PRIVATE", links: "LINK_PRIVATE",
} }));
vi.mock("../llm", async (importOriginal) => ({ ...await importOriginal<typeof import("../llm")>(), chat: boundary.chat }));
let directory: string;
let db: DatabaseSync;
let versionId: number;

beforeEach(async () => {
  vi.resetModules();
  boundary.chat.mockReset().mockRejectedValue(new Error("模拟模型边界停止"));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-route-privacy-"));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("../db")).getDb();
  db.prepare("INSERT INTO resumes (id, title, created_at, updated_at) VALUES (1, 'NAME_PRIVATE 的简历', '', '')").run();
  const insert = db.prepare("INSERT INTO resume_modules (resume_id, module_key, type, label, sort, content, updated_at) VALUES (1, ?, ?, ?, ?, ?, '')");
  insert.run("basic", "basic", "基本信息", 0, JSON.stringify(boundary.basic));
  insert.run("skills", "skills", "技能", 1, JSON.stringify({ items: ["TypeScript"] }));
  versionId = (await import("../resume-versions")).publishResumeVersion(1, { name: "投递版" }).id;
});

afterEach(() => {
  db?.close();
  vi.unstubAllEnvs();
  const target = path.resolve(directory);
  if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith("resume-route-privacy-")) throw new Error("Unsafe cleanup path");
  fs.rmSync(target, { recursive: true, force: true });
});

it.each(["diagnose", "defense"])("%s 不将保存简历中的身份联系方式送到模型", async (route) => {
  const req = new Request("http://localhost/mock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jd: "TypeScript", resumeId: 1, resume_version_id: versionId }),
  });
  const response = route === "diagnose"
    ? await (await import("../../app/api/resumes/[id]/diagnose/route")).POST(req, { params: Promise.resolve({ id: "1" }) })
    : await (await import("../../app/api/tools/resume-defenses/route")).POST(req);
  expect(response.status).toBe(502);
  expect(boundary.chat).toHaveBeenCalledOnce();
  const prompt = JSON.stringify(boundary.chat.mock.calls[0]?.[1]);
  expect(prompt).toContain("TypeScript");
  for (const marker of Object.values(boundary.basic)) expect(prompt).not.toContain(marker);
});

it("用户明确提交的待评估原文保留", async () => {
  const { POST: defense } = await import("../../app/api/tools/resume-defenses/route");
  await defense(new Request("http://localhost/mock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ resumeContent: "用户明确提交的内容 TypeScript" }),
  }));
  expect(JSON.stringify(boundary.chat.mock.calls[0]?.[1])).toContain("用户明确提交的内容 TypeScript");
});
