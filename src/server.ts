import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BridgeError, type WorkflowBridge } from "./bridge.ts";
import type { PostStatus, TaskStatus } from "./types.ts";
import { dashboardHtml } from "./dashboard.ts";
import { CAPABILITIES, EXAMPLES, FAQ, ONBOARDING } from "./features.ts";
import { chatReply, configFromEnv, Dedupe, sendViaGateway } from "./assistant.ts";
const dedupe = new Dedupe();

export interface ServerOptions {
  host?: string;
  port?: number;
  /** 设置后所有 /api 请求要求 Authorization: Bearer <token>；token 只走环境变量，绝不进仓库 */
  token?: string;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (status === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2) + "\n");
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
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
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
  return createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = url.pathname.replace(/\/$/, "") || "/";
        const method = req.method ?? "GET";

        if (path === "/health") return send(res, 200, { ok: true, service: "workflow-bridge" });
        if (token && !authorized(req.headers.authorization, token)) {
          return send(res, 401, { error: "unauthorized" });
        }
        if (path === "/" && method === "GET") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return res.end(dashboardHtml(bridge));
        }

        const seg = path.split("/").filter(Boolean); // e.g. ["api","tasks",":id","result"]
        if (seg[0] !== "api") return send(res, 404, { error: `not found: ${path}` });
        const [, resource, id, action] = seg;
        const body = method === "POST" ? await readJson(req) : {};

        if (resource === "stats" && method === "GET") return send(res, 200, bridge.stats());
        if (resource === "capabilities" && method === "GET") return send(res, 200, CAPABILITIES);
        if (resource === "examples" && method === "GET") return send(res, 200, EXAMPLES);
        if (resource === "faq" && method === "GET") return send(res, 200, FAQ);
        if (resource === "onboarding" && method === "GET") return send(res, 200, ONBOARDING);
        if (resource === "repairs" && method === "GET") return send(res, 200, bridge.listGuardEvents({}).filter((e) => e.ackedAt !== null).slice(-20).reverse());

        if (resource === "wechat" && id === "incoming" && method === "POST") {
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
            return send(res, 202, { ok: false, queued: queued.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (resource === "tasks") {
          if (method === "POST" && !id) {
            return send(res, 201, bridge.enqueueTask(body as never));
          }
          if (method === "GET" && !id) {
            return send(res, 200, bridge.listTasks({
              status: (url.searchParams.get("status") ?? undefined) as TaskStatus | undefined,
              kind: url.searchParams.get("kind") ?? undefined,
            }));
          }
          if (method === "POST" && id === "claim-next") {
            const task = bridge.claimNext(String(body["worker"] ?? ""), body["kind"] as string | undefined);
            return task ? send(res, 200, task) : send(res, 204, null);
          }
          if (method === "GET" && id) return send(res, 200, bridge.getTask(id));
          if (method === "POST" && id && action === "claim") {
            return send(res, 200, bridge.claimTask(id, String(body["worker"] ?? "")));
          }
          if (method === "POST" && id && action === "result") {
            return send(res, 200, bridge.reportResult(id, body as never));
          }
          if (method === "POST" && id && action === "cancel") {
            return send(res, 200, bridge.cancelTask(id));
          }
        }

        if (resource === "guard" && id === "events") {
          // seg: ["api","guard","events"] | ["api","guard","events",":id","ack"]
          if (method === "POST" && !action) return send(res, 201, bridge.emitGuardEvent(body as never));
          if (method === "GET" && !action) {
            return send(res, 200, bridge.listGuardEvents({
              unackedOnly: url.searchParams.get("unacked") === "1",
              name: url.searchParams.get("name") ?? undefined,
            }));
          }
          if (method === "POST" && action && seg[4] === "ack") {
            return send(res, 200, bridge.ackGuardEvent(action));
          }
        }

        if (resource === "posts") {
          if (method === "POST" && !id) return send(res, 201, bridge.schedulePost(body as never));
          if (method === "GET" && id === "due") return send(res, 200, bridge.duePosts());
          if (method === "GET" && !id) {
            return send(res, 200, bridge.listPosts({
              status: (url.searchParams.get("status") ?? undefined) as PostStatus | undefined,
              platform: url.searchParams.get("platform") ?? undefined,
            }));
          }
          if (method === "POST" && id && action === "posted") {
            return send(res, 200, bridge.markPosted(id, body["url"] as string | undefined));
          }
          if (method === "POST" && id && action === "cancel") {
            return send(res, 200, bridge.cancelPost(id));
          }
        }

        return send(res, 404, { error: `not found: ${method} ${path}` });
      } catch (err) {
        if (err instanceof BridgeError) return send(res, err.status, { error: err.message });
        if (err instanceof SyntaxError) return send(res, 400, { error: "invalid JSON body" });
        return send(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
}

export function listen(bridge: WorkflowBridge, options: ServerOptions = {}): Promise<Server> {
  const host = options.host ?? process.env["BRIDGE_HOST"] ?? "127.0.0.1";
  const port = options.port ?? Number(process.env["BRIDGE_PORT"] ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new BridgeError(`invalid port: ${port}`);
  }
  const server = createBridgeServer(bridge, options);
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      console.log(`workflow-bridge listening on http://${host}:${port}`);
      resolve(server);
    });
  });
}
