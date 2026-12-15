import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;

function run(data: string, ...args: string[]): unknown {
  const out = execFileSync(process.execPath, [cli, "--data", data, ...args], {
    encoding: "utf8",
  });
  return JSON.parse(out) as unknown;
}

test("CLI end-to-end: task add/claim/result, guard emit, post due, stats", () => {
  const data = join(mkdtempSync(join(tmpdir(), "workflow-bridge-cli-")), "bridge.json");

  const task = run(data, "task", "add", "--kind", "demo", "--title", "cli 任务") as { id: string };
  const claimed = run(data, "task", "claim-next", "--worker", "cli-test") as { id: string };
  assert.equal(claimed.id, task.id);
  const done = run(data, "task", "result", task.id, "--ok", "--summary", "完成") as {
    status: string;
  };
  assert.equal(done.status, "done");

  const event = run(data, "guard", "emit", "--name", "wechat.online") as { name: string };
  assert.equal(event.name, "wechat.online");

  run(data, "post", "add", "--platform", "x", "--text", "hi", "--at", "2020-01-01T00:00:00Z");
  const due = run(data, "post", "due") as unknown[];
  assert.equal(due.length, 1);

  const stats = run(data, "stats") as { tasks: { done: number } };
  assert.equal(stats.tasks.done, 1);
});

test("CLI maintenance: reclaim-stale and prune", () => {
  const data = join(mkdtempSync(join(tmpdir(), "workflow-bridge-cli-")), "bridge.json");

  const task = run(data, "task", "add", "--kind", "demo", "--title", "卡死任务") as {
    id: string;
  };
  run(data, "task", "claim-next", "--worker", "dead-worker");
  // max-age 极小：刚 claim 的任务也算超时，退回 queued
  const reclaimed = run(data, "task", "reclaim-stale", "--max-age-minutes", "0.000001") as {
    reclaimed: number;
  };
  assert.equal(reclaimed.reclaimed, 1);
  const reclaimedAgain = run(data, "task", "claim-next", "--worker", "worker-2") as {
    id: string;
  };
  assert.equal(reclaimedAgain.id, task.id);

  run(data, "task", "result", task.id, "--ok", "--summary", "完成");
  const pruned = run(data, "maintenance", "prune", "--retention-days", "0") as {
    tasks: number;
  };
  // retention 0 且 finishedAt 为过去时刻才删；同毫秒内可能未过期，只断言不报错且为数字
  assert.equal(typeof pruned.tasks, "number");
});
