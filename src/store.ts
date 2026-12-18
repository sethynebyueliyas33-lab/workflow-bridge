import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { BridgeState } from "./types.ts";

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
