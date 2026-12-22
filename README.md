# workflow-bridge · 工作流对接桥

把几条自动化工作流接到同一个地方的桥：**任务投递 / 状态 / 结果回填**、**微信守护事件**、**帖子预排队列**。
TypeScript 写，零运行时依赖（只用 Node 内置模块），Shell 做胶水，SQL schema 备好等量级上来再迁。

为什么不用 Python：这条线是常驻服务 + CLI + HTTP API，TypeScript 类型把接口钉死、Node 22.6+ 原生跑 `.ts` 不用构建就能上线，cron/守护脚本用 Shell 一行调 CLI。Python 留给数据处理和转录那种生态强项。

## 一句话让 Muse 给你建同款

复制 [docs/prompt.md](docs/prompt.md) 里的提示词发给你的 Muse，它会照着建；不想搓的直接装下面这个开源版。

## 快速开始（小白版）

前置：Node ≥ 22.6（`node -v` 看一下）。不需要 `npm install` 就能跑——运行时零依赖，dev 依赖只给类型检查用。

```bash
git clone https://github.com/sethynebyueliyas33-lab/workflow-bridge.git
cd workflow-bridge
bash install.sh        # 一键安装：查 Node、建数据目录、跑自测、装 workflow-bridge 命令
workflow-bridge doctor # 体检
workflow-bridge serve  # 打开 http://127.0.0.1:8787 就是工作台（统计卡/搜索/分类状态筛选/卡片列表）
```
Windows 用 `powershell -ExecutionPolicy Bypass -File install.ps1`。

## 功能矩阵（空间里呈现的，逐项对应实现）

| 空间呈现 | 实现 | 怎么验 |
|---|---|---|
| 状态卡 | `stats` + 工作台首页真实数据 | `workflow-bridge stats` |
| 私聊/群聊回消息 | `src/assistant.ts` chatReply（BYOK 模型）+ 微信 webhook | 配 `.env` 后 `workflow-bridge assistant chat --text 你好` |
| 查资料/翻译总结 | searchWeb（自备 SEARCH_API_URL）+ chatReply | `workflow-bridge assistant search --text 关键词` |
| 做图 | generateImage（BYOK 生图接口） | `workflow-bridge assistant image --text 一只猫` |
| 定时提醒 | remind/reminders-due（预排队列） | `workflow-bridge assistant remind --to me --text 开会 --at <ISO8601>` |
| 整理文件 | organizeFiles（默认 dry-run） | `workflow-bridge assistant organize --dir ./downloads` |
| 掉线重连/修复记录 | guard emit/ack 台账 + 工作台渲染 | `workflow-bridge repairs` |
| 重复消息不重回 | Dedupe（msgId 去重） | 同 msgId 连发两次 webhook |
| 失败不丢消息 | webhook 失败自动进任务队列重试 | 断开网关发一条，看 `task list` |
| 示例句/上手/FAQ | `src/features.ts`，CLI 与工作台共用 | `workflow-bridge examples` |

微信接入（自备网关扫码、风险说明）见 [docs/wechat.md](docs/wechat.md)。没配密钥的功能会明确报错，不假装能用。

```bash

# 跑测试（37 个用例：任务全生命周期 / 守护事件 / 预排队列 / REST / CLI 端到端 / 限流 / 脱敏 / 清理回收 / 输入校验 / 安全头）
npm test

# 投递一个任务
node src/cli.ts task add --kind transcribe --title "示例视频转录" --priority 5

# worker 领取最高优先级的任务
node src/cli.ts task claim-next --worker worker-1

# 干完回填结果（把 <id> 换成上一步输出的 id）
node src/cli.ts task result <id> --ok --summary "转录完成" --artifacts '{"subtitle":"input.srt"}'

# 微信守护事件
node src/cli.ts guard emit --name wechat.offline --level warn --detail '{"reason":"timeout"}'
node src/cli.ts guard list --unacked

# 预排一帖，到点后查 due，发出后回填链接
node src/cli.ts post add --platform x --text "示例帖" --at 2026-01-01T09:00:00+08:00
node src/cli.ts post due
node src/cli.ts post posted <id> --url https://example.com/post/1

# 全局状态一览
node src/cli.ts stats
```

数据默认落在 `./data/bridge.json`（原子写，进程被杀不写坏），`data/` 已被 `.gitignore` 忽略，绝不进仓库。换路径：`--data /path/to.json` 或环境变量 `BRIDGE_DATA`。

## 起 HTTP API

```bash
node src/cli.ts serve --host 127.0.0.1 --port 8787
curl localhost:8787/health
curl -X POST localhost:8787/api/tasks -H 'content-type: application/json' \
  -d '{"kind":"install-run","title":"装跑示例","source":"cron"}'
curl localhost:8787/api/stats
```

要鉴权就设环境变量 `BRIDGE_TOKEN`（只走环境变量，绝不写进仓库），之后请求带 `Authorization: Bearer <token>`；设了 token 后工作台首页 `/` 同样要鉴权（`/health` 始终开放，方便探活）。完整路由表见 [docs/api.md](docs/api.md)。

### 限流与请求体上限

- 每 IP 固定窗口限流：默认 **300 次/分钟**，超限返回 `429` + `Retry-After` 头；`/health` 豁免。环境变量 `BRIDGE_RATE_LIMIT_MAX` 可改上限，设 `0` 关闭。防的是 token 暴力猜和微信入站被刷爆模型额度。注意反向代理后所有请求同 IP 时按总量计，上限要相应调大。
- 请求体上限 **1MiB**，超限直接 `413`，防大 body 打爆内存（任务/事件都是小 JSON，正常用不到）。
- Bearer token 用恒时比较校验，防时序侧信道逐字猜。

## 三条线怎么对接

| 线 | 投递 | 消费 | 回填 |
|---|---|---|---|
| 任务队列 | `task add` / `POST /api/tasks` | `task claim-next`（按优先级+入队顺序） | `task result --ok/--fail` |
| 微信守护 | `guard emit` / `POST /api/guard/events` | `guard list --unacked` | `guard ack <id>` |
| 帖子预排 | `post add --at <ISO8601>` | `post due`（到点待发） | `post posted <id> --url ...` |

对接约定、状态机、cron/守护脚本接入姿势见 [docs/workflow.md](docs/workflow.md)。

## 安全约定（硬规矩）

- 仓库里**绝无**密钥、订阅链接、真实姓名/学校等个人信息；`.gitignore` 已挡 `.env`、`data/`、`*token*`、`*secret*`、订阅/节点配置。
- 入库前自动脱敏，两层：
  - **字段级**：`payload/detail/meta/artifacts` 里名字带 `key/token/secret/password/auth/cookie/subscription/csrf/otp/signature` 等词元的字段一律打成 `[redacted]`（按词元切分，`mfa_code`/`signing_key` 命中、`author`/`status_code` 不误伤；嵌套对象/数组递归处理），误投递也不会把凭证落盘。
  - **自由文本级**（`redactString`）：任务标题/source/结果摘要、错误消息和日志里夹带的密钥形态也打码——`Bearer xxx`、常见密钥前缀（`sk-`、GitHub/AWS/Slack token 形态）、`api_key=xxx` 这类 key=value、URL 查询参数 `?token=xxx`。普通文本原样保留，不误伤。500 响应只回 `internal error`，细节脱敏后进服务端日志。
- API 默认只听 `127.0.0.1`；要对外先设 `BRIDGE_TOKEN` 再改 host，并确认限流上限够用（见上）。
- 入参全校验：结构化字段必须是对象、枚举/布尔/长度都查，坏形状回 `400` 且不改状态；回填帖子链接只收 http(s)，查询串 token 入库前打码。状态文件落盘 `0600` + 唯一临时名原子替换；文件损坏或形状不对启动时明确报错，不回显内容。所有变更走事务：落盘失败自动回滚内存状态与磁盘保持一致（不出现回 500 但任务已变的分叉、重试不投重复任务）；API 返回的都是深克隆，调用方改返回对象污染不了内部状态。微信入站没带 `msgId` 时无法去重、照常处理，不静默丢消息。
- CI 带密钥扫描，疑似凭证混进提交直接红。

## 运维：过期清理与卡死回收

JSON 状态文件不会无限涨，两个维护动作 CLI 和 REST 都有，建议挂 cron 每天跑一次：

```bash
# 清过保留期的终态数据（默认 30 天）：done/failed/cancelled 任务、已 ack 守护事件、posted/cancelled/failed 帖子
# queued/running 任务、未 ack 事件、scheduled 帖子永不删
node src/cli.ts maintenance prune --retention-days 30
curl -X POST localhost:8787/api/maintenance/prune -H 'content-type: application/json' -d '{"retentionMs":2592000000}'

# 回收卡死的 running 任务：claim 后超过时限没回填结果的退回 queued，worker 死了任务不卡死
node src/cli.ts task reclaim-stale --max-age-minutes 60
curl -X POST localhost:8787/api/tasks/reclaim-stale -H 'content-type: application/json' -d '{"maxAgeMs":3600000}'
```

两个动作都返回实际清理/回收数量，参数非法（负数/NaN）直接报错不执行。

## 目录

```
src/
  types.ts    核心类型（任务/守护事件/预排帖）
  bridge.ts   队列核心：投递、claim、结果回填、due 查询、stats
  server.ts   node:http REST API（零依赖，含限流/鉴权/请求体上限）
  cli.ts      CLI（输出全 JSON，方便脚本消费）
  store.ts    JSON 文件存储（临时文件+rename 原子写）
  redact.ts   入库脱敏（字段级 + 自由文本密钥形态）
  assistant.ts 微信 AI 助手通用层（BYOK，没配密钥明确报错）
  dashboard.ts 工作台首页渲染
  features.ts  功能矩阵/示例句/FAQ（CLI 与工作台共用）
scripts/bridge.sh   Shell 胶水：cron/守护一行调用
sql/schema.sql      可选 SQL 数据层镜像（迁 SQLite/Postgres 时用）
test/               node:test 用例（核心/REST/CLI）
examples/demo.ts    最小对接示例
docs/               工作流对接说明 + API 路由表
```

## 开发

```bash
npm ci             # 只装 typescript + @types/node（类型检查/构建用，版本由 package-lock.json 锁定）
npm run typecheck
npm run build      # 输出 dist/（含 .d.ts）
npm test
```

## 路线图

- [ ] SQLite 存储后端（按 `sql/schema.sql`），JSON 存储保留作默认
- [x] 任务超时回收（running 太久自动回 queued，`task reclaim-stale`）
- [x] 过期清理（终态数据过保留期自动清，`maintenance prune`）
- [x] API 限流 + 自由文本脱敏
- [ ] 守护事件 webhook 推送（替代轮询 `guard list --unacked`）
- [ ] 预排队列冲突检测（同一平台同一时段多帖提醒）
