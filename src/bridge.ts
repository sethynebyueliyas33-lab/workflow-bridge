import { randomUUID } from "node:crypto";
import { redactRecord, redactString } from "./redact.ts";
import { JsonStore } from "./store.ts";
import type {
  BridgeStats,
  GuardEvent,
  GuardEventInput,
  PostInput,
  PostStatus,
  ScheduledPost,
  Task,
  TaskInput,
  TaskResult,
  TaskStatus,
} from "./types.ts";

export class BridgeError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function requireString(value: unknown, field: string, maxLength = 2000): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BridgeError(`field "${field}" must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new BridgeError(`field "${field}" exceeds ${maxLength} characters`);
  }
  return value;
}

/** 可选结构化字段必须是普通对象：数组/字符串混进来会污染落盘类型，后续读取全崩。 */
function optionalRecord(
  value: Record<string, unknown> | undefined,
  field: string,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BridgeError(`field "${field}" must be an object`);
  }
  return value;
}

function requireInput<T extends object>(input: T, what: string): T {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new BridgeError(`${what} input must be an object`);
  }
  return input;
}

const now = (): string => new Date().toISOString();

/**
 * 时间参数必须是有效 Date：new Date(NaN) 的 getTime() 是 NaN，
 * 与它比较恒为假——prune 会把终态数据全删、reclaim 会把所有
 * running 任务无条件退回 queued、due 会静默返回空。宁可明确
 * 报错，也不带 NaN 截止线执行清理/回收。
 */
function requireValidAt(at: Date): number {
  const ms = at instanceof Date ? at.getTime() : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new BridgeError(`field "at" must be a valid Date`);
  }
  return ms;
}

export interface PruneResult {
  tasks: number;
  guardEvents: number;
  posts: number;
}

/**
 * 工作流对接桥核心：三条线共用一个状态存储。
 * 1. 任务队列：投递 → claim → 结果回填
 * 2. 微信守护事件：emit → list → ack
 * 3. 帖子预排队列：schedule → due → posted 回填链接
 */
export class WorkflowBridge {
  readonly #store: JsonStore;

  constructor(dataPath: string | null) {
    this.#store = new JsonStore(dataPath);
  }

  /**
   * 变更事务：先快照，变更后落盘；save 失败（磁盘满/目录被占等）就把
   * 内存恢复到变更前再抛错——否则 API 回 500 但内存里任务已经变了，
   * 与磁盘分叉，调用方重试还会投出重复任务。返回值深克隆，调用方
   * 改返回对象不会污染内部状态（以前 enqueue 返回的就是存储引用，
   * 外部改 status/title 直接改掉队列里的任务且不落盘）。
   */
  #transact<T>(fn: () => T): T {
    const backup = structuredClone(this.#store.state);
    const before = JSON.stringify(backup);
    try {
      const result = fn();
      if (JSON.stringify(this.#store.state) !== before) this.#store.save();
      return structuredClone(result);
    } catch (err) {
      this.#store.restore(backup);
      throw err;
    }
  }

  // ---- 任务投递 / 状态 / 结果回填 ----

  enqueueTask(rawInput: TaskInput): Task {
    return this.#transact(() => this.#enqueueTask(rawInput));
  }

  #enqueueTask(rawInput: TaskInput): Task {
    const input = requireInput(rawInput, "task");
    if (input.priority !== undefined && !Number.isFinite(input.priority)) {
      throw new BridgeError(`field "priority" must be a finite number`);
    }
    const task: Task = {
      id: randomUUID(),
      kind: requireString(input.kind, "kind", 128),
      title: redactString(requireString(input.title, "title")),
      payload: redactRecord(optionalRecord(input.payload, "payload")),
      priority: input.priority ?? 0,
      source: redactString(input.source === undefined ? "manual" : requireString(input.source, "source", 128)),
      status: "queued",
      createdAt: now(),
      claimedAt: null,
      claimedBy: null,
      finishedAt: null,
      result: null,
    };
    this.#store.state.tasks.push(task);
    return task;
  }

  listTasks(filter: { status?: TaskStatus; kind?: string } = {}): Task[] {
    if (
      filter.status !== undefined &&
      !["queued", "running", "done", "failed", "cancelled"].includes(filter.status)
    ) {
      throw new BridgeError(`invalid task status filter: ${filter.status}`);
    }
    return structuredClone(
      this.#store.state.tasks.filter(
        (t) =>
          (filter.status === undefined || t.status === filter.status) &&
          (filter.kind === undefined || t.kind === filter.kind),
      ),
    );
  }

  getTask(id: string): Task {
    return structuredClone(this.#getTaskRaw(id));
  }

  #getTaskRaw(id: string): Task {
    const task = this.#store.state.tasks.find((t) => t.id === id);
    if (!task) throw new BridgeError(`task not found: ${id}`, 404);
    return task;
  }

  /** 领取优先级最高、最早入队的 queued 任务（可按 kind 过滤）；无任务返回 null。 */
  claimNext(worker: string, kind?: string): Task | null {
    const candidates = this.listTasks({ status: "queued", kind }).sort(
      (a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt),
    );
    const task = candidates[0];
    if (!task) return null;
    return this.claimTask(task.id, worker);
  }

  claimTask(id: string, worker: string): Task {
    return this.#transact(() => this.#claimTask(id, worker));
  }

  #claimTask(id: string, worker: string): Task {
    const claimedBy = requireString(worker, "worker", 128);
    const task = this.#getTaskRaw(id);
    if (task.status !== "queued") {
      throw new BridgeError(`task ${id} is ${task.status}, not queued`, 409);
    }
    task.status = "running";
    task.claimedAt = now();
    task.claimedBy = claimedBy;
    return task;
  }

  /** 结果回填：running/queued 任务写入结果并置 done/failed。 */
  reportResult(id: string, rawResult: TaskResult): Task {
    return this.#transact(() => this.#reportResult(id, rawResult));
  }

  #reportResult(id: string, rawResult: TaskResult): Task {
    const result = requireInput(rawResult, "result");
    if (typeof result.ok !== "boolean") {
      throw new BridgeError(`field "ok" must be a boolean`);
    }
    const task = this.#getTaskRaw(id);
    if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
      throw new BridgeError(`task ${id} already ${task.status}`, 409);
    }
    task.result = {
      ok: result.ok,
      summary: redactString(requireString(result.summary, "summary", 10_000)),
      artifacts: redactRecord(optionalRecord(result.artifacts, "artifacts")),
    };
    task.status = result.ok ? "done" : "failed";
    task.finishedAt = now();
    return task;
  }

  cancelTask(id: string): Task {
    return this.#transact(() => this.#cancelTask(id));
  }

  #cancelTask(id: string): Task {
    const task = this.#getTaskRaw(id);
    if (task.status !== "queued") {
      throw new BridgeError(`only queued tasks can be cancelled, task is ${task.status}`, 409);
    }
    task.status = "cancelled";
    task.finishedAt = now();
    return task;
  }

  // ---- 微信守护事件 ----

  emitGuardEvent(rawInput: GuardEventInput): GuardEvent {
    return this.#transact(() => this.#emitGuardEvent(rawInput));
  }

  #emitGuardEvent(rawInput: GuardEventInput): GuardEvent {
    const input = requireInput(rawInput, "guard event");
    if (input.level !== undefined && !["info", "warn", "error"].includes(input.level)) {
      throw new BridgeError(`field "level" must be info, warn or error`);
    }
    const event: GuardEvent = {
      id: randomUUID(),
      name: requireString(input.name, "name", 128),
      level: input.level ?? "info",
      detail: redactRecord(optionalRecord(input.detail, "detail")),
      createdAt: now(),
      ackedAt: null,
    };
    this.#store.state.guardEvents.push(event);
    return event;
  }

  listGuardEvents(filter: { unackedOnly?: boolean; name?: string } = {}): GuardEvent[] {
    return structuredClone(
      this.#store.state.guardEvents.filter(
        (e) =>
          (!filter.unackedOnly || e.ackedAt === null) &&
          (filter.name === undefined || e.name === filter.name),
      ),
    );
  }

  ackGuardEvent(id: string): GuardEvent {
    return this.#transact(() => this.#ackGuardEvent(id));
  }

  #ackGuardEvent(id: string): GuardEvent {
    const event = this.#store.state.guardEvents.find((e) => e.id === id);
    if (!event) throw new BridgeError(`guard event not found: ${id}`, 404);
    event.ackedAt ??= now();
    return event;
  }

  // ---- 帖子预排队列 ----

  schedulePost(rawInput: PostInput): ScheduledPost {
    return this.#transact(() => this.#schedulePost(rawInput));
  }

  #schedulePost(rawInput: PostInput): ScheduledPost {
    const input = requireInput(rawInput, "post");
    if (
      input.media !== undefined &&
      (!Array.isArray(input.media) ||
        input.media.length > 20 ||
        input.media.some((m) => typeof m !== "string" || m.length > 2048))
    ) {
      throw new BridgeError(`field "media" must be an array of at most 20 strings`);
    }
    const scheduledAt = requireString(input.scheduledAt, "scheduledAt", 64);
    if (Number.isNaN(Date.parse(scheduledAt))) {
      throw new BridgeError(`scheduledAt is not a valid ISO 8601 time: ${scheduledAt}`);
    }
    const post: ScheduledPost = {
      id: randomUUID(),
      platform: requireString(input.platform, "platform", 128),
      text: requireString(input.text, "text", 20_000),
      scheduledAt: new Date(scheduledAt).toISOString(),
      media: input.media ?? [],
      meta: redactRecord(optionalRecord(input.meta, "meta")),
      status: "scheduled",
      createdAt: now(),
      postedAt: null,
      url: null,
    };
    this.#store.state.posts.push(post);
    return post;
  }

  listPosts(filter: { status?: PostStatus; platform?: string } = {}): ScheduledPost[] {
    if (
      filter.status !== undefined &&
      !["scheduled", "posted", "cancelled", "failed"].includes(filter.status)
    ) {
      throw new BridgeError(`invalid post status filter: ${filter.status}`);
    }
    return structuredClone(
      this.#store.state.posts
        .filter(
          (p) =>
            (filter.status === undefined || p.status === filter.status) &&
            (filter.platform === undefined || p.platform === filter.platform),
        )
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)),
    );
  }

  /** 到点待发的帖子（scheduled 且 scheduledAt <= at），按时间升序。 */
  duePosts(at: Date = new Date()): ScheduledPost[] {
    const atMs = requireValidAt(at);
    return this.listPosts({ status: "scheduled" }).filter(
      (p) => Date.parse(p.scheduledAt) <= atMs,
    );
  }

  markPosted(id: string, url?: string): ScheduledPost {
    return this.#transact(() => this.#markPosted(id, url));
  }

  #markPosted(id: string, url?: string): ScheduledPost {
    const post = this.#getPost(id);
    if (post.status !== "scheduled") {
      throw new BridgeError(`post ${id} is ${post.status}, not scheduled`, 409);
    }
    let safeUrl: string | null = null;
    if (url !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(requireString(url, "url", 2048));
      } catch {
        throw new BridgeError(`field "url" must be a valid http(s) URL`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new BridgeError(`field "url" must be a valid http(s) URL`);
      }
      // 回填链接常带分享参数，查询串里的 token 入库前打码；
      // userinfo（user:pass@host）redactString 抓不到，整段剥掉再入库
      parsed.username = "";
      parsed.password = "";
      safeUrl = redactString(parsed.toString());
    }
    post.status = "posted";
    post.postedAt = now();
    post.url = safeUrl;
    return post;
  }

  cancelPost(id: string): ScheduledPost {
    return this.#transact(() => this.#cancelPost(id));
  }

  #cancelPost(id: string): ScheduledPost {
    const post = this.#getPost(id);
    if (post.status !== "scheduled") {
      throw new BridgeError(`only scheduled posts can be cancelled, post is ${post.status}`, 409);
    }
    post.status = "cancelled";
    return post;
  }

  #getPost(id: string): ScheduledPost {
    const post = this.#store.state.posts.find((p) => p.id === id);
    if (!post) throw new BridgeError(`post not found: ${id}`, 404);
    return post;
  }

  // ---- 过期清理 / 卡死回收 ----

  /**
   * 回收卡死的 running 任务：claimedAt 超过 maxAgeMs 还没回填结果的退回 queued，
   * worker 进程死了任务不至于永远卡住。返回回收数量。
   */
  reclaimStaleRunning(maxAgeMs: number, at: Date = new Date()): number {
    return this.#transact(() => this.#reclaimStaleRunning(maxAgeMs, at));
  }

  #reclaimStaleRunning(maxAgeMs: number, at: Date = new Date()): number {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
      throw new BridgeError(`field "maxAgeMs" must be a positive finite number`);
    }
    const cutoff = requireValidAt(at) - maxAgeMs;
    let reclaimed = 0;
    for (const task of this.#store.state.tasks) {
      if (task.status !== "running" || task.claimedAt === null) continue;
      if (Date.parse(task.claimedAt) > cutoff) continue;
      task.status = "queued";
      task.claimedAt = null;
      task.claimedBy = null;
      reclaimed += 1;
    }
    return reclaimed;
  }

  /**
   * 清理过保留期的终态数据，防 JSON 状态无限涨：
   * done/failed/cancelled 任务（按 finishedAt）、已 ack 守护事件（按 ackedAt）、
   * posted/cancelled/failed 帖子（按 postedAt，缺失按 createdAt）。
   * queued/running 任务、未 ack 事件、scheduled 帖子永不删。默认保留 30 天。
   */
  pruneExpired(options: { retentionMs?: number; at?: Date } = {}): PruneResult {
    return this.#transact(() => this.#pruneExpired(options));
  }

  #pruneExpired(options: { retentionMs?: number; at?: Date } = {}): PruneResult {
    const retentionMs = options.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(retentionMs) || retentionMs < 0) {
      throw new BridgeError(`field "retentionMs" must be a non-negative finite number`);
    }
    const cutoff = requireValidAt(options.at ?? new Date()) - retentionMs;
    const state = this.#store.state;
    const before = {
      tasks: state.tasks.length,
      guardEvents: state.guardEvents.length,
      posts: state.posts.length,
    };
    state.tasks = state.tasks.filter(
      (t) =>
        t.status === "queued" ||
        t.status === "running" ||
        t.finishedAt === null ||
        Date.parse(t.finishedAt) > cutoff,
    );
    state.guardEvents = state.guardEvents.filter(
      (e) => e.ackedAt === null || Date.parse(e.ackedAt) > cutoff,
    );
    state.posts = state.posts.filter(
      (p) =>
        p.status === "scheduled" ||
        Date.parse(p.postedAt ?? p.createdAt) > cutoff,
    );
    const result: PruneResult = {
      tasks: before.tasks - state.tasks.length,
      guardEvents: before.guardEvents - state.guardEvents.length,
      posts: before.posts - state.posts.length,
    };
    return result;
  }

  stats(): BridgeStats {
    const tasks: Record<TaskStatus, number> = {
      queued: 0, running: 0, done: 0, failed: 0, cancelled: 0,
    };
    for (const t of this.#store.state.tasks) tasks[t.status] += 1;
    const posts: Record<PostStatus, number> = {
      scheduled: 0, posted: 0, cancelled: 0, failed: 0,
    };
    for (const p of this.#store.state.posts) posts[p.status] += 1;
    return {
      tasks,
      guardEvents: {
        total: this.#store.state.guardEvents.length,
        unacked: this.listGuardEvents({ unackedOnly: true }).length,
      },
      posts,
    };
  }
}
