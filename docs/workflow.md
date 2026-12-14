# 工作流对接说明

这座桥只做一件事：让各条自动化线**投递、领取、回填**走同一套接口，不再各写各的状态文件。
它不执行任务本身——执行还是各线自己的事，桥只管队列和状态。

## 三条线

### 1. 任务队列（投递 / 状态 / 结果回填）

状态机：`queued → running → done | failed`，`queued → cancelled`。

- **投递**：任何线（cron、侧聊、脚本）`task add --kind <类型> --title <标题>`。
  `kind` 是路由键，worker 按 kind 领取，互不抢活。`priority` 大的先跑，同优先级先入队先跑。
  `source` 记来源线标识（如 cron 名），只写线名，不写个人信息。
- **领取**：worker 轮询 `task claim-next --worker <自己名字> --kind <类型>`，
  没活返回 `null`（API 是 204）。claim 即置 `running` 并记 `claimedBy/claimedAt`，防重复执行。
- **回填**：干完 `task result <id> --ok --summary "..." --artifacts '{...}'`；
  失败 `--fail` 并在 summary 写清卡点。已终态的任务重复回填会报 409，防覆盖。
- **查状态**：`task list --status running` / `stats` 一眼看全。

### 2. 微信守护事件

守护进程只管 emit，不等回复：`guard emit --name wechat.offline --level warn --detail '{...}'`。
消费方（汇报线）轮询 `guard list --unacked`，处理完 `guard ack <id>`（幂等，重复 ack 不报错）。
约定事件名：`wechat.online` / `wechat.offline` / `wechat.message-dropped` / `wechat.queue-recovered`，新事件先在这里登记再用。

### 3. 帖子预排队列

`post add --platform x --text "..." --at <ISO8601 带时区>` 入队；
发布线每轮先查 `post due`（到点且未发，按时间升序），发出后 `post posted <id> --url <链接>` 回填，
不发了 `post cancel <id>`。桥只排队，不代替平台原生预排——真正发布动作仍由发布线执行并验回。

## 接入姿势

- **cron / Shell 脚本**：用胶水层 `scripts/bridge.sh task add ...`，输出 JSON，`jq` 直接取字段。
- **常驻服务 / 跨机**：`node src/cli.ts serve` 起 API，`BRIDGE_TOKEN` 鉴权，默认只听本机。
- **同机 TS 代码**：`import { WorkflowBridge } from "./src/index.ts"` 直接调，见 `examples/demo.ts`。
- **数据文件**：默认 `./data/bridge.json`，多线共用同一个文件才对接得上；
  各线用 `--data`/`BRIDGE_DATA` 指到同一路径。量级上来按 `sql/schema.sql` 迁 SQL，接口不变。

## 硬规矩

1. 密钥、订阅链接、真实姓名/学校**绝不**进 payload、绝不进仓库；入库脱敏只是兜底，不是许可证。
2. 任务 summary 写结论和证据（产物路径/链接/卡点），不写过程流水账。
3. claim 了就必须回填结果（成功或失败），不许领取后消失——`stats` 里 running 长期不降就是有人失联。
4. 守护事件 detail 只写机器状态（原因、耗时、队列长度），不写聊天内容原文。
