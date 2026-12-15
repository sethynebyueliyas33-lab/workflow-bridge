# HTTP API 路由表

Base：`http://127.0.0.1:8787`（`BRIDGE_HOST`/`BRIDGE_PORT` 可改）。
设了 `BRIDGE_TOKEN` 时，除 `/health` 外都要带 `Authorization: Bearer <token>`。
请求/响应全 JSON；错误形如 `{"error":"..."}`，状态码 400 参数错 / 401 未鉴权 / 404 不存在 / 409 状态冲突 / 413 请求体超 1MiB / 429 限流。
每 IP 限流默认 300 次/分钟（`/health` 豁免），`BRIDGE_RATE_LIMIT_MAX` 可改、设 0 关闭；超限返回 429 + `Retry-After`。反向代理后所有请求同 IP 时按总量计。
入库与日志自动脱敏：密钥字段、Bearer/sk- 等形态、URL 查询参数里的 token 一律打码；500 只回 `internal error`，细节脱敏后进服务端日志。

## 通用

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活检查（免鉴权） |
| GET | `/api/stats` | 三条线计数一览 |

## 任务队列

| 方法 | 路径 | Body | 说明 |
|---|---|---|---|
| POST | `/api/tasks` | `{kind,title,payload?,priority?,source?}` | 投递，201 返回任务 |
| GET | `/api/tasks?status=&kind=` | — | 列表过滤 |
| GET | `/api/tasks/:id` | — | 单个任务 |
| POST | `/api/tasks/claim-next` | `{worker,kind?}` | 领取最高优先级；无活 204 |
| POST | `/api/tasks/:id/claim` | `{worker}` | 领取指定任务 |
| POST | `/api/tasks/:id/result` | `{ok,summary,artifacts?}` | 结果回填 → done/failed |
| POST | `/api/tasks/:id/cancel` | — | 取消 queued 任务 |
| POST | `/api/tasks/reclaim-stale` | `{maxAgeMs}` | 超时 running 任务退回 queued（worker 死了不卡死） |
| POST | `/api/maintenance/prune` | `{retentionMs?}` | 清理过保留期终态数据，默认 30 天；活跃数据永不删 |

## 微信守护事件

| 方法 | 路径 | Body | 说明 |
|---|---|---|---|
| POST | `/api/guard/events` | `{name,level?,detail?}` | emit，201 |
| GET | `/api/guard/events?unacked=1&name=` | — | 列表过滤 |
| POST | `/api/guard/events/:id/ack` | — | 确认处理（幂等） |

## 帖子预排队列

| 方法 | 路径 | Body | 说明 |
|---|---|---|---|
| POST | `/api/posts` | `{platform,text,scheduledAt,media?,meta?}` | 预排，201；`scheduledAt` 为 ISO 8601 |
| GET | `/api/posts?status=&platform=` | — | 列表（按预定时间升序） |
| GET | `/api/posts/due` | — | 到点待发 |
| POST | `/api/posts/:id/posted` | `{url?}` | 已发布回填 |
| POST | `/api/posts/:id/cancel` | — | 取消预排 |
