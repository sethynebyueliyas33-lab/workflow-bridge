import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowBridge } from "../src/bridge.ts";
import { dashboardHtml } from "../src/dashboard.ts";
import { CAPABILITIES, EXAMPLES, FAQ, ONBOARDING } from "../src/features.ts";
import { chatReply, configFromEnv, Dedupe, generateImage, organizeFiles, searchWeb } from "../src/assistant.ts";

test("空间功能逐项有实现数据", () => {
  assert.ok(CAPABILITIES.length >= 8 && EXAMPLES.length >= 5 && FAQ.length >= 5 && ONBOARDING.length === 3);
});

test("工作台渲染真实状态与修复记录", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-"));
  const bridge = new WorkflowBridge(join(dir, "data.json"));
  bridge.enqueueTask({ kind: "demo", title: "t" });
  const ev = bridge.emitGuardEvent({ name: "wechat.offline", level: "warn" });
  bridge.ackGuardEvent(ev.id);
  const html = dashboardHtml(bridge);
  assert.match(html, /总盘点/); assert.match(html, /搜名称、用途、话术/); assert.match(html, /全部状态/); assert.match(html, /data-cat=/); assert.match(html, /wechat\.offline/);
  assert.match(html, /github\.com\/sethynebyueliyas33-lab\/workflow-bridge/);
});

test("assistant BYOK：没配密钥明确报错，配了走接口", async () => {
  await assert.rejects(() => chatReply(configFromEnv({}), [{ role: "user", content: "hi" }]), /ASSISTANT_API_KEY/);
  const fake = async () => new Response(JSON.stringify({ choices: [{ message: { content: "你好" } }] }), { status: 200 });
  const cfg = configFromEnv({ ASSISTANT_API_KEY: "test" });
  assert.equal(await chatReply(cfg, [{ role: "user", content: "hi" }], fake as never), "你好");
  const fakeImg = async () => new Response(JSON.stringify({ data: [{ url: "https://example.com/a.png" }] }), { status: 200 });
  assert.match(await generateImage(cfg, "cat", fakeImg as never), /a\.png/);
  await assert.rejects(() => searchWeb(cfg, "x"), /SEARCH_API_URL/);
});

test("去重与整理文件", () => {
  const d = new Dedupe();
  assert.equal(d.check("1"), true); assert.equal(d.check("1"), false);
  const dir = mkdtempSync(join(tmpdir(), "org-"));
  writeFileSync(join(dir, "a.txt"), "x"); writeFileSync(join(dir, "b.png"), "y");
  const plan = organizeFiles(dir, false);
  assert.equal(plan.length, 2); assert.equal(existsSync(join(dir, "a.txt")), true);
  organizeFiles(dir, true);
  assert.equal(existsSync(join(dir, "txt", "a.txt")), true);
});
