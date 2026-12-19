import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { BridgeState } from "./types.ts";

/** 状态文件上限：超限多半是写坏/被塞爆，启动时明确报错，不整文件读进内存。 */
export const MAX_STATE_BYTES = 64 * 1024 * 1024;

export function emptyState(): BridgeState {
  return { tasks: [], guardEvents: [], posts: [] };
}

/** JSON 文件存储：临时文件 + rename 原子替换，进程被杀不会写坏。传 null 为纯内存（测试用）。 */
export class JsonStore {
  readonly #path: string | null;
  #state: BridgeState;

  constructor(path: string | null) {
    this.#path = path;
    if (path && existsSync(path)) {
      if (statSync(path).size > MAX_STATE_BYTES) {
        throw new Error(
          `workflow-bridge state file exceeds ${MAX_STATE_BYTES} bytes: ${path}`,
        );
      }
      let parsed: Partial<BridgeState>;
      try {
        parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BridgeState>;
      } catch {
        // 不回显文件内容（可能夹带 payload），只报路径让运维处理
        throw new Error(`workflow-bridge state file is not valid JSON: ${path}`);
      }
      // 顶层必须是对象：null 会在这里下方抛不清晰的 TypeError，
      // 数组/字符串/数字则 parsed[key] 全是 undefined 被当空状态静默加载，
      // 下一次 save 就把原文件覆盖掉——宁可明确报错让运维处理，也不丢数据。
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`workflow-bridge state file must contain a JSON object: ${path}`);
      }
      for (const key of ["tasks", "guardEvents", "posts"] as const) {
        if (parsed[key] !== undefined && !Array.isArray(parsed[key])) {
          throw new Error(`workflow-bridge state file field "${key}" must be an array: ${path}`);
        }
        // 条目必须是对象：null/标量混进来会让 stats/list 在读 .status 时崩
        if (parsed[key]?.some((entry) => entry === null || typeof entry !== "object" || Array.isArray(entry))) {
          throw new Error(`workflow-bridge state file field "${key}" must contain only objects: ${path}`);
        }
      }
      // 条目关键字段也要校验：status 不在枚举里会让 stats 计数变 NaN，
      // 日期字段解析不出会被 prune 当过期静默删掉，重复 id 让 claim/ack
      // 命中哪条全看运气。宁可启动时明确报错（只报字段位置不回显值，
      // 值里可能夹带 payload），也不带病运行丢数据。
      const bad = (where: string): Error =>
        new Error(`workflow-bridge state file field "${where}" is invalid: ${path}`);
      const isDate = (v: unknown): boolean =>
        typeof v === "string" && !Number.isNaN(Date.parse(v));
      const checkEntries = (
        key: "tasks" | "guardEvents" | "posts",
        statuses: readonly string[] | null,
        dateFields: readonly string[],
        nullableDateFields: readonly string[],
      ): void => {
        const seen = new Set<string>();
        (parsed[key] ?? []).forEach((entry, i) => {
          const e = entry as unknown as Record<string, unknown>;
          if (typeof e["id"] !== "string" || e["id"] === "") throw bad(`${key}[${i}].id`);
          if (seen.has(e["id"])) throw bad(`${key}[${i}].id (duplicate)`);
          seen.add(e["id"]);
          if (statuses && !statuses.includes(e["status"] as string)) {
            throw bad(`${key}[${i}].status`);
          }
          for (const f of dateFields) if (!isDate(e[f])) throw bad(`${key}[${i}].${f}`);
          for (const f of nullableDateFields) {
            if (e[f] !== null && e[f] !== undefined && !isDate(e[f])) {
              throw bad(`${key}[${i}].${f}`);
            }
          }
        });
      };
      checkEntries(
        "tasks",
        ["queued", "running", "done", "failed", "cancelled"],
        ["createdAt"],
        ["claimedAt", "finishedAt"],
      );
      for (const [i, entry] of (parsed.tasks ?? []).entries()) {
        const priority = (entry as unknown as Record<string, unknown>)["priority"];
        if (priority !== undefined && !Number.isFinite(priority)) {
          throw bad(`tasks[${i}].priority`);
        }
      }
      checkEntries("guardEvents", null, ["createdAt"], ["ackedAt"]);
      for (const [i, entry] of (parsed.guardEvents ?? []).entries()) {
        const level = (entry as unknown as Record<string, unknown>)["level"];
        if (level !== undefined && !["info", "warn", "error"].includes(level as string)) {
          throw bad(`guardEvents[${i}].level`);
        }
      }
      checkEntries(
        "posts",
        ["scheduled", "posted", "cancelled", "failed"],
        ["createdAt", "scheduledAt"],
        ["postedAt"],
      );
      this.#state = {
        tasks: parsed.tasks ?? [],
        guardEvents: parsed.guardEvents ?? [],
        posts: parsed.posts ?? [],
      };
    } else {
      this.#state = emptyState();
    }
  }

  get state(): BridgeState {
    return this.#state;
  }

  /** 事务回滚用：save 失败时把内存状态恢复到变更前，与磁盘保持一致。 */
  restore(state: BridgeState): void {
    this.#state = state;
  }

  save(): void {
    if (!this.#path) return;
    mkdirSync(dirname(this.#path), { recursive: true });
    // 临时名带 pid+随机：两个进程同写不互相踩；0600 防同机其他用户读 payload
    const tmp = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.#state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.#path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}
