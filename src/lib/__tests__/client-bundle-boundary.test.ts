import fs from "node:fs";
import path from "node:path";
import { isBuiltin } from "node:module";
import { describe, expect, it } from "vitest";
import ts from "typescript";

/** 从客户端入口沿运行时导入和再导出检查服务端边界，类型引用不进入浏览器包。 */
const SRC_DIR = path.join(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (/\.tsx?$/u.test(entry.name)) found.push(full);
  }
  return found;
}

/** 模块说明符列表，跳过 `import type` 与纯类型具名导入 */
function valueImports(source: ts.SourceFile): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      if (!clause || (!clause.isTypeOnly && (clause.name || (named &&
        (ts.isNamespaceImport(named) || named.elements.some(item => !item.isTypeOnly)))))) {
        specs.push(node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      if (!clause || ts.isNamespaceExport(clause) || clause.elements.some(item => !item.isTypeOnly)) {
        specs.push(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

type Graph = {
  imports: Map<string, string[]>;
  resolve: (from: string, specifier: string) => string | null;
};

/** 从入口出发找第一条抵达 Node 内建的引用链；没有则返回 null */
function nodeBuiltinTrail(entry: string, graph: Graph): string[] | null {
  const seen = new Set<string>();
  const stack: { file: string; trail: string[] }[] = [{ file: entry, trail: [entry] }];
  while (stack.length > 0) {
    const { file, trail } = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of graph.imports.get(file) ?? []) {
      if (isBuiltin(specifier)) return [...trail, specifier];
      const next = graph.resolve(file, specifier);
      if (next) stack.push({ file: next, trail: [...trail, next] });
    }
  }
  return null;
}

const config = ts.readConfigFile(path.join(process.cwd(), "tsconfig.json"), ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
const moduleCache = ts.createModuleResolutionCache(process.cwd(), file => file, options);

function resolveModule(from: string, specifier: string): string | null {
  if (!specifier.startsWith("@/") && !specifier.startsWith(".")) return null;
  const resolved = ts.resolveModuleName(specifier, from, options, ts.sys, moduleCache).resolvedModule;
  return resolved && !resolved.resolvedFileName.endsWith(".d.ts") ? path.normalize(resolved.resolvedFileName) : null;
}

function format(trail: string[]): string {
  return trail
    .map((item) => (isBuiltin(item) ? item : path.relative(process.cwd(), item).replaceAll("\\", "/")))
    .join(" -> ");
}

describe("客户端包的服务端边界", () => {
  const files = sourceFiles(SRC_DIR).filter(file => !/[\\/]__tests__[\\/]|\.test\.tsx?$/u.test(file));
  const trees = new Map(files.map(file => [file, ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)]));
  const graph: Graph = {
    imports: new Map(files.map((file) => [file, valueImports(trees.get(file)!)])),
    resolve: resolveModule,
  };
  const clientEntries = files.filter(file => {
    for (const statement of trees.get(file)!.statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
      if (statement.expression.text === "use client") return true;
    }
    return false;
  });

  it("检查器能发现传递引用（守卫自身有效）", () => {
    const probe: Graph = {
      imports: new Map([
        ["entry.tsx", ["@/lib/pure"]],
        ["pure.ts", ["@/lib/db"]],
        ["db.ts", ["node:sqlite"]],
      ]),
      resolve: (from, specifier) => {
        const table: Record<string, Record<string, string>> = {
          "entry.tsx": { "@/lib/pure": "pure.ts" },
          "pure.ts": { "@/lib/db": "db.ts" },
        };
        return table[from]?.[specifier] ?? null;
      },
    };
    expect(nodeBuiltinTrail("entry.tsx", probe)).toEqual(["entry.tsx", "pure.ts", "db.ts", "node:sqlite"]);
  });

  it.each([
    ['import "node:fs";', ["node:fs"]],
    ['import fs, { type PathLike } from "fs";', ["fs"]],
    ['import type { DatabaseSync } from "node:sqlite";', []],
    ['import { type PathLike } from "node:fs";', []],
    ['export { readFileSync, type PathLike } from "node:fs";', ["node:fs"]],
    ['export * from "./server";', ["./server"]],
    ['export type { DatabaseSync } from "node:sqlite";', []],
    ['const fs = import("node:fs");', ["node:fs"]],
    ['type Fs = typeof import("node:fs");', []],
  ])("区分运行时引用与类型：%s", (source, expected) => {
    const tree = ts.createSourceFile("probe.ts", source, ts.ScriptTarget.Latest, true);
    expect(valueImports(tree)).toEqual(expected);
  });

  it("没有客户端组件能传递地引用到 Node 内建模块", () => {
    const leaks = clientEntries
      .map((entry) => nodeBuiltinTrail(entry, graph))
      .filter((trail): trail is string[] => trail !== null)
      .map(format);
    expect(leaks).toEqual([]);
  });

  it("客户端入口自身不被当成纯类型模块跳过（入口集合非空）", () => {
    expect(clientEntries.length).toBeGreaterThan(0);
  });

  it("客户端请求必须经过 apiFetch，包含 JSON、SSE 和文件上传下载", () => {
    const seen = new Set<string>();
    const stack = [...clientEntries];
    const directFetches: string[] = [];
    while (stack.length) {
      const file = stack.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      if (file !== path.join(SRC_DIR, "lib", "api-fetch.ts")) {
        const tree = trees.get(file)!;
        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node) && ((ts.isIdentifier(node.expression) && node.expression.text === "fetch")
            || (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
              && ["window", "globalThis"].includes(node.expression.expression.text) && node.expression.name.text === "fetch"))) {
            directFetches.push(path.relative(SRC_DIR, file));
          }
          ts.forEachChild(node, visit);
        };
        visit(tree);
      }
      for (const specifier of graph.imports.get(file) ?? []) {
        const next = graph.resolve(file, specifier);
        if (next) stack.push(next);
      }
    }
    expect(directFetches).toEqual([]);
    expect(seen.has(path.join(SRC_DIR, "lib", "api-fetch.ts"))).toBe(true);
  });
});
