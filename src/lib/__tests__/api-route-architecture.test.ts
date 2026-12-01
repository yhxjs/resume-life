import path from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const API_DIR = path.join("src", "app", "api");
let eslint: ESLint;

beforeAll(() => {
  eslint = new ESLint({
    cwd: process.cwd(),
    ruleFilter: ({ ruleId }) => ruleId === "no-restricted-syntax",
  });
});

function boundaryErrors(results: ESLint.LintResult[]) {
  for (const result of results) expect(result.fatalErrorCount, result.filePath).toBe(0);
  return results.flatMap(result => result.messages
    .filter(message => message.ruleId === "no-restricted-syntax")
    .map(message => ({ file: path.relative(process.cwd(), result.filePath), line: message.line })));
}

async function lintProbe(source: string, filePath = path.join(API_DIR, "probe", "route.ts")) {
  return boundaryErrors(await eslint.lintText(source, { filePath }));
}

describe("API 请求体与错误处理边界", () => {
  it("实际路由均使用有界解析和统一错误处理", async () => {
    const results = await eslint.lintFiles([API_DIR]);
    expect(results.length).toBeGreaterThan(0);
    expect(boundaryErrors(results)).toEqual([]);
  }, 30_000);

  it.each([
    ["直接 JSON", "return Response.json(await request.json());"],
    ["计算属性 JSON", 'return Response.json(await req["json"]());'],
    ["解构 JSON", "const { json } = req; return Response.json(await json());"],
    ["直接表单", "return Response.json(await request.formData());"],
    ["计算属性表单", 'return Response.json(await req["formData"]());'],
    ["解构表单", "const { formData } = req; return Response.json(await formData());"],
    ["直接请求流", "return Response.json(request.body?.getReader());"],
    ["计算属性请求流", 'return Response.json(req["body"]);'],
    ["解构请求流", "const { body } = _req; return Response.json(body);"],
  ])("已包裹的路由仍不能绕过有界解析：%s", async (_label, body) => {
    const source = `async function handlePost(req: Request, request: Request, _req: Request) { ${body} }
export const POST = withRouteErrorHandling('POST /api/probe', handlePost);`;
    expect(await lintProbe(source)).not.toEqual([]);
  });

  it.each(["request-limits.ts", "backup-request.ts", "streaming-multipart.ts"])("允许领域解析器 %s 读取请求流", async file => {
    expect(await lintProbe("export function readBoundedStream(request: Request) { return request.body?.getReader(); }",
      path.join("src", "lib", file))).toEqual([]);
  });

  it("允许处理上游响应和委托有界解析器", async () => {
    expect(await lintProbe(`async function handlePost(request: Request) {
  const response = await parseMultipartUpload(request); return response.body ?? response.formData();
}
export const POST = withRouteErrorHandling('POST /api/probe', handlePost);`)).toEqual([]);
  });

  it.each([
    "export async function GET() { return Response.json({}); }",
    "export const GET = async () => Response.json({});",
    "export const POST = function () { return Response.json({}); };",
  ])("拒绝未包裹的处理函数：%s", async source => {
    expect(await lintProbe(source)).not.toEqual([]);
  });

  it("允许包裹式导出和普通常量导出", async () => {
    expect(await lintProbe(`async function handleGet() { return Response.json({}); }
export const GET = withRouteErrorHandling("GET /api/x", handleGet);
export const STAGES = [1, 2, 3];`)).toEqual([]);
  });
});
