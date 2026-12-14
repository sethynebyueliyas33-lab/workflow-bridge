/** 工作流对接桥的核心类型。全部为可擦除类型语法，可被 Node 原生 type-stripping 直接运行。 */

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface TaskInput {
  /** 任务类型，如 transcribe / install-run / post / guard-check */
  kind: string;
  title: string;
  payload?: Record<string, unknown>;
  /** 优先级，越大越先被 claim，默认 0 */
  priority?: number;
  /** 来源线标识，如 cron 名 / 侧聊名（不要写个人信息） */
  source?: string;
}

export interface TaskResult {
  ok: boolean;
  summary: string;
  /** 产物路径/链接等结构化回填 */
  artifacts?: Record<string, unknown>;
}

export interface Task {
  id: string;
  kind: string;
  title: string;
  payload: Record<string, unknown>;
  priority: number;
  source: string;
  status: TaskStatus;
  createdAt: string;
  claimedAt: string | null;
  claimedBy: string | null;
  finishedAt: string | null;
  result: TaskResult | null;
}

export type GuardEventLevel = "info" | "warn" | "error";

export interface GuardEventInput {
  /** 事件名，如 wechat.online / wechat.offline / wechat.message-dropped */
  name: string;
  level?: GuardEventLevel;
  detail?: Record<string, unknown>;
}

export interface GuardEvent {
  id: string;
  name: string;
  level: GuardEventLevel;
  detail: Record<string, unknown>;
  createdAt: string;
  ackedAt: string | null;
}

export type PostStatus = "scheduled" | "posted" | "cancelled" | "failed";

export interface PostInput {
  /** 目标平台标识，如 x / threads / wechat-moments */
  platform: string;
  text: string;
  /** ISO 8601 预定发布时间 */
  scheduledAt: string;
  media?: string[];
  meta?: Record<string, unknown>;
}

export interface ScheduledPost {
  id: string;
  platform: string;
  text: string;
  scheduledAt: string;
  media: string[];
  meta: Record<string, unknown>;
  status: PostStatus;
  createdAt: string;
  postedAt: string | null;
  /** 发布后回填的帖子链接 */
  url: string | null;
}

export interface BridgeState {
  tasks: Task[];
  guardEvents: GuardEvent[];
  posts: ScheduledPost[];
}

export interface BridgeStats {
  tasks: Record<TaskStatus, number>;
  guardEvents: { total: number; unacked: number };
  posts: Record<PostStatus, number>;
}
