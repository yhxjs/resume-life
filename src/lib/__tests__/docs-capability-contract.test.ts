import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const apiDoc = read("docs/API.md");
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

// 路径和导出方法是公开接口；函数体、局部变量和文档措辞不属于此契约。
function routes(): [string, string[]][] {
  return fs.globSync("src/app/api/**/route.ts", { cwd: root }).map(file => {
    const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const methods = new Set<string>();
    for (const node of tree.statements) {
      if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const entry of node.exportClause.elements) methods.add(entry.name.text);
      }
      if (!ts.canHaveModifiers(node) || !ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      if (ts.isFunctionDeclaration(node) && node.name) methods.add(node.name.text);
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) methods.add(declaration.name.text);
        }
      }
    }
    const routePath = "/" + path.relative("src/app", path.dirname(file)).split(path.sep).join("/");
    return [routePath, [...methods].filter(method => HTTP_METHODS.has(method)).sort()];
  });
}

describe("API 文档与公开接口一致", () => {
  it("端点表完整列出实际路径和方法，不含已删除端点", () => {
    const documented = [...apiDoc.matchAll(/\|\s*`([^`]+)`\s*\|\s*([A-Z, ]+?)\s*\|/gu)]
      .map(([, routePath, methods]) => [routePath!, methods!.split(",").map(m => m.trim()).sort()] as const);
    const actual = routes();

    expect(actual.length).toBeGreaterThan(0);
    const actualMethods = new Map(actual);
    expect(new Set(documented.map(([routePath]) => routePath))).toEqual(new Set(actualMethods.keys()));
    for (const [routePath, methods] of documented) expect(methods, routePath).toEqual(actualMethods.get(routePath));
  });

  it("两个自定义备份请求头都有说明", () => {
    expect(apiDoc).toContain("X-Resume-Life-Backup-Password");
    expect(apiDoc).toContain("X-Resume-Life-Preserve-Ai-Config");
  });
});
