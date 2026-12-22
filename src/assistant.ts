import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { redactString } from "./redact.ts";

/**
 * 微信 AI 助手通用层（BYOK，自备密钥/网关）：
 * - 回消息/查资料总结翻译：OpenAI 兼容接口（ASSISTANT_API_URL + ASSISTANT_API_KEY + ASSISTANT_MODEL）
 * - 做图：IMAGE_API_URL + IMAGE_API_KEY（OpenAI 兼容 images/generations）
 * - 搜索：SEARCH_API_URL（GET ?q=，返回 JSON），没配就明确报错，不假装
 * - 提醒：任务队列 kind=reminder，到点 due 查询，由你的网关发出
 * - 整理文件：按扩展名归类，默认 dry-run
 * - 微信接入：webhook 进（POST /api/wechat/incoming）出（WECHAT_GATEWAY_URL），
 *   带消息去重与失败排队重试；扫码登录在你自己的网关侧完成，本仓库不存微信凭证。
 */
export interface AssistantConfig {
  apiUrl: string; apiKey: string; model: string;
  imageUrl: string; imageKey: string; searchUrl: string; gatewayUrl: string;
}
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AssistantConfig {
  return {
    apiUrl: env["ASSISTANT_API_URL"] ?? "https://api.openai.com/v1",
    apiKey: env["ASSISTANT_API_KEY"] ?? "",
    model: env["ASSISTANT_MODEL"] ?? "gpt-4o-mini",
    imageUrl: env["IMAGE_API_URL"] ?? env["ASSISTANT_API_URL"] ?? "https://api.openai.com/v1",
    imageKey: env["IMAGE_API_KEY"] ?? env["ASSISTANT_API_KEY"] ?? "",
    searchUrl: env["SEARCH_API_URL"] ?? "",
    gatewayUrl: env["WECHAT_GATEWAY_URL"] ?? "",
  };
}
type FetchFn = typeof fetch;

/**
 * 上游响应体上限：超时只 bound 时间不 bound 内存，恶意/故障上游
 * 可以在超时内灌进几百 MB 把进程撑爆。流式读、超限即取消。
 * 聊天/搜索 JSON 给 2MiB，生图可能带 b64 给 16MiB，错误体只要
 * 前 64KiB 够脱敏截断展示。
 */
export const MAX_CHAT_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

async function readTextCapped(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`upstream response too large (limit ${limit} bytes)`);
  }
  if (!res.body) {
    const text = await res.text();
    if (new TextEncoder().encode(text).length > limit) {
      throw new Error(`upstream response too large (limit ${limit} bytes)`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`upstream response too large (limit ${limit} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonCapped<T>(res: Response, limit: number): Promise<T> {
  return JSON.parse(await readTextCapped(res, limit)) as T;
}

async function errorSnippet(res: Response): Promise<string> {
  try {
    return redactString((await readTextCapped(res, MAX_ERROR_RESPONSE_BYTES)).slice(0, 200));
  } catch {
    return "(error body unreadable or too large)";
  }
}

export async function chatReply(cfg: AssistantConfig, messages: { role: string; content: string }[], fetchFn: FetchFn = fetch): Promise<string> {
  if (!cfg.apiKey) throw new Error("没配 ASSISTANT_API_KEY：在 .env 里填你自己的模型密钥（BYOK）");
  const res = await fetchFn(`${cfg.apiUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, messages }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`模型接口 ${res.status}: ${await errorSnippet(res)}`);
  const data = await readJsonCapped<{ choices?: { message?: { content?: string } }[] }>(res, MAX_CHAT_RESPONSE_BYTES);
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error("模型接口没返回内容");
  return text;
}

export async function searchWeb(cfg: AssistantConfig, query: string, fetchFn: FetchFn = fetch): Promise<unknown> {
  if (!cfg.searchUrl) throw new Error("没配 SEARCH_API_URL：在 .env 里填你的搜索接口（GET ?q= 返回 JSON）");
  const res = await fetchFn(`${cfg.searchUrl}${cfg.searchUrl.includes("?") ? "&" : "?"}q=${encodeURIComponent(query)}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new Error(`搜索接口 ${res.status}`); }
  return readJsonCapped(res, MAX_CHAT_RESPONSE_BYTES);
}

export async function generateImage(cfg: AssistantConfig, prompt: string, fetchFn: FetchFn = fetch): Promise<string> {
  if (!cfg.imageKey) throw new Error("没配 IMAGE_API_KEY/ASSISTANT_API_KEY（BYOK）");
  const res = await fetchFn(`${cfg.imageUrl.replace(/\/$/, "")}/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.imageKey}` },
    body: JSON.stringify({ prompt, n: 1 }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`生图接口 ${res.status}: ${await errorSnippet(res)}`);
  const data = await readJsonCapped<{ data?: { url?: string; b64_json?: string }[] }>(res, MAX_IMAGE_RESPONSE_BYTES);
  const url = data.data?.[0]?.url;
  if (!url) throw new Error("生图接口没返回 url");
  return url;
}

/** 按扩展名整理文件，默认 dry-run 只出计划，apply=true 才真移动。 */
export function organizeFiles(dir: string, apply = false): { file: string; to: string }[] {
  const plan: { file: string; to: string }[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (!statSync(full).isFile()) continue;
    const ext = extname(name).slice(1).toLowerCase() || "noext";
    const destDir = join(dir, ext);
    // 目标已存在时加序号，绝不 rename 覆盖已有文件（POSIX rename 会静默覆盖）
    let destName = name;
    if (existsSync(join(destDir, destName))) {
      const stem = basename(name, extname(name));
      const suffix = extname(name);
      for (let i = 1; existsSync(join(destDir, destName)); i++) destName = `${stem}-${i}${suffix}`;
    }
    plan.push({ file: name, to: join(ext, destName) });
    if (apply) {
      if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
      renameSync(full, join(destDir, destName));
    }
  }
  return plan;
}

/** 微信入站去重：同一 msgId 只处理一次（进程内 + 上限防涨）。 */
export class Dedupe {
  #seen = new Set<string>();
  check(id: string): boolean {
    // 没带 msgId 的入站无法去重：放行处理，不能当重复消息静默丢掉
    if (!id) return true;
    if (this.#seen.has(id)) return false;
    this.#seen.add(id);
    if (this.#seen.size > 5000) this.#seen = new Set([...this.#seen].slice(-2500));
    return true;
  }
}

/** 经你自己的微信网关发消息；失败抛错，由调用方排队重试（任务队列 kind=wechat-send）。 */
export async function sendViaGateway(cfg: AssistantConfig, to: string, text: string, fetchFn: FetchFn = fetch): Promise<void> {
  if (!cfg.gatewayUrl) throw new Error("没配 WECHAT_GATEWAY_URL：先按 docs/wechat.md 接你自己的微信网关并扫码登录");
  const res = await fetchFn(cfg.gatewayUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ to, text }),
    signal: AbortSignal.timeout(15_000),
  });
  await res.body?.cancel().catch(() => undefined);
  if (!res.ok) throw new Error(`微信网关 ${res.status}`);
}
