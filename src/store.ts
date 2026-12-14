import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BridgeState>;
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
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#state, null, 2) + "\n", "utf8");
    renameSync(tmp, this.#path);
  }
}
