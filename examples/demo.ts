/** 最小对接示例：node examples/demo.ts（纯内存，不落盘） */
import { WorkflowBridge } from "../src/index.ts";

const bridge = new WorkflowBridge(null);

// 1. 投递任务
const task = bridge.enqueueTask({
  kind: "transcribe",
  title: "示例视频转录",
  source: "demo",
  priority: 5,
  payload: { file: "input.mp4" },
});

// 2. worker 领取
const claimed = bridge.claimNext("worker-1", "transcribe");
console.log("claimed:", claimed?.id === task.id);

// 3. 结果回填
bridge.reportResult(task.id, {
  ok: true,
  summary: "转录完成",
  artifacts: { subtitle: "input.srt" },
});

// 4. 微信守护事件 + 预排帖
bridge.emitGuardEvent({ name: "wechat.online" });
bridge.schedulePost({
  platform: "x",
  text: "示例预排帖",
  scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
});

console.log(JSON.stringify(bridge.stats(), null, 2));
