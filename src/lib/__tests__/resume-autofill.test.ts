import { expect, it } from "vitest";
import { resumeAutofillGroups } from "../resume-autofill";
import { jobSourceUrl } from "../job-source-url";
import type { ModuleData } from "../modules";

it("条目保持独立并兼容旧正文，富文本和列表转换后保留换行", () => {
  const modules: ModuleData[] = [
    { key: "basic", type: "basic", label: "基本信息", sort: 0, content: { name: " 示例 ", avatar: "/api/uploads/photo.png" } },
    { key: "work", type: "work", label: "工作", sort: 1, content: [{ company: "甲公司", description: "第一行\n第二行" }, { company: "乙公司", descriptionItems: ["<strong>性能优化</strong>", "修复 &amp; 验证"] }] },
    { key: "project", type: "projects", label: "项目", sort: 2, content: [{ name: "项目一", subItems: [{ id: "extra", label: "链接", value: "https://example.test" }] }] },
    { key: "education", type: "education", label: "教育", sort: 3, content: [] },
    { key: "custom", type: "custom", label: "奖项", sort: 4, content: [{ title: "竞赛", subTitle: "一等奖", description: "个人奖" }] },
    { key: "skills", type: "skills", label: "技能", sort: 5, content: { items: ["<b>TypeScript</b>", "SQL"] } },
  ];
  const groups = resumeAutofillGroups(modules);
  expect(groups.map(group => group.title)).toEqual(["基本信息", "甲公司", "乙公司", "项目一", "竞赛", "技能"]);
  expect(groups[0]?.fields).toEqual([{ key: "name", label: "姓名", value: "示例" }]);
  expect(groups[1]?.fields).toContainEqual({ key: "description", label: "描述", value: "第一行\n第二行" });
  expect(groups[2]?.fields).toContainEqual({ key: "description", label: "描述", value: "性能优化\n修复 & 验证" });
  expect(groups[3]?.fields).toContainEqual({ id: "extra:extra", key: "extra", label: "链接", value: "https://example.test" });
  expect(groups[4]?.fields).toContainEqual({ key: "subtitle", label: "副标题", value: "一等奖" });
  expect(groups[5]?.fields).toEqual([{ key: "skills", label: "技能", value: "TypeScript\nSQL" }]);
});

it("去重地址保留查询和 hash 中的职位编号", () => {
  expect(jobSourceUrl("https://jobs.example.test/careers?job=12&utm_medium=email#/job/34")).toBe("https://jobs.example.test/careers?job=12#/job/34");
  expect(jobSourceUrl("https://jobs.example.test/job/12?fbclid=track#description")).toBe("https://jobs.example.test/job/12");
  expect(jobSourceUrl("https://jobs.example.test/job/13")).not.toBe(jobSourceUrl("https://jobs.example.test/job/12"));
});

it.each([
  ["abc%20def", "abc+def"],
  ["abc~def", "abc%7Edef"],
  ["abc%2bdef", "abc%2Bdef"],
  ["%e5%bc%80%e5%8f%91", "%E5%BC%80%E5%8F%91"],
])("跟踪参数不改变职位查询值 %s 的去重结果", (encoded, canonical) => {
  const source = `https://jobs.example.test/careers?job=${encoded}&filter=one&filter=two#/job/34`;
  const tracked = source.replace("#/job/34", "&utm_source=mail&GCLID=track#/job/34");
  const expected = `https://jobs.example.test/careers?job=${canonical}&filter=one&filter=two#/job/34`;
  expect(jobSourceUrl(source)).toBe(expected);
  expect(jobSourceUrl(tracked)).toBe(expected);
  expect(jobSourceUrl(expected)).toBe(expected);
});

it("查询中的字面加号与空格保留不同的职位标识", () => {
  expect(jobSourceUrl("https://jobs.example.test/job?id=abc%2Bdef"))
    .not.toBe(jobSourceUrl("https://jobs.example.test/job?id=abc%20def"));
});
