import { randomUUID } from "node:crypto";
import { redactRecord } from "./redact.ts";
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

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BridgeError(`field "${field}" must be a non-empty string`);
  }
  return value;
}

const now = (): string => new Date().toISOString();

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

  // ---- 任务投递 / 状态 / 结果回填 ----

  enqueueTask(input: TaskInput): Task {
    if (input.priority !== undefined && !Number.isFinite(input.priority)) {
      throw new BridgeError(`field "priority" must be a finite number`);
    }
    const task: Task = {
      id: randomUUID(),
      kind: requireString(input.kind, "kind"),
      title: requireString(input.title, "title"),
      payload: redactRecord(input.payload),
      priority: input.priority ?? 0,
      source: input.source ?? "manual",
      status: "queued",
      createdAt: now(),
      claimedAt: null,
      claimedBy: null,
      finishedAt: null,
      result: null,
    };
    this.#store.state.tasks.push(task);
    this.#store.save();
    return task;
  }

  listTasks(filter: { status?: TaskStatus; kind?: string } = {}): Task[] {
    return this.#store.state.tasks.filter(
      (t) =>
        (filter.status === undefined || t.status === filter.status) &&
        (filter.kind === undefined || t.kind === filter.kind),
    );
  }

  getTask(id: string): Task {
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
    const claimedBy = requireString(worker, "worker");
    const task = this.getTask(id);
    if (task.status !== "queued") {
      throw new BridgeError(`task ${id} is ${task.status}, not queued`, 409);
    }
    task.status = "running";
    task.claimedAt = now();
    task.claimedBy = claimedBy;
    this.#store.save();
    return task;
  }

  /** 结果回填：running/queued 任务写入结果并置 done/failed。 */
  reportResult(id: string, result: TaskResult): Task {
    const task = this.getTask(id);
    if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
      throw new BridgeError(`task ${id} already ${task.status}`, 409);
    }
    task.result = {
      ok: result.ok,
      summary: requireString(result.summary, "summary"),
      artifacts: redactRecord(result.artifacts),
    };
    task.status = result.ok ? "done" : "failed";
    task.finishedAt = now();
    this.#store.save();
    return task;
  }

  cancelTask(id: string): Task {
    const task = this.getTask(id);
    if (task.status !== "queued") {
      throw new BridgeError(`only queued tasks can be cancelled, task is ${task.status}`, 409);
    }
    task.status = "cancelled";
    task.finishedAt = now();
    this.#store.save();
    return task;
  }

  // ---- 微信守护事件 ----

  emitGuardEvent(input: GuardEventInput): GuardEvent {
    const event: GuardEvent = {
      id: randomUUID(),
      name: requireString(input.name, "name"),
      level: input.level ?? "info",
      detail: redactRecord(input.detail),
      createdAt: now(),
      ackedAt: null,
    };
    this.#store.state.guardEvents.push(event);
    this.#store.save();
    return event;
  }

  listGuardEvents(filter: { unackedOnly?: boolean; name?: string } = {}): GuardEvent[] {
    return this.#store.state.guardEvents.filter(
      (e) =>
        (!filter.unackedOnly || e.ackedAt === null) &&
        (filter.name === undefined || e.name === filter.name),
    );
  }

  ackGuardEvent(id: string): GuardEvent {
    const event = this.#store.state.guardEvents.find((e) => e.id === id);
    if (!event) throw new BridgeError(`guard event not found: ${id}`, 404);
    event.ackedAt ??= now();
    this.#store.save();
    return event;
  }

  // ---- 帖子预排队列 ----

  schedulePost(input: PostInput): ScheduledPost {
    const scheduledAt = requireString(input.scheduledAt, "scheduledAt");
    if (Number.isNaN(Date.parse(scheduledAt))) {
      throw new BridgeError(`scheduledAt is not a valid ISO 8601 time: ${scheduledAt}`);
    }
    const post: ScheduledPost = {
      id: randomUUID(),
      platform: requireString(input.platform, "platform"),
      text: requireString(input.text, "text"),
      scheduledAt: new Date(scheduledAt).toISOString(),
      media: input.media ?? [],
      meta: redactRecord(input.meta),
      status: "scheduled",
      createdAt: now(),
      postedAt: null,
      url: null,
    };
    this.#store.state.posts.push(post);
    this.#store.save();
    return post;
  }

  listPosts(filter: { status?: PostStatus; platform?: string } = {}): ScheduledPost[] {
    return this.#store.state.posts
      .filter(
        (p) =>
          (filter.status === undefined || p.status === filter.status) &&
          (filter.platform === undefined || p.platform === filter.platform),
      )
      .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  }

  /** 到点待发的帖子（scheduled 且 scheduledAt <= at），按时间升序。 */
  duePosts(at: Date = new Date()): ScheduledPost[] {
    return this.listPosts({ status: "scheduled" }).filter(
      (p) => Date.parse(p.scheduledAt) <= at.getTime(),
    );
  }

  markPosted(id: string, url?: string): ScheduledPost {
    const post = this.#getPost(id);
    if (post.status !== "scheduled") {
      throw new BridgeError(`post ${id} is ${post.status}, not scheduled`, 409);
    }
    post.status = "posted";
    post.postedAt = now();
    post.url = url ?? null;
    this.#store.save();
    return post;
  }

  cancelPost(id: string): ScheduledPost {
    const post = this.#getPost(id);
    if (post.status !== "scheduled") {
      throw new BridgeError(`only scheduled posts can be cancelled, post is ${post.status}`, 409);
    }
    post.status = "cancelled";
    this.#store.save();
    return post;
  }

  #getPost(id: string): ScheduledPost {
    const post = this.#store.state.posts.find((p) => p.id === id);
    if (!post) throw new BridgeError(`post not found: ${id}`, 404);
    return post;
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
