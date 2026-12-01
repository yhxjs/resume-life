import { withRouteErrorHandling } from "@/lib/api-route";
import { parseApiJson } from "@/lib/api-request";
import { NextResponse } from "next/server";
import {
  SETTINGS_FIELDS,
  API_KEY_MASK_PREFIX,
  maskApiKey,
  readSettings,
  resolveIncomingApiKey,
  writeSettings,
  type SettingsPayload,
} from "@/lib/settings";
import { parseMaxOutputTokens, UNREADABLE_CREDENTIAL_CODE, VALID_API_FORMATS, VALID_OCR_MODES, type ApiFormat, type CredentialField, type OcrMode } from "@/lib/settings-constants";
import { assertModelKeyForTarget, assertTrustedSettingsRequest, describePrivateBaseUrl, parseHttpBaseUrl } from "@/lib/settings-request";
import { normalizeProxyConfig, maskProxyPassword, PROXY_PASSWORD_MASK_PREFIX, proxyFormPassword, resolveFormProxyConfig } from "@/lib/proxy-config";
import { SettingsSecretError, UnreadableCredentialError } from "@/lib/secret-store";
import { logServerError, requestIdFrom } from "@/lib/server-errors";

async function handleGet(req: Request) {
  const unreadableFields: CredentialField[] = [];
  const saved = new URL(req.url).searchParams.get("recover") === "1"
    ? readSettings({}, unreadableFields)
    : readSettings();
  // 代理 URL 不回显 userinfo，凭证只通过独立密码字段存储。
  const publicProxy = normalizeProxyConfig({
    enabled: false,
    url: saved.proxy_url ?? "",
    username: saved.proxy_username ?? "",
    password: saved.proxy_password ?? "",
  });
  // api_key 只回脱敏占位符，完整密钥不出服务端
  return NextResponse.json({
    ...saved,
    api_key: unreadableFields.includes("api_key") ? API_KEY_MASK_PREFIX : maskApiKey(saved.api_key),
    proxy_url: publicProxy.url,
    proxy_username: publicProxy.username,
    proxy_password: unreadableFields.includes("proxy_password") ? PROXY_PASSWORD_MASK_PREFIX : maskProxyPassword(publicProxy.password),
    ...(unreadableFields.length ? { unreadableFields } : {}),
  });
}

async function handlePut(req: Request) {
  try { assertTrustedSettingsRequest(req); }
  catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "设置请求无效" }, { status: 400 });
  }
  const parsedBody = await parseApiJson<unknown>(req);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data as unknown;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "请求体无效" }, { status: 400 });
  }
  const o = body as Record<string, unknown>;
  if (Object.hasOwn(o, "api_format") && (typeof o.api_format !== "string" || !VALID_API_FORMATS.has(o.api_format.trim() as ApiFormat))) {
    return NextResponse.json({ error: "api_format 必须是受支持的协议字符串" }, { status: 400 });
  }
  if (Object.hasOwn(o, "ocr_mode") && (typeof o.ocr_mode !== "string" || !VALID_OCR_MODES.has(o.ocr_mode.trim() as OcrMode))) {
    return NextResponse.json({ error: "ocr_mode 必须是受支持的 OCR 模式字符串" }, { status: 400 });
  }
  const parsedMaxOutputTokens = Object.hasOwn(o, "max_output_tokens")
    ? parseMaxOutputTokens(o.max_output_tokens)
    : undefined;
  if (Object.hasOwn(o, "max_output_tokens")) {
    if (parsedMaxOutputTokens === null) {
      return NextResponse.json({ error: "最大输出 token 限制必须为正整数" }, { status: 400 });
    }
  }
  const proxyPassword = proxyFormPassword(
    typeof o.proxy_url === "string" ? o.proxy_url : undefined,
    typeof o.proxy_password === "string" ? o.proxy_password : undefined,
  );
  const saved = readSettings({
    api_key: typeof o.api_key === "string" ? o.api_key.trim() : undefined,
    proxy_password: proxyPassword,
  });
  const values = {} as SettingsPayload;
  for (const f of SETTINGS_FIELDS) {
    const isProxyField = f === "proxy_url" || f === "proxy_username" || f === "proxy_password";
    const input = o[f];
    if (f === "max_output_tokens") {
      values[f] = parsedMaxOutputTokens !== undefined
        ? String(parsedMaxOutputTokens)
        : (saved[f] ?? "8192");
    } else if (typeof input === "string") {
      values[f] = f === "proxy_username" || f === "proxy_password" ? input : input.trim();
    } else {
      values[f] = isProxyField ? (saved[f] ?? "") : "";
    }
  }
  if (Object.hasOwn(o, "proxy_enabled") && typeof o.proxy_enabled !== "boolean") {
    return NextResponse.json({ error: "proxy_enabled 必须是布尔值" }, { status: 400 });
  }
  values.proxy_enabled = typeof o.proxy_enabled === "boolean" ? o.proxy_enabled : Boolean(saved.proxy_enabled);
  let incomingBaseUrl: URL;
  try {
    incomingBaseUrl = parseHttpBaseUrl(values.base_url);
    assertModelKeyForTarget(values.base_url, saved.base_url, values.api_key);
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Base URL 必须是有效的 HTTP 或 HTTPS 地址",
    }, { status: 400 });
  }
  values.api_key = resolveIncomingApiKey(values.api_key, saved.api_key);
  try {
    const normalized = resolveFormProxyConfig({
      enabled: values.proxy_enabled,
      url: values.proxy_url,
      username: values.proxy_username,
      password: proxyPassword,
    }, saved);
    values.proxy_url = normalized.url;
    values.proxy_username = normalized.username;
    values.proxy_password = normalized.password;
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : "代理配置无效",
    }, { status: 400 });
  }
  writeSettings(values);
  const updated = readSettings();
  return NextResponse.json({
    ...updated,
    api_key: maskApiKey(updated.api_key),
    proxy_password: maskProxyPassword(updated.proxy_password ?? ""),
    baseUrlWarning: describePrivateBaseUrl(incomingBaseUrl),
  });
}

async function handleSettingsRequest(req: Request, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (!(error instanceof SettingsSecretError)) throw error;
    const requestId = logServerError(`${req.method} /api/settings`, error, { requestId: requestIdFrom(req), status: 500 });
    const code = req.method === "GET" && error instanceof UnreadableCredentialError ? UNREADABLE_CREDENTIAL_CODE : undefined;
    return NextResponse.json({ error: error.message, requestId, code }, { status: 500 });
  }
}

export const GET = withRouteErrorHandling("GET /api/settings", (req) => handleSettingsRequest(req, () => handleGet(req)));
export const PUT = withRouteErrorHandling("PUT /api/settings", (req) => handleSettingsRequest(req, () => handlePut(req)));
