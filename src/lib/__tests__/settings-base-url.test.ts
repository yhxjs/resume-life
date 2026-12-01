import { describe, expect, it } from "vitest";

import { buildChatUrl, buildModelsUrl, normalizeBaseUrl } from "../llm-adapter";
import { describePrivateBaseUrl, parseHttpBaseUrl } from "../settings-request";

const warn = (url: string) => describePrivateBaseUrl(new URL(url));

describe("模型请求端点", () => {
  const query = "?api-version=2024-10-21&route=a%2Fb&route=/responses/";
  const base = `https://gateway.example/tenant%2Fa/v1/chat/completions//${query}#settings`;

  it.each([
    ["openai_chat", "chat/completions"],
    ["openai_responses", "responses"],
    ["anthropic_messages", "messages"],
  ] as const)("%s 在原查询参数前替换路径端点", (format, endpoint) => {
    expect(buildChatUrl(base, format)).toBe(`https://gateway.example/tenant%2Fa/v1/${endpoint}${query}`);
  });

  it("模型列表保留原查询参数并移除片段", () => {
    expect(buildModelsUrl(base)).toBe(`https://gateway.example/tenant%2Fa/v1/models${query}`);
    expect(buildModelsUrl("https://gateway.example#section")).toBe("https://gateway.example/models");
  });

  it("继续接受仅有域名的地址和直接粘贴的端点", () => {
    expect(normalizeBaseUrl(" https://gateway.example/ ")).toBe("https://gateway.example");
    expect(buildChatUrl("https://gateway.example/v1/responses/", "openai_chat")).toBe("https://gateway.example/v1/chat/completions");
  });
});

describe("Base URL 内网提示", () => {
  it.each([
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://10.0.0.5/v1",
    "http://172.16.3.9/v1",
    "http://172.31.255.1/v1",
    "http://192.168.1.20:1234/v1",
    "http://169.254.10.10/v1",
    "http://0.0.0.0:8080/v1",
    "http://[::1]:8080/v1",
    "http://[fd00::1]/v1",
    "http://ollama.local/v1",
    "http://gateway.internal/v1",
  ])("指向本机/内网时给出提示：%s", (url) => {
    expect(warn(url)).toContain("本机或内网");
  });

  it.each([
    "https://api.openai.com/v1",
    "https://api.deepseek.com/v1",
    "https://llm.example.com/v1",
    // 边界：172.32 已在 172.16/12 之外；169.253 不是链路本地
    "http://172.32.0.1/v1",
    "http://169.253.0.1/v1",
    "http://11.0.0.1/v1",
  ])("公网地址不提示：%s", (url) => {
    expect(warn(url)).toBeNull();
  });

  it("协议不是 http(s) 时仍被拒绝", () => {
    expect(() => parseHttpBaseUrl("ftp://example.com")).toThrow("HTTP 或 HTTPS");
    expect(() => parseHttpBaseUrl("file:///etc/passwd")).toThrow("HTTP 或 HTTPS");
  });
});
