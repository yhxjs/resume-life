import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProjectSummaryMessages, PROJECT_SUMMARY_SYSTEM_PROMPT, serializeProjectSummaryMaterial } from "../project-summary-llm";
import { checkSafeModelInput } from "../safe-llm";
import { emptySummary, isGeneratedProjectSummary } from "../summary";
import { buildProjectArchitectureEvidenceSystems, projectArchitectureEvidenceCases } from "../../../evals/project-architecture-evidence-fixture";
import { buildProjectChallengeAdmissionSystems, projectChallengeAdmissionCases } from "../../../evals/project-challenge-admission-fixture";
import { buildProjectIndependentAchievementSystems, projectIndependentAchievementCases } from "../../../evals/project-independent-achievement-fixture";
import { buildProjectSummaryFieldBoundariesSystems, projectSummaryFieldBoundariesCases } from "../../../evals/project-summary-field-boundaries-fixture";
import { buildProjectSummaryFieldRepairSystems, projectSummaryFieldRepairCases } from "../../../evals/project-summary-field-repair-fixture";
import { buildProjectSummaryChallengeStatusSystems, projectSummaryChallengeStatusCases } from "../../../evals/project-summary-challenge-status-fixture";
import { listenForFetch } from "../../../tests/support/http-server";
import { withoutEvaluationDate } from "./helpers/evaluation-system-message";
import { pairedEvaluationIds } from "./helpers/paired-evaluation-ids";

const suites = [
  { name: "project-architecture-evidence", cases: projectArchitectureEvidenceCases, systems: buildProjectArchitectureEvidenceSystems },
  { name: "project-challenge-admission", cases: projectChallengeAdmissionCases, systems: buildProjectChallengeAdmissionSystems },
  { name: "project-independent-achievement", cases: projectIndependentAchievementCases, systems: buildProjectIndependentAchievementSystems },
  { name: "project-summary-field-boundaries", cases: projectSummaryFieldBoundariesCases, systems: buildProjectSummaryFieldBoundariesSystems },
  { name: "project-summary-field-repair", cases: projectSummaryFieldRepairCases, systems: buildProjectSummaryFieldRepairSystems },
  { name: "project-summary-challenge-status", cases: projectSummaryChallengeStatusCases, systems: buildProjectSummaryChallengeStatusSystems },
] as const;

const model = "synthetic-summary-model";
const key = "synthetic-project-summary-key";
const invalidJson = "private-invalid-summary-output-never-copy";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const directories: string[] = [];
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    const active = server;
    await new Promise<void>(resolve => {
      active.close(() => resolve());
      active.closeAllConnections();
    });
    server = undefined;
  }
  for (const directory of directories.splice(0)) {
    const target = path.resolve(directory);
    if (path.dirname(target) !== path.resolve(os.tmpdir()) || !/^resume-life-(?:summary-pair-test-|prompt-eval-)/u.test(path.basename(target))) {
      throw new Error("Unexpected evaluation directory");
    }
    fs.rmSync(target, { recursive: true, force: true });
  }
});

async function run(suite: string, mode: "snapshot" | "valid" | "invalid-fields" | "invalid-json", sample?: string) {
  const requests: { model: string; max_tokens: number; stream: boolean; messages: ReturnType<typeof checkSafeModelInput> }[] = [];
  const content = mode === "invalid-json" ? invalidJson : JSON.stringify(mode === "invalid-fields"
    ? { techStack: "", brief: "模拟简历摘要", achievements: [] }
    : { ...emptySummary(), brief: "模拟完整项目档案" });
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await listenForFetch(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Synthetic service unavailable");
  const source = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-summary-pair-test-"));
  directories.push(source);
  fs.writeFileSync(path.join(source, "sentinel.txt"), "unchanged");
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("PROMPT_EVAL_")) delete env[name];
  const args = [path.resolve("scripts/eval-prompts.mjs"), `--suite=${suite}`];
  if (mode !== "snapshot") args.push("--live");
  if (sample) args.push(`--sample=${sample}`);
  const { error, transcript } = await new Promise<{ error: ExecFileException | null; transcript: string }>(resolve => {
    execFile(process.execPath, args, {
      windowsHide: true, timeout: 20_000, env: {
        ...env, RESUME_LIFE_DATA_DIR: source, PROMPT_EVAL_LIVE: "1", PROMPT_EVAL_SUITE: "project",
        PROMPT_EVAL_BASE_URL: `http://127.0.0.1:${address.port}/v1`, PROMPT_EVAL_API_KEY: key,
        PROMPT_EVAL_MODEL: model, PROMPT_EVAL_API_FORMAT: "openai_chat",
        ...(mode === "snapshot" ? {} : { PROMPT_EVAL_TIMEOUT_MS: "300000" }),
      },
    }, (error, stdout, stderr) => resolve({ error, transcript: stdout + stderr }));
  });
  const output = transcript.match(/(?:提示词快照（零模型调用）|真实模型评估)：([^\r\n]+)/u)?.[1]?.trim();
  if (output) directories.push(output);
  expect(transcript).not.toContain(key);
  const code = error ? error.code : 0;
  if (typeof code !== "number") throw error;
  if (!output) throw new Error(`Evaluation produced no output directory: ${transcript}`);
  expect(fs.readdirSync(source)).toEqual(["sentinel.txt"]);
  expect(fs.readFileSync(path.join(source, "sentinel.txt"), "utf8")).toBe("unchanged");
  const read = (id: string) => JSON.parse(fs.readFileSync(path.join(output, id.replaceAll("/", "-") + ".json"), "utf8"));
  return { code, transcript, output, requests, read, summary: read("summary") };
}

describe.each(suites)("$name 完整档案配对评测", suite => {
  it.each(["snapshot", "valid"] as const)("%s 保留每份输入、对应提示和逐项审阅准则", async mode => {
    const { code, transcript, output, requests, read, summary } = await run(suite.name, mode);
    const ids = pairedEvaluationIds(suite.cases);
    expect(code, transcript).toBe(0);
    expect(summary).toMatchObject({
      suite: suite.name, expectedSamples: ids.length, recordedSamples: ids.length, status: "completed",
      maxOutputTokens: 8192, timeoutMs: mode === "snapshot" ? 60000 : 300000,
    });
    expect(summary.results.map((entry: { id: string }) => entry.id)).toEqual(ids);
    expect(requests).toHaveLength(mode === "snapshot" ? 0 : ids.length);
    const systems = suite.systems(PROJECT_SUMMARY_SYSTEM_PROMPT);
    for (const sample of suite.cases) {
      const materials = [{ title: "合成项目记录", content: sample.source }];
      const input = {
        projectName: sample.projectName, materials, materialText: materials.map(serializeProjectSummaryMaterial).join(""),
        archive: emptySummary(), mode: "full" as const,
      };
      for (const arm of ["baseline", "candidate"] as const) {
        const record = read(`${sample.id}/full/${arm}`);
        expect(record.input).toEqual(input);
        expect(record.inputHash).toBe(hash(input));
        const expected = checkSafeModelInput(systems[arm], buildProjectSummaryMessages(input));
        expect(withoutEvaluationDate(record.assembledMessages[0])).toEqual(withoutEvaluationDate(expected[0] as { role: string; content: string }));
        expect(record.assembledMessages.slice(1)).toEqual(expected.slice(1));
        expect(record.promptHash).toBe(hash(record.assembledMessages));
        expect(record.rubric).toEqual(sample.rubric);
        expect(record.semanticReviewItems.map((item: { verdict: string }) => item.verdict)).toEqual(sample.rubric.map(() => "pending"));
        if (mode === "snapshot") expect(record).toMatchObject({ raw: null, observedRequests: [], protocol: "not-run" });
        else {
          expect(record.protocol).toBe("pass");
          expect(isGeneratedProjectSummary(JSON.parse(record.raw))).toBe(true);
          expect(record.observedRequests).toMatchObject([{ stream: true, phase: "ended", outcome: "complete" }]);
        }
      }
    }
    for (const [index, request] of requests.entries()) {
      expect(request).toMatchObject({ model, max_tokens: 8192, stream: true, messages: read(ids[index]!).assembledMessages });
    }
    if (mode === "snapshot") expect(fs.existsSync(path.join(output, "data"))).toBe(false);
  }, 25_000);
});

describe("完整档案评测的失败记录", () => {
  const suite = suites[0];
  const selected = pairedEvaluationIds(suite.cases)[0]!;

  it("只运行选定样本，输出为简历字段时保留原文供核对", async () => {
    const result = await run(suite.name, "invalid-fields", selected);
    expect(result.code).toBe(1);
    expect(result.requests).toHaveLength(1);
    expect(result.summary).toMatchObject({ suite: suite.name, expectedSamples: 1, recordedSamples: 1, status: "failed" });
    const record = result.read(selected);
    expect(record).toMatchObject({ protocol: "fail", failureStage: "validation", callDeadlineExceeded: false });
    expect(JSON.parse(record.raw)).toEqual({ techStack: "", brief: "模拟简历摘要", achievements: [] });
  }, 25_000);

  it("无效 JSON 重试耗尽后记录各次请求，诊断中屏蔽正文", async () => {
    const result = await run(suite.name, "invalid-json", selected);
    expect(result.code).toBe(1);
    expect(result.requests).toHaveLength(3);
    expect(result.summary).toMatchObject({ expectedSamples: 1, recordedSamples: 1, status: "failed",
      protocolCounts: { error: 1, pass: 0, fail: 0, "not-run": 0 } });
    const record = result.read(selected);
    expect(record).toMatchObject({ raw: null, protocol: "error", failureStage: "call", callDeadlineExceeded: false });
    expect(record.observedRequests.map((request: { attempt: number; outcome: string }) => [request.attempt, request.outcome]))
      .toEqual([[0, "complete"], [1, "complete"], [2, "complete"]]);
    expect(JSON.stringify(record) + result.transcript).not.toContain(invalidJson);
  }, 25_000);
});
