import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BridgeError, type WorkflowBridge } from "./bridge.ts";
import type { PostStatus, TaskStatus } from "./types.ts";
import { dashboardHtml } from "./dashboard.ts";
import { CAPABILITIES, EXAMPLES, FAQ, ONBOARDING } from "./features.ts";
import { chatReply, configFromEnv, Dedupe, sendViaGateway } from "./assistant.ts";
import { redactString } from "./redact.ts";
const dedupe = new Dedupe();

export interface ServerOptions {
  host?: string;
  port?: number;
  /** 设置后所有 /api 请求要求 Authorization: Bearer <token>；token 只走环境变量，绝不进仓库 */
  token?: string;
  /**
   * 每 IP 固定窗口限流：窗口内最多请求数（/health 豁免），默认 300/分钟，
   * 也可走环境变量 BRIDGE_RATE_LIMIT_MAX；设 0 关闭。防 token 暴力猜和
   * 微信入站被刷爆模型额度。注意反向代理后所有请求同 IP 时按总量计。
   */
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  /** 限流表最多记多少个 IP（默认 10000），防海量源 IP 把 Map 撑爆内存。 */
  rateLimitMaxEntries?: number;
}

/** 所有响应带安全头：状态/统计不进缓存、不被嵌套、不被嗅探类型。 */
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (status === 204) {
    res.writeHead(204, SECURITY_HEADERS);
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(JSON.stringify(body, null, 2) + "\n");
}

/**
 * 每 IP 固定窗口限流器。表有硬上限：窗口内涌入海量不同源 IP 时，
 * 先扫掉过期条目，还满就对新 IP 直接限流（fail closed），
 * 绝不让 Map 无界涨把进程内存撑爆。已在表里的 IP 不受影响。
 */
export class RateLimiter {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #maxEntries: number;
  readonly #hits = new Map<string, { windowStart: number; count: number }>();

  constructor(max: number, windowMs: number, maxEntries = 10_000) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#maxEntries = maxEntries;
  }

  /** 返回 0 表示放行，否则返回应等待的秒数（Retry-After）。 */
  check(ip: string, at: number = Date.now()): number {
    if (this.#max <= 0) return 0;
    const entry = this.#hits.get(ip);
    if (entry && at - entry.windowStart < this.#windowMs) {
      entry.count += 1;
      if (entry.count <= this.#max) return 0;
      return Math.max(1, Math.ceil((entry.windowStart + this.#windowMs - at) / 1000));
    }
    if (entry) this.#hits.delete(ip); // 过期条目先腾位
    if (this.#hits.size >= this.#maxEntries) {
      let earliest = Infinity;
      for (const [key, value] of this.#hits) {
        if (at - value.windowStart >= this.#windowMs) this.#hits.delete(key);
        else if (value.windowStart < earliest) earliest = value.windowStart;
      }
      if (this.#hits.size >= this.#maxEntries) {
        return Math.max(1, Math.ceil((earliest + this.#windowMs - at) / 1000));
      }
    }
    this.#hits.set(ip, { windowStart: at, count: 1 });
    return 0;
  }
}

/** 请求体上限 1MiB：任务/事件都是小 JSON，超限直接 413，防内存被大 body 打爆。 */
const MAX_BODY_BYTES = 1024 * 1024;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) {
      throw new BridgeError("request body too large (limit 1MiB)", 413);
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const contentType = req.headers["content-type"];
  if (contentType && !/\bjson\b/i.test(contentType)) {
    throw new BridgeError("content-type must be application/json", 415);
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Strict integer env parsing: unset/blank means the fallback, anything
 * else must be plain decimal digits. Number("") is 0, which would
 * silently disable the rate limit (BRIDGE_RATE_LIMIT_MAX="") or bind
 * an ephemeral port (BRIDGE_PORT=""); Number() also accepts hex and
 * exponent spellings no operator meant to write.
 */
export function parseEnvInteger(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new BridgeError(`invalid ${name}: expected decimal digits`);
  }
  return Number(trimmed);
}

/** Bearer token 恒时比较，防时序侧信道逐字猜 token。 */
function authorized(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** REST API。路由表见 docs/api.md。 */
export function createBridgeServer(bridge: WorkflowBridge, options: ServerOptions = {}): Server {
  const token = options.token ?? process.env["BRIDGE_TOKEN"] ?? "";
  const rateLimitMax =
    options.rateLimitMax ?? parseEnvInteger("BRIDGE_RATE_LIMIT_MAX", process.env["BRIDGE_RATE_LIMIT_MAX"], 300);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 60_000;
  if (!Number.isInteger(rateLimitMax) || rateLimitMax < 0) {
    throw new BridgeError(`invalid rateLimitMax: ${rateLimitMax}`);
  }
  if (!Number.isFinite(rateLimitWindowMs) || rateLimitWindowMs <= 0) {
    throw new BridgeError(`invalid rateLimitWindowMs: ${rateLimitWindowMs}`);
  }
  const rateLimitMaxEntries = options.rateLimitMaxEntries ?? 10_000;
  if (!Number.isInteger(rateLimitMaxEntries) || rateLimitMaxEntries < 1) {
    throw new BridgeError(`invalid rateLimitMaxEntries: ${rateLimitMaxEntries}`);
  }
  const limiter = new RateLimiter(rateLimitMax, rateLimitWindowMs, rateLimitMaxEntries);
  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      let path = "/";
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        path = url.pathname.replace(/\/$/, "") || "/";

        if (path === "/health") return send(res, 200, { ok: true, service: "workflow-bridge" });
        const retryAfter = limiter.check(req.socket.remoteAddress ?? "unknown");
        if (retryAfter > 0) {
          return send(res, 429, { error: "rate limit exceeded" }, { "retry-after": String(retryAfter) });
        }
        if (token && !authorized(req.headers.authorization, token)) {
          return send(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
        }
        if (path === "/" && method === "GET") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            ...SECURITY_HEADERS,
            "content-security-policy":
              "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          });
          return res.end(dashboardHtml(bridge));
        }

        let seg: string[];
        try {
          seg = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
        } catch {
          return send(res, 400, { error: "malformed URL encoding" });
        } // e.g. ["api","tasks",":id","result"]
        if (seg[0] !== "api") return send(res, 404, { error: `not found: ${path}` });
        const [, resource, id, action] = seg;
        // 路由必须整段匹配：多余路径段以前会被忽略，
        // /api/stats/extra 照样返回统计、/api/tasks/:id/result/extra
        // 照样回填结果——拼错的 URL 静默命中真操作。
        const body = method === "POST" ? await readJson(req) : {};

        if (resource === "stats" && seg.length === 2 && method === "GET") return send(res, 200, bridge.stats());
        if (resource === "capabilities" && seg.length === 2 && method === "GET") return send(res, 200, CAPABILITIES);
        if (resource === "examples" && seg.length === 2 && method === "GET") return send(res, 200, EXAMPLES);
        if (resource === "faq" && seg.length === 2 && method === "GET") return send(res, 200, FAQ);
        if (resource === "onboarding" && seg.length === 2 && method === "GET") return send(res, 200, ONBOARDING);
        if (resource === "repairs" && seg.length === 2 && method === "GET") return send(res, 200, bridge.listGuardEvents({}).filter((e) => e.ackedAt !== null).slice(-20).reverse());
        if (resource === "maintenance" && seg.length === 3 && id === "prune" && method === "POST") {
          return send(res, 200, bridge.pruneExpired({
            retentionMs: body["retentionMs"] as number | undefined,
          }));
        }

        if (resource === "wechat" && seg.length === 3 && id === "incoming" && method === "POST") {
          const msgId = String(body["msgId"] ?? body["id"] ?? "");
          if (!dedupe.check(msgId)) return send(res, 200, { ok: true, deduped: true });
          const from = String(body["from"] ?? "");
          const text = String(body["text"] ?? "");
          try {
            const reply = await chatReply(configFromEnv(), [{ role: "user", content: text }]);
            await sendViaGateway(configFromEnv(), from, reply);
            return send(res, 200, { ok: true, reply });
          } catch (err) {
            // 失败排队不丢：进任务队列，守护/worker 重试
            const queued = bridge.enqueueTask({ kind: "wechat-send", title: `回复 ${from}`, payload: { from, text }, source: "wechat-webhook" });
            return send(res, 202, { ok: false, queued: queued.id, error: redactString(err instanceof Error ? err.message : String(err)) });
          }
        }
        if (resource === "tasks") {
          if (method === "POST" && seg.length === 2) {
            return send(res, 201, bridge.enqueueTask(body as never));
          }
          if (method === "GET" && seg.length === 2) {
            return send(res, 200, bridge.listTasks({
              status: (url.searchParams.get("status") ?? undefined) as TaskStatus | undefined,
              kind: url.searchParams.get("kind") ?? undefined,
            }));
          }
          if (method === "POST" && seg.length === 3 && id === "reclaim-stale") {
            const reclaimed = bridge.reclaimStaleRunning(Number(body["maxAgeMs"]));
            return send(res, 200, { reclaimed });
          }
          if (method === "POST" && seg.length === 3 && id === "claim-next") {
            const task = bridge.claimNext(String(body["worker"] ?? ""), body["kind"] as string | undefined);
            return task ? send(res, 200, task) : send(res, 204, null);
          }
          if (method === "GET" && seg.length === 3 && id) return send(res, 200, bridge.getTask(id));
          if (method === "POST" && seg.length === 4 && id && action === "claim") {
            return send(res, 200, bridge.claimTask(id, String(body["worker"] ?? "")));
          }
          if (method === "POST" && seg.length === 4 && id && action === "result") {
            return send(res, 200, bridge.reportResult(id, body as never));
          }
          if (method === "POST" && seg.length === 4 && id && action === "cancel") {
            return send(res, 200, bridge.cancelTask(id));
          }
        }

        if (resource === "guard" && id === "events") {
          // seg: ["api","guard","events"] | ["api","guard","events",":id","ack"]
          if (method === "POST" && seg.length === 3) return send(res, 201, bridge.emitGuardEvent(body as never));
          if (method === "GET" && seg.length === 3) {
            return send(res, 200, bridge.listGuardEvents({
              unackedOnly: url.searchParams.get("unacked") === "1",
              name: url.searchParams.get("name") ?? undefined,
            }));
          }
          if (method === "POST" && seg.length === 5 && action && seg[4] === "ack") {
            return send(res, 200, bridge.ackGuardEvent(action));
          }
        }

        if (resource === "posts") {
          if (method === "POST" && seg.length === 2) return send(res, 201, bridge.schedulePost(body as never));
          if (method === "GET" && seg.length === 3 && id === "due") return send(res, 200, bridge.duePosts());
          if (method === "GET" && seg.length === 2) {
            return send(res, 200, bridge.listPosts({
              status: (url.searchParams.get("status") ?? undefined) as PostStatus | undefined,
              platform: url.searchParams.get("platform") ?? undefined,
            }));
          }
          if (method === "POST" && seg.length === 4 && id && action === "posted") {
            return send(res, 200, bridge.markPosted(id, body["url"] as string | undefined));
          }
          if (method === "POST" && seg.length === 4 && id && action === "cancel") {
            return send(res, 200, bridge.cancelPost(id));
          }
        }

        return send(res, 404, { error: `not found: ${method} ${path}` });
      } catch (err) {
        if (err instanceof BridgeError) return send(res, err.status, { error: redactString(err.message) });
        if (err instanceof SyntaxError) return send(res, 400, { error: "invalid JSON body" });
        // 500 不回内部细节（可能夹带上游响应/路径），日志侧脱敏后留痕
        console.error(`workflow-bridge 500 ${method} ${path}: ${redactString(err instanceof Error ? err.message : String(err))}`);
        return send(res, 500, { error: "internal error" });
      }
    })();
  });
  // 慢连接防护：请求头 10s 内发完；整请求 120s（微信入站模型 60s+网关 15s 留余量）
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

export function listen(bridge: WorkflowBridge, options: ServerOptions = {}): Promise<Server> {
  const host = options.host ?? process.env["BRIDGE_HOST"] ?? "127.0.0.1";
  const port = options.port ?? parseEnvInteger("BRIDGE_PORT", process.env["BRIDGE_PORT"], 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new BridgeError(`invalid port: ${port}`);
  }
  const server = createBridgeServer(bridge, options);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      console.log(`workflow-bridge listening on http://${host}:${port}`);
      resolve(server);
    });
  });
}
