# 微信接入（自备网关，扫码登录你自己的账号）

本仓库不存微信凭证、不代登录。接入方式是标准 webhook，你选任意微信网关
（自建 agent-wechat / 企业微信机器人 / 其他合规通道），在网关侧扫码登录你自己的账号，然后：

1. 网关收到消息 → POST 到本服务：
   `POST http://127.0.0.1:8787/api/wechat/incoming`
   body：`{"msgId":"唯一ID","from":"发送者标识","text":"消息内容"}`
   - `msgId` 去重：同一条重复推送只回一次。
   - 回复失败（模型/网关异常）自动进任务队列 `kind=wechat-send`，不丢消息，worker 重试。
2. 本服务发消息 → POST 到你的网关：`.env` 里设 `WECHAT_GATEWAY_URL`，
   body：`{"to":"接收者标识","text":"内容"}`，网关负责真正发出。
3. 守护事件：网关掉线/重连时调
   `workflow-bridge guard emit --name wechat.offline --level warn`
   处理完 `workflow-bridge guard ack <id>`，即成为工作台「最近修复记录」。
4. 定时提醒：`workflow-bridge assistant remind --to <标识> --text "开会" --at 2026-01-01T09:00:00+08:00`，
   定时任务每分钟跑 `workflow-bridge assistant reminders-due`，到点经网关发出。

风险说明：个人微信自动化有封号风险，请用小号、控制频率、遵守平台规则；
企业场景建议走企业微信官方通道。模型/生图/搜索均为 BYOK，费用在你自己的密钥账单上。
