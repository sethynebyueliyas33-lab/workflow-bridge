#!/usr/bin/env node
/** workflow-bridge CLI。数据文件：--data <path> 或环境变量 BRIDGE_DATA，默认 ./data/bridge.json */
import { WorkflowBridge } from "./bridge.ts";
import { listen } from "./server.ts";
import { CAPABILITIES, EXAMPLES, FAQ, ONBOARDING } from "./features.ts";
import { existsSync } from "node:fs";
import { chatReply, configFromEnv, generateImage, organizeFiles, searchWeb, sendViaGateway } from "./assistant.ts";
import type { GuardEventLevel, PostStatus, TaskStatus } from "./types.ts";
import { redactString } from "./redact.ts";

const HELP = `workflow-bridge — 工作流对接桥

用法:
  workflow-bridge serve [--host 127.0.0.1] [--port 8787]
  workflow-bridge stats
  workflow-bridge doctor|setup|capabilities|examples|faq|repairs
  workflow-bridge task add --kind <kind> --title <title> [--priority N] [--source S] [--payload '<json>']
  workflow-bridge task list [--status queued|running|done|failed|cancelled] [--kind K]
  workflow-bridge task show <id>
  workflow-bridge task claim-next --worker <name> [--kind K]
  workflow-bridge task claim <id> --worker <name>
  workflow-bridge task result <id> --ok|--fail --summary <text> [--artifacts '<json>']
  workflow-bridge task cancel <id>
  workflow-bridge task reclaim-stale --max-age-minutes N
  workflow-bridge maintenance prune [--retention-days N]
  workflow-bridge guard emit --name <event> [--level info|warn|error] [--detail '<json>']
  workflow-bridge guard list [--unacked] [--name <event>]
  workflow-bridge guard ack <id>
  workflow-bridge post add --platform <p> --text <text> --at <ISO8601> [--media a,b]
  workflow-bridge post list [--status scheduled|posted|cancelled|failed] [--platform P]
  workflow-bridge post due
  workflow-bridge post posted <id> [--url <url>]
  workflow-bridge post cancel <id>

全局: --data <path>（默认 $BRIDGE_DATA 或 ./data/bridge.json）
输出: JSON（方便脚本/cron 直接消费）
`;

function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(arg.slice(2), next);
        i++;
      } else {
        flags.set(arg.slice(2), true);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function flag(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function jsonFlag(flags: Map<string, string | true>, name: string): Record<string, unknown> | undefined {
  const raw = flag(flags, name);
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--${name} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function main(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const [group, action, id] = positional;
  if (!group || group === "help" || flags.has("help")) {
    console.log(HELP);
    return group ? 0 : 1;
  }

  const dataPath = flag(flags, "data") ?? process.env["BRIDGE_DATA"] ?? "./data/bridge.json";
  const bridge = new WorkflowBridge(dataPath);

  if (group === "serve") {
    await listen(bridge, {
      host: flag(flags, "host"),
      port: flag(flags, "port") ? Number(flag(flags, "port")) : undefined,
    });
    return 0; // server keeps the process alive
  }
  if (group === "stats") return print(bridge.stats()), 0;
  if (group === "maintenance" && action === "prune") {
    const days = flag(flags, "retention-days");
    return print(bridge.pruneExpired({
      retentionMs: days === undefined ? undefined : Number(days) * 24 * 60 * 60 * 1000,
    })), 0;
  }
  if (group === "capabilities") return print(CAPABILITIES), 0;
  if (group === "examples") return print(EXAMPLES), 0;
  if (group === "faq") return print(FAQ), 0;
  if (group === "repairs") return print(bridge.listGuardEvents({}).filter((e) => e.ackedAt !== null).slice(-20).reverse()), 0;
  if (group === "setup") return print({ onboarding: ONBOARDING, dataPath }), 0;
  if (group === "doctor") {
    const major = Number(process.versions.node.split(".")[0]);
    const minor = Number(process.versions.node.split(".")[1]);
    return print({ ok: major > 22 || (major === 22 && minor >= 6), node: process.versions.node, dataPath, dataExists: existsSync(dataPath), stats: bridge.stats(), next: ONBOARDING }), 0;
  }

  if (group === "assistant") {
    const cfg = configFromEnv();
    const text = flag(flags, "text") ?? positional.slice(2).join(" ");
    if (action === "chat") print({ reply: await chatReply(cfg, [{ role: "user", content: text }]) });
    else if (action === "search") print(await searchWeb(cfg, text));
    else if (action === "image") print({ url: await generateImage(cfg, text) });
    else if (action === "send") { await sendViaGateway(cfg, flag(flags, "to") ?? "", text); print({ ok: true }); }
    else if (action === "organize") print(organizeFiles(flag(flags, "dir") ?? ".", flags.has("apply")));
    else if (action === "remind") print(bridge.schedulePost({ platform: "wechat-reminder", text, scheduledAt: flag(flags, "at") ?? "", meta: { to: flag(flags, "to") ?? "" } }));
    else if (action === "reminders-due") print(bridge.duePosts().filter((x) => x.platform === "wechat-reminder"));
    else throw new Error(`unknown assistant command: ${positional.join(" ")}`);
    return 0;
  }
  if (group === "task") {
    if (action === "add") {
      print(bridge.enqueueTask({
        kind: flag(flags, "kind") ?? "",
        title: flag(flags, "title") ?? "",
        priority: flag(flags, "priority") ? Number(flag(flags, "priority")) : undefined,
        source: flag(flags, "source"),
        payload: jsonFlag(flags, "payload"),
      }));
    } else if (action === "list") {
      print(bridge.listTasks({
        status: flag(flags, "status") as TaskStatus | undefined,
        kind: flag(flags, "kind"),
      }));
    } else if (action === "show" && id) print(bridge.getTask(id));
    else if (action === "claim-next") {
      print(bridge.claimNext(flag(flags, "worker") ?? "", flag(flags, "kind")));
    } else if (action === "claim" && id) print(bridge.claimTask(id, flag(flags, "worker") ?? ""));
    else if (action === "result" && id) {
      print(bridge.reportResult(id, {
        ok: flags.has("ok") ? true : flags.has("fail") ? false : (() => { throw new Error("task result needs --ok or --fail"); })(),
        summary: flag(flags, "summary") ?? "",
        artifacts: jsonFlag(flags, "artifacts"),
      }));
    } else if (action === "cancel" && id) print(bridge.cancelTask(id));
    else if (action === "reclaim-stale") {
      print({ reclaimed: bridge.reclaimStaleRunning(Number(flag(flags, "max-age-minutes")) * 60_000) });
    }
    else throw new Error(`unknown task command: ${positional.join(" ")}\n\n${HELP}`);
    return 0;
  }

  if (group === "guard") {
    if (action === "emit") {
      print(bridge.emitGuardEvent({
        name: flag(flags, "name") ?? "",
        level: flag(flags, "level") as GuardEventLevel | undefined,
        detail: jsonFlag(flags, "detail"),
      }));
    } else if (action === "list") {
      print(bridge.listGuardEvents({ unackedOnly: flags.has("unacked"), name: flag(flags, "name") }));
    } else if (action === "ack" && id) print(bridge.ackGuardEvent(id));
    else throw new Error(`unknown guard command: ${positional.join(" ")}\n\n${HELP}`);
    return 0;
  }

  if (group === "post") {
    if (action === "add") {
      print(bridge.schedulePost({
        platform: flag(flags, "platform") ?? "",
        text: flag(flags, "text") ?? "",
        scheduledAt: flag(flags, "at") ?? "",
        media: flag(flags, "media")?.split(",").filter(Boolean),
        meta: jsonFlag(flags, "meta"),
      }));
    } else if (action === "list") {
      print(bridge.listPosts({
        status: flag(flags, "status") as PostStatus | undefined,
        platform: flag(flags, "platform"),
      }));
    } else if (action === "due") print(bridge.duePosts());
    else if (action === "posted" && id) print(bridge.markPosted(id, flag(flags, "url")));
    else if (action === "cancel" && id) print(bridge.cancelPost(id));
    else throw new Error(`unknown post command: ${positional.join(" ")}\n\n${HELP}`);
    return 0;
  }

  throw new Error(`unknown command: ${positional.join(" ")}\n\n${HELP}`);
}

main(process.argv.slice(2)).then(
  (code) => { if (code !== 0) process.exitCode = code; },
  (err: unknown) => {
    console.error(JSON.stringify({ error: redactString(err instanceof Error ? err.message : String(err)) }));
    process.exitCode = 1;
  },
);
