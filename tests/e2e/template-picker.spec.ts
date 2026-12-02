import { expect, test } from "@playwright/test";
import { mockApi } from "./synthetic-api";

test("模板选择弹窗可打开、过滤并回写选中模板", async ({ page }) => {
  await mockApi(page);
  await page.goto("/resumes/9001");

  const trigger = page.getByRole("button", { name: /^模板 / });
  await expect(trigger).toContainText("经典单栏");
  await trigger.click();

  const dialog = page.getByRole("dialog", { name: "选择简历模板" });
  await expect(dialog).toBeVisible();

  const classicCard = dialog.getByRole("button", { name: /经典单栏/ });
  await expect(classicCard.getByRole("img", { name: "单栏简历预览" })).toBeVisible();

  // 关键词过滤
  const search = dialog.getByPlaceholder(/搜索模板名称/);
  await search.fill("学术");
  await expect(classicCard).toHaveCount(0);
  await search.fill("zzz-绝不匹配-zzz");
  await expect(dialog.getByText("未找到匹配的模板")).toBeVisible();

  // 分类过滤：经典单栏属于「通用经典」，不该出现在「技术研发」下
  await dialog.getByRole("button", { name: "清空" }).click();
  await dialog.getByRole("button", { name: /技术研发/ }).click();
  await expect(classicCard).toHaveCount(0);

  // 选中另一个模板：底栏摘要与触发按钮都要跟着变
  await dialog.getByRole("button", { name: /全部模板/ }).click();
  await dialog.getByRole("button", { name: /极客工程师/ }).click();
  await expect(dialog.getByRole("status", { name: "当前应用模板" })).toHaveText("极客工程师");

  await dialog.getByRole("button", { name: "完成" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toContainText("极客工程师");
});

test("Escape 与关闭按钮都能关掉模板弹窗", async ({ page }) => {
  await mockApi(page);
  await page.goto("/resumes/9001");

  const trigger = page.getByRole("button", { name: /^模板 / });
  const dialog = page.getByRole("dialog", { name: "选择简历模板" });

  await trigger.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await trigger.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toHaveCount(0);
});
