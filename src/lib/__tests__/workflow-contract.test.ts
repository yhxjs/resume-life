import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import ts from "typescript";

type Permissions = string | Record<string, string>;
type WorkflowJob = {
  if?: string;
  permissions?: Permissions;
  uses?: string;
  steps?: { uses?: string }[];
};
type Workflow = { permissions?: Permissions; jobs: Record<string, WorkflowJob> };

const { load } = createRequire(import.meta.url)("js-yaml") as { load(source: string): Workflow };
const directory = path.join(process.cwd(), ".github", "workflows");
const workflows = fs.readdirSync(directory).filter(file => /\.ya?ml$/u.test(file))
  .map(file => ({ file, workflow: load(fs.readFileSync(path.join(directory, file), "utf8")) }));

function canAttest(permissions: Permissions | undefined): boolean {
  return permissions === "write-all" || (typeof permissions === "object"
    && (permissions["id-token"] === "write" || permissions.attestations === "write"));
}

function requiresPush(condition: string): boolean {
  const expression = condition.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/gu, "").trim();
  const tree = ts.createSourceFile("condition.ts", expression, ts.ScriptTarget.Latest, true);
  const statement = tree.statements[0];
  if (tree.statements.length !== 1 || !statement || !ts.isExpressionStatement(statement)) return false;
  const unwrap = (node: ts.Expression): ts.Expression => ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
  const isEvent = (node: ts.Expression) => ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
    && node.expression.text === "github" && node.name.text === "event_name";
  const isPush = (node: ts.Expression) => ts.isStringLiteral(node) && node.text === "push";
  const restricted = (input: ts.Expression): boolean => {
    const node = unwrap(input);
    if (!ts.isBinaryExpression(node)) return false;
    const left = unwrap(node.left), right = unwrap(node.right);
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.AmpersandAmpersandToken: return restricted(left) || restricted(right);
      case ts.SyntaxKind.BarBarToken: return restricted(left) && restricted(right);
      case ts.SyntaxKind.EqualsEqualsToken: return (isEvent(left) && isPush(right)) || (isPush(left) && isEvent(right));
      default: return false;
    }
  };
  return restricted(statement.expression);
}

describe("GitHub Actions 安全边界", () => {
  it.each([
    ["github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')", true],
    ['${{ ("push" == github.event_name) }}', true],
    ["github.event_name == 'push' || github.event_name == 'pull_request'", false],
    ["(github.event_name == 'push' && success()) || (success() && 'push' == github.event_name)", true],
    ["!(github.event_name == 'push')", false],
    ["success()", false],
  ])("写权限的事件限制：%s", (condition, expected) => {
    expect(requiresPush(condition)).toBe(expected);
  });

  it("工作流包含可检查的任务", () => {
    expect(workflows.length).toBeGreaterThan(0);
    for (const { file, workflow } of workflows) expect(Object.keys(workflow.jobs).length, file).toBeGreaterThan(0);
  });

  it("外部 action 和可复用工作流固定不可变版本", () => {
    for (const { file, workflow } of workflows) {
      for (const job of Object.values(workflow.jobs)) {
        for (const reference of [job.uses, ...(job.steps ?? []).map(step => step.uses)]) {
          if (!reference || reference.startsWith("./")) continue;
          const pinned = reference.startsWith("docker://")
            ? /^docker:\/\/.+@sha256:[0-9a-f]{64}$/u
            : /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u;
          expect(reference, file).toMatch(pinned);
        }
      }
    }
  });

  it("证明写权限仅授予明确限定 push 的任务", () => {
    for (const { file, workflow } of workflows) {
      expect(canAttest(workflow.permissions), file).toBe(false);
      for (const [name, job] of Object.entries(workflow.jobs)) {
        const attests = job.steps?.some(step => step.uses?.startsWith("actions/attest-build-provenance@"));
        if (!canAttest(job.permissions) && !attests) continue;
        expect(requiresPush(job.if ?? ""), `${file}: ${name}`).toBe(true);
        if (attests) expect(job.permissions, `${file}: ${name}`).toMatchObject({ "id-token": "write", attestations: "write" });
      }
    }
  });
});
