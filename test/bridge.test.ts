import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BridgeError, WorkflowBridge } from "../src/bridge.ts";

test("task lifecycle: enqueue -> claim-next by priority -> result backfill", () => {
  const bridge = new WorkflowBridge(null);
  const low = bridge.enqueueTask({ kind: "transcribe", title: "low", priority: 1 });
  const high = bridge.enqueueTask({ kind: "transcribe", title: "high", priority: 9 });
  assert.equal(low.status, "queued");

  const claimed = bridge.claimNext("worker-1", "transcribe");
  assert.equal(claimed?.id, high.id);
  assert.equal(claimed?.status, "running");
  assert.equal(claimed?.claimedBy, "worker-1");

  const done = bridge.reportResult(high.id, {
    ok: true,
    summary: "转录完成",
    artifacts: { subtitle: "out.srt" },
  });
  assert.equal(done.status, "done");
  assert.equal(done.result?.summary, "转录完成");
  assert.ok(done.finishedAt);

  assert.throws(() => bridge.reportResult(high.id, { ok: true, summary: "again" }), BridgeError);
  assert.equal(bridge.stats().tasks.done, 1);
  assert.equal(bridge.stats().tasks.queued, 1);
});

test("failed result, cancel rules, unknown id 404", () => {
  const bridge = new WorkflowBridge(null);
  const a = bridge.enqueueTask({ kind: "post", title: "a" });
  bridge.claimTask(a.id, "w");
  assert.equal(bridge.reportResult(a.id, { ok: false, summary: "限流" }).status, "failed");
  assert.throws(() => bridge.cancelTask(a.id), /only queued/);

  const b = bridge.enqueueTask({ kind: "post", title: "b" });
  assert.equal(bridge.cancelTask(b.id).status, "cancelled");
  assert.throws(
    () => bridge.getTask("nope"),
    (err: unknown) => err instanceof BridgeError && err.status === 404,
  );
  assert.equal(bridge.claimNext("w"), null);
});

test("payload secrets are redacted before storage", () => {
  const bridge = new WorkflowBridge(null);
  const task = bridge.enqueueTask({
    kind: "demo",
    title: "t",
    payload: { api_key: "sk-should-not-stay", nested: { access_token: "x", keep: 1 } },
  });
  assert.equal(task.payload["api_key"], "[redacted]");
  assert.deepEqual(task.payload["nested"], { access_token: "[redacted]", keep: 1 });
});

test("guard events: emit, unacked filter, ack idempotent", () => {
  const bridge = new WorkflowBridge(null);
  const e1 = bridge.emitGuardEvent({ name: "wechat.offline", level: "warn", detail: { reason: "timeout" } });
  bridge.emitGuardEvent({ name: "wechat.online" });
  assert.equal(bridge.listGuardEvents({ unackedOnly: true }).length, 2);
  const acked = bridge.ackGuardEvent(e1.id);
  assert.ok(acked.ackedAt);
  assert.equal(bridge.ackGuardEvent(e1.id).ackedAt, acked.ackedAt);
  assert.equal(bridge.stats().guardEvents.unacked, 1);
});

test("post queue: schedule, due ordering, posted backfill, cancel", () => {
  const bridge = new WorkflowBridge(null);
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const p1 = bridge.schedulePost({ platform: "x", text: "到点帖", scheduledAt: past });
  const p2 = bridge.schedulePost({ platform: "x", text: "未来帖", scheduledAt: future });
  assert.deepEqual(bridge.duePosts().map((p) => p.id), [p1.id]);

  const posted = bridge.markPosted(p1.id, "https://example.com/post/1");
  assert.equal(posted.status, "posted");
  assert.equal(posted.url, "https://example.com/post/1");
  assert.equal(bridge.duePosts().length, 0);
  assert.equal(bridge.cancelPost(p2.id).status, "cancelled");
  assert.throws(
    () => bridge.schedulePost({ platform: "x", text: "bad", scheduledAt: "not-a-time" }),
    /ISO 8601/,
  );
});

test("state persists to JSON file and reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-bridge-"));
  const file = join(dir, "bridge.json");
  const first = new WorkflowBridge(file);
  const task = first.enqueueTask({ kind: "demo", title: "persist me" });
  const second = new WorkflowBridge(file);
  assert.equal(second.getTask(task.id).title, "persist me");
});

test("claimTask with empty worker throws and leaves task queued", () => {
  const bridge = new WorkflowBridge(null);
  const task = bridge.enqueueTask({ kind: "demo", title: "t" });
  assert.throws(() => bridge.claimTask(task.id, ""), BridgeError);
  const current = bridge.getTask(task.id);
  assert.equal(current.status, "queued");
  assert.equal(current.claimedBy, null);
  assert.throws(
    () => bridge.enqueueTask({ kind: "demo", title: "t", priority: Number.NaN }),
    BridgeError,
  );
});
