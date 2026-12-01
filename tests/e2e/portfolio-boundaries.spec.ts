import fs from "node:fs/promises";
import JSZip from "jszip";
import { expect, test } from "@playwright/test";

test("真实动态简历：简历内容、同源生成器、动效预览与 ZIP 下载", async ({ page, request }) => {
  const marker = `个人简历${Date.now()}`;
  const projectName = `作品集项目-${"长名称跨屏".repeat(12)}-${Date.now()}`;
  let projectId: number | null = null;
  let resumeId: number | null = null;
  try {
    const projectResponse = await request.post("/api/projects", { data: { name: projectName } });
    expect(projectResponse.status()).toBe(201);
    projectId = (await projectResponse.json() as { id: number }).id;
    const created = await request.post("/api/resumes", { data: { title: marker, modules: {
      basic: { name: "林知远", title: "产品设计师", email: "lin@example.com", location: "上海" },
      work: [{ id: "w1", company: "示例设计公司", title: "产品设计师", start: "2023", end: "至今", description: "负责核心产品体验设计" }],
      projects: [{ id: "p1", name: "个人知识空间", role: "产品设计", description: "完成用户研究与交互设计" }],
      summary: { text: "相信好的设计始于对人的理解。" },
    } } });
    expect(created.status()).toBe(201);
    resumeId = (await created.json() as { id: number }).id;
    await page.goto("/tools/portfolio");
    await page.getByLabel("选择简历", { exact: true }).selectOption(String(resumeId));
    await page.getByLabel("选择版本快照").selectOption("");
    await page.getByLabel("网页标题").fill(marker);
    const iframe = page.frameLocator('iframe[title="动态简历真实页面"]');
    await expect(page.getByLabel(`加入作品集：${projectName}`, { exact: true })).not.toBeChecked();
    await expect(iframe.getByRole("heading", { name: projectName, exact: true })).toHaveCount(0);
    await page.getByLabel(`加入作品集：${projectName}`, { exact: true }).check();
    await expect(iframe.getByRole("heading", { name: projectName, exact: true })).toBeVisible();
    await expect(iframe.getByRole("heading", { name: "林**", exact: true })).toBeVisible();
    await expect(iframe.getByRole("heading", { name: "示例设计公司", exact: true })).toHaveCount(1);
    await expect(iframe.getByRole("heading", { name: "个人知识空间", exact: true })).toHaveCount(1);
    await expect(iframe.getByText("查看技术细节", { exact: false })).toHaveCount(0);
    await expect(iframe.locator("canvas")).toHaveCount(1);

    for (const siteTemplate of ["focus", "chronicle", "sidebar", "flow"]) {
      await page.getByLabel("主页模板", { exact: true }).selectOption(siteTemplate);
      await expect(iframe.locator("html")).toHaveAttribute("data-template", siteTemplate);
      await expect(iframe.getByRole("heading", { name: "示例设计公司", exact: true })).toHaveCount(1);
      await expect(iframe.getByRole("heading", { name: projectName, exact: true })).toHaveCount(1);
    }

    await iframe.getByRole("link", { name: "了解我的经历" }).press("Enter");
    await expect.poll(() => iframe.locator("html").evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect(await iframe.locator("html").evaluate(() => location.href)).toBe("about:srcdoc");
    await expect(iframe.getByRole("heading", { name: "林**", exact: true })).toHaveCount(1);
    await iframe.getByRole("link", { name: "回到顶部" }).press("Enter");
    await expect.poll(() => iframe.locator("html").evaluate(() => window.scrollY)).toBe(0);
    expect(await iframe.locator("html").evaluate(() => location.href)).toBe("about:srcdoc");

    await page.getByRole("button", { name: "手机", exact: true }).click();
    await expect(page.getByTitle("动态简历真实页面")).toHaveCSS("width", "390px");
    await page.getByRole("button", { name: "全屏预览", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "真实页面预览" })).toBeVisible();
    await page.getByRole("button", { name: "退出全屏", exact: true }).click();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByLabel(`加入作品集：${projectName}`, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 900 });

    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("button", { name: "生成并下载作品集", exact: true }).click();
    const download = await downloadEvent;
    const zip = await JSZip.loadAsync(await fs.readFile((await download.path())!));
    const html = await zip.file("index.html")!.async("string");
    expect(html).toContain(marker);
    expect(html).toContain("示例设计公司");
    expect(html).toContain(projectName);
    expect(html).not.toContain("林知远");
    expect(html).not.toContain("查看技术细节");
    const previewResponse = await request.post("/api/portfolio/preview", { data: {
      resumeId, selectedProjects: [{ projectId, featured: true, order: 0 }], siteTitle: marker, themeMode: "dark", accentColor: "#b8ef67",
    } });
    expect(previewResponse.status()).toBe(200);
    const { html: previewHtml } = await previewResponse.json();
    const css = await zip.file("assets/style.css")!.async("string");
    const js = await zip.file("assets/app.js")!.async("string");
    expect(previewHtml).toBe(html.replace('<link rel="stylesheet" href="assets/style.css" />', () => `<style>${css}</style>`)
      .replace('<script src="assets/app.js"></script>', () => `<script>${js}</script>`));
  } finally {
    if (resumeId !== null) await request.delete(`/api/resumes/${resumeId}`);
    if (projectId !== null) await request.delete(`/api/projects/${projectId}`);
  }
});

test("项目删除后导出明确失败，移除失效选择后保留其余链接恢复导出", async ({ request }) => {
  const marker = `失效项目导出${Date.now()}`;
  const resumeResponse = await request.post("/api/resumes", { data: { title: marker } });
  expect(resumeResponse.status()).toBe(201);
  const resume = await resumeResponse.json() as { id: number };
  const projectIds: number[] = [];
  try {
    for (const suffix of ["删除", "保留"]) {
      const response = await request.post("/api/projects", { data: { name: `${marker}${suffix}` } });
      expect(response.status()).toBe(201);
      projectIds.push((await response.json()).id);
    }
    const duplicate = await request.post("/api/portfolio/export", { data: {
      resumeId: resume.id, selectedProjects: [{ projectId: projectIds[0] }, { projectId: projectIds[0] }],
    } });
    expect(duplicate.status()).toBe(400);
    const selectedProjects = projectIds.map((projectId) => ({ projectId, customLinks: { demoUrl: "https://example.invalid/keep" } }));
    expect((await request.delete(`/api/projects/${projectIds[0]}`)).ok()).toBe(true);
    const stale = await request.post("/api/portfolio/export", { data: { resumeId: resume.id, selectedProjects } });
    expect(stale.status()).toBe(409);
    expect((await stale.json()).error).toContain("已不存在");

    const sources = await (await request.get("/api/portfolio/sources")).json() as { projects: Array<{ id: number }> };
    const remaining = selectedProjects.filter((selection) => sources.projects.some((project) => project.id === selection.projectId));
    expect(remaining).toHaveLength(1);
    const exported = await request.post("/api/portfolio/export", { data: { resumeId: resume.id, selectedProjects: remaining } });
    expect(exported.status()).toBe(200);
    expect(exported.headers()["content-type"]).toContain("application/zip");
    const zip = await JSZip.loadAsync(await exported.body());
    const html = await zip.file("index.html")!.async("string");
    expect(html).toContain(`${marker}保留`);
    expect(html).toContain("https://example.invalid/keep");
    expect(html).not.toContain(`${marker}删除`);
  } finally {
    for (const id of projectIds) await request.delete(`/api/projects/${id}`);
    await request.delete(`/api/resumes/${resume.id}`);
  }
});
