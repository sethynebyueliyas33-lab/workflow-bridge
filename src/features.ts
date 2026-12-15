/** 空间里呈现的每个功能，在这里都有真实数据/实现，CLI 与工作台页面共用同一份。 */
export const CAPABILITIES = [
  { id: "status", title: "状态卡", plain: "一眼看清任务、守护事件、预排帖各有多少", how: "workflow-bridge stats / 打开工作台首页" },
  { id: "tasks", title: "任务投递与回填", plain: "把活投进队列，worker 领取，干完回填结果", how: "workflow-bridge task add/claim-next/result" },
  { id: "guard", title: "微信守护事件", plain: "掉线、异常先记事件，处理完确认，留下修复记录", how: "workflow-bridge guard emit/list/ack" },
  { id: "repairs", title: "最近修复记录", plain: "已确认的守护事件就是修复台账", how: "workflow-bridge repairs" },
  { id: "posts", title: "帖子预排", plain: "帖子先排队，到点查 due，发出回填链接", how: "workflow-bridge post add/due/posted" },
  { id: "examples", title: "一键复制示例句", plain: "照着示例句改几个字就能用", how: "workflow-bridge examples" },
  { id: "onboarding", title: "三步上手", plain: "装好、体检、投第一个任务", how: "bash install.sh && workflow-bridge doctor" },
  { id: "faq", title: "常见问题", plain: "装不上、端口占用、数据在哪，一问一答", how: "workflow-bridge faq" },
] as const;

export const EXAMPLES = [
  { say: "帮我把这个视频转成字幕", run: 'workflow-bridge task add --kind transcribe --title "示例视频转录" --priority 5' },
  { say: "看看现在有多少活没干完", run: "workflow-bridge stats" },
  { say: "微信掉线了，先记一笔", run: 'workflow-bridge guard emit --name wechat.offline --level warn --detail \'{"reason":"timeout"}\'' },
  { say: "最近修好了什么", run: "workflow-bridge repairs" },
  { say: "这帖明天早上九点发", run: 'workflow-bridge post add --platform x --text "示例帖" --at 2026-01-01T09:00:00+08:00' },
  { say: "到点的帖有哪些", run: "workflow-bridge post due" },
] as const;

export const ONBOARDING = [
  { step: 1, title: "安装", run: "git clone https://github.com/sethynebyueliyas33-lab/workflow-bridge.git && cd workflow-bridge && bash install.sh" },
  { step: 2, title: "体检", run: "workflow-bridge doctor" },
  { step: 3, title: "投第一个任务并打开工作台", run: 'workflow-bridge task add --kind demo --title "第一个任务" && workflow-bridge serve' },
] as const;

export const FAQ = [
  { q: "需要装什么？", a: "只要 Node ≥ 22.6。运行时零依赖，install.sh 会检查版本、建数据目录、跑自测。" },
  { q: "数据存在哪？会不会上传？", a: "默认 ./data/bridge.json，只存本机，已被 .gitignore 忽略，不进仓库。" },
  { q: "端口 8787 被占了怎么办？", a: "workflow-bridge serve --port 8790，换一个端口即可（8788 是 Freebie Radar 的，别占）。" },
  { q: "怎么接自己的微信守护/定时任务？", a: "守护脚本一行调 CLI：workflow-bridge guard emit --name wechat.offline；或 POST /api/guard/events。见 docs/workflow.md。" },
  { q: "密钥会不会被记进数据文件？", a: "不会。payload/detail 里名字带 key/token/secret/password/cookie 等字段入库前自动打成 [redacted]。" },
  { q: "能对外网开放吗？", a: "默认只听 127.0.0.1。要对外先设环境变量 BRIDGE_TOKEN 再改 --host。" },
] as const;
