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

test("redactString masks credential shapes in free text, keeps normal text", async () => {
  const { redactString } = await import("../src/redact.ts");
  assert.equal(redactString("Authorization: Bearer abcdefgh12345678"), "Authorization: Bearer [redacted]");
  assert.equal(redactString("key is sk-abcdefgh12345678"), "key is [redacted]");
  assert.equal(redactString("api_key=supersecretvalue&x=1"), "api_key=[redacted]&x=1");
  assert.equal(redactString("https://example.com/cb?token=abc123&next=/home"), "https://example.com/cb?token=[redacted]&next=/home");
  assert.equal(redactString("普通标题 token 讨论"), "普通标题 token 讨论");
  const bridge = new WorkflowBridge(null);
  const task = bridge.enqueueTask({ kind: "demo", title: "用 Bearer abcdefgh12345678 调接口" });
  assert.equal(task.title, "用 Bearer [redacted] 调接口");
});

test("redactString masks _id-suffixed credential assignments, keeps token_type", async () => {
  const { redactString } = await import("../src/redact.ts");
  // aws_access_key_id 是规范 AWS 凭证名；夹在自由文本里时旧版词干后
  // 紧跟 _id= 对不上 =，整串原样落盘/进日志。
  assert.equal(
    redactString("note aws_access_key_id=abc123value end"),
    "note aws_access_key_id=[redacted] end",
  );
  assert.equal(redactString("api_key_id=abc123value"), "api_key_id=[redacted]");
  assert.equal(redactString("accessKeyId=abc123value"), "accessKeyId=[redacted]");
  assert.equal(redactString("token_type=bearer"), "token_type=bearer");
  assert.equal(redactString("author_id=ann monkey_id=see"), "author_id=ann monkey_id=see");
});

test("redactString masks camelCase compound and hash/value credential assignments", async () => {
  const { redactString } = await import("../src/redact.ts");
  // 结构化字段判定认驼峰（authToken/apiSecret 命中），自由文本旧版词干后
  // 紧跟 Token/Secret/Hash/Value 对不上 =，整串原样落盘/进日志。
  for (const key of ["authToken", "idToken", "bearerToken", "sessionToken", "apiSecret", "appSecret", "passwordHash", "tokenValue", "secret_value"]) {
    assert.equal(redactString(`${key}=abc123value`), `${key}=[redacted]`, key);
  }
  assert.equal(
    redactString("token_count=5 status_code=200 author=ann monkey=see"),
    "token_count=5 status_code=200 author=ann monkey=see",
  );
});

test("pruneExpired removes old terminal data, keeps active work", () => {
  const bridge = new WorkflowBridge(null);
  const done = bridge.enqueueTask({ kind: "demo", title: "done" });
  bridge.claimTask(done.id, "w");
  bridge.reportResult(done.id, { ok: true, summary: "ok" });
  const queued = bridge.enqueueTask({ kind: "demo", title: "queued" });
  const acked = bridge.emitGuardEvent({ name: "wechat.online" });
  bridge.ackGuardEvent(acked.id);
  bridge.emitGuardEvent({ name: "wechat.offline" });
  const posted = bridge.schedulePost({ platform: "x", text: "old", scheduledAt: new Date().toISOString() });
  bridge.markPosted(posted.id, "https://example.com/1");
  bridge.schedulePost({ platform: "x", text: "future", scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });

  const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
  assert.deepEqual(bridge.pruneExpired({ at: later }), { tasks: 1, guardEvents: 1, posts: 1 });
  assert.equal(bridge.getTask(queued.id).status, "queued");
  assert.equal(bridge.listGuardEvents({ unackedOnly: true }).length, 1);
  assert.equal(bridge.listPosts({ status: "scheduled" }).length, 1);
  assert.throws(() => bridge.pruneExpired({ retentionMs: -1 }), BridgeError);
});

test("reclaimStaleRunning returns stuck tasks to queued", () => {
  const bridge = new WorkflowBridge(null);
  const task = bridge.enqueueTask({ kind: "demo", title: "stuck" });
  bridge.claimTask(task.id, "dead-worker");
  assert.equal(bridge.reclaimStaleRunning(60_000), 0);
  const later = new Date(Date.now() + 61_000);
  assert.equal(bridge.reclaimStaleRunning(60_000, later), 1);
  const current = bridge.getTask(task.id);
  assert.equal(current.status, "queued");
  assert.equal(current.claimedBy, null);
  assert.equal(bridge.claimNext("worker-2")?.id, task.id);
  assert.throws(() => bridge.reclaimStaleRunning(0), BridgeError);
});

test("redact masks other credential prefixes and nested structures", async () => {
  const { redact, redactString } = await import("../src/redact.ts");
  // 拼接构造假值，避免 CI 密钥扫描把测试字面量误报
  const fakes = [
    "ghp_" + "A".repeat(24),
    "github_pat_" + "B".repeat(24),
    "AKIA" + "C".repeat(16),
    "xoxb-" + "1234567890abcd",
  ];
  for (const fake of fakes) {
    assert.equal(redactString(`leaked ${fake} end`), "leaked [redacted] end");
  }
  assert.deepEqual(
    redact({ nested: [{ apiToken: "x", note: "ok" }], count: 3, flag: true, nil: null }),
    { nested: [{ apiToken: "[redacted]", note: "ok" }], count: 3, flag: true, nil: null },
  );
});

test("redact tokenizes keys: mfa_code/csrf/signature/otp/pin caught, lookalikes kept", async () => {
  const { redact, redactString } = await import("../src/redact.ts");
  assert.deepEqual(
    redact({
      mfa_code: "123456", verification_code: "654321", csrf: "abc",
      signature: "sig", otp: "111", pin: "2222", signing_key: "k",
      author: "ann", monkey: "see", status_code: 200, keyboard: "us",
    }),
    {
      mfa_code: "[redacted]", verification_code: "[redacted]", csrf: "[redacted]",
      signature: "[redacted]", otp: "[redacted]", pin: "[redacted]",
      signing_key: "[redacted]",
      author: "ann", monkey: "see", status_code: 200, keyboard: "us",
    },
  );
  assert.equal(
    redactString("mfa_code=123456 csrf=abc123 author=ann monkey=see"),
    "mfa_code=[redacted] csrf=[redacted] author=ann monkey=see",
  );
  // Stripe 形态下划线分隔，通用 sk- 前缀抓不到（拼接假值避 CI 密钥扫描）
  assert.equal(redactString("leaked " + "sk_live_" + "A".repeat(16) + " end"), "leaked [redacted] end");
  const jwt = "eyJ" + "A".repeat(12) + "." + "B".repeat(12) + "." + "C".repeat(12);
  assert.equal(redactString(`leaked ${jwt} end`), "leaked [redacted] end");
});

test("redactString masks multi-segment prefixed credential assignments", async () => {
  const { redactString } = await import("../src/redact.ts");
  assert.equal(
    redactString("note=aws_secret_access_key=abc123value"),
    "note=aws_secret_access_key=[redacted]",
  );
  assert.equal(
    redactString("gcp_service_account_key=abc123value db_password=hunter2value oauth=abc123value"),
    "gcp_service_account_key=[redacted] db_password=[redacted] oauth=[redacted]",
  );
  assert.equal(
    redactString("author=ann monkey=see status_code=200 file_name=report token_count=5"),
    "author=ann monkey=see status_code=200 file_name=report token_count=5",
  );
});

test("redactString masks embedded bearer/jwt/subscribe and URL userinfo passwords", async () => {
  const { redactString } = await import("../src/redact.ts");
  // 字段级判定认 bearer/jwt/subscribe，自由文本赋值形态此前漏这三个词干
  assert.equal(redactString("note bearer=abc123value"), "note bearer=[redacted]");
  assert.equal(redactString("note jwt=abc123value"), "note jwt=[redacted]");
  assert.equal(redactString("x subscribe=abc123value"), "x subscribe=[redacted]");
  // DSN/嵌套链接的 userinfo 密码：只打码密码，host:port 无 @ 不误伤
  assert.equal(
    redactString("dsn postgres://svc:s3cretpw@db.example.com:5432/app"),
    "dsn postgres://svc:[redacted]@db.example.com:5432/app",
  );
  assert.equal(
    redactString("see https://example.com:8443/path@home"),
    "see https://example.com:8443/path@home",
  );
});

test("redact catches db_pass / seed_phrase / mnemonic, keeps random_seed and passengers", async () => {
  const { redact, redactString } = await import("../src/redact.ts");
  assert.deepEqual(
    redact({
      db_pass: "hunter2", seed_phrase: "alpha bravo", recovery_phrase: "charlie delta",
      mnemonic: "echo foxtrot", dbpassphrase: "hunter2",
      random_seed: 42, passengers: 2, pass_rate: "90%",
    }),
    {
      db_pass: "[redacted]", seed_phrase: "[redacted]", recovery_phrase: "[redacted]",
      mnemonic: "[redacted]", dbpassphrase: "[redacted]",
      random_seed: 42, passengers: 2, pass_rate: "90%",
    },
  );
  assert.equal(
    redactString("db_pass=hunter2 seed_phrase=alpha mnemonic=echo passengers=2 random_seed=42"),
    "db_pass=[redacted] seed_phrase=[redacted] mnemonic=[redacted] passengers=2 random_seed=42",
  );
});

test("redact keeps __proto__ as own data property, prototype untouched", async () => {
  const { redact } = await import("../src/redact.ts");
  const payload = JSON.parse(
    '{"__proto__":{"polluted":1,"api_key":"x"},"constructor":{"prototype":2},"keep":3}',
  ) as Record<string, unknown>;
  const out = redact(payload) as Record<string, unknown>;
  // 键原样保留（落盘 JSON 里不消失），里面的密钥照样打码
  assert.equal(Object.hasOwn(out, "__proto__"), true);
  assert.deepEqual(out["__proto__"], { polluted: 1, api_key: "[redacted]" });
  assert.equal(JSON.parse(JSON.stringify(out))["__proto__"].polluted, 1);
  // 结果对象与全局 Object.prototype 都没被污染
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  assert.equal(out["keep"], 3);
});

test("redact truncates cyclic / deeply nested payloads instead of stack overflow", async () => {
  const { redact } = await import("../src/redact.ts");
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic["self"] = cyclic;
  const outCyclic = redact(cyclic);
  assert.match(JSON.stringify(outCyclic), /\[truncated\]/);

  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 1000; i++) deep = { n: deep };
  const outDeep = redact(deep);
  assert.match(JSON.stringify(outDeep), /\[truncated\]/);

  // 正常浅层结构不受截断影响
  assert.deepEqual(redact({ a: { b: { c: [1, "ok"] } } }), { a: { b: { c: [1, "ok"] } } });
});

test("prune/reclaim reject non-finite parameters", () => {
  const bridge = new WorkflowBridge(null);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.throws(() => bridge.pruneExpired({ retentionMs: bad }), BridgeError);
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
    assert.throws(() => bridge.reclaimStaleRunning(bad), BridgeError);
  }
  // retentionMs=0 合法：只清已过期的终态，活跃数据不动
  const queued = bridge.enqueueTask({ kind: "demo", title: "keep" });
  assert.deepEqual(bridge.pruneExpired({ retentionMs: 0 }), {
    tasks: 0,
    guardEvents: 0,
    posts: 0,
  });
  assert.equal(bridge.getTask(queued.id).status, "queued");
});

test("prune/reclaim/due reject an invalid at Date instead of acting on NaN", () => {
  const bridge = new WorkflowBridge(null);
  const running = bridge.enqueueTask({ kind: "demo", title: "running" });
  bridge.claimTask(running.id, "w");
  const posted = bridge.schedulePost({
    platform: "x",
    text: "old",
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  });
  bridge.markPosted(posted.id);
  const bad = new Date(Number.NaN);
  // NaN 截止线曾让 prune 删光终态、reclaim 无条件回收、due 静默为空
  assert.throws(() => bridge.pruneExpired({ at: bad }), BridgeError);
  assert.throws(() => bridge.reclaimStaleRunning(60_000, bad), BridgeError);
  assert.throws(() => bridge.duePosts(bad), BridgeError);
  assert.equal(bridge.getTask(running.id).status, "running");
  assert.equal(bridge.listPosts().length, 1);
});

test("input validation: bad shapes rejected, state untouched", async () => {
  const bridge = new WorkflowBridge(null);
  assert.throws(
    () => bridge.enqueueTask({ kind: "demo", title: "t", payload: [] as never }),
    BridgeError,
  );
  assert.throws(
    () => bridge.enqueueTask({ kind: "demo", title: "t", source: 42 as never }),
    BridgeError,
  );
  assert.throws(() => bridge.enqueueTask(null as never), BridgeError);
  assert.throws(
    () => bridge.enqueueTask({ kind: "x".repeat(129), title: "t" }),
    /exceeds 128/,
  );
  const task = bridge.enqueueTask({ kind: "demo", title: "t" });
  bridge.claimTask(task.id, "w");
  assert.throws(
    () => bridge.reportResult(task.id, { ok: "yes" as never, summary: "s" }),
    /"ok" must be a boolean/,
  );
  assert.equal(bridge.getTask(task.id).status, "running");
  assert.throws(
    () => bridge.emitGuardEvent({ name: "x", level: "fatal" as never }),
    /"level"/,
  );
  assert.throws(
    () =>
      bridge.schedulePost({
        platform: "x",
        text: "t",
        scheduledAt: new Date().toISOString(),
        media: [123 as never],
      }),
    /"media"/,
  );
  assert.throws(() => bridge.listTasks({ status: "bogus" as never }), /invalid task status/);
  assert.throws(() => bridge.listPosts({ status: "bogus" as never }), /invalid post status/);

  const post = bridge.schedulePost({
    platform: "x",
    text: "t",
    scheduledAt: new Date().toISOString(),
  });
  assert.throws(() => bridge.markPosted(post.id, "javascript:alert(1)"), /http\(s\)/);
  assert.equal(bridge.listPosts({ status: "scheduled" }).length, 1);
  const posted = bridge.markPosted(post.id, "https://example.com/p/1?token=supersecretvalue");
  assert.ok(!posted.url?.includes("supersecretvalue"));
  // userinfo 密码 redactString 抓不到：回填链接入库前整段剥掉
  const post2 = bridge.schedulePost({
    platform: "x",
    text: "t2",
    scheduledAt: new Date().toISOString(),
  });
  const posted2 = bridge.markPosted(post2.id, "https://user:hunter2value@example.com/p/2");
  assert.equal(posted2.url, "https://example.com/p/2");

  const { Dedupe } = await import("../src/assistant.ts");
  const dedupe = new Dedupe();
  assert.equal(dedupe.check(""), true);
  assert.equal(dedupe.check("m1"), true);
  assert.equal(dedupe.check("m1"), false);
});

test("store: corrupt or misshapen state file fails clearly, save is 0600", async () => {
  const { writeFileSync, statSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "workflow-bridge-"));
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{not json", "utf8");
  assert.throws(() => new WorkflowBridge(bad), /not valid JSON/);
  const misshapen = join(dir, "shape.json");
  writeFileSync(misshapen, JSON.stringify({ tasks: {} }), "utf8");
  assert.throws(() => new WorkflowBridge(misshapen), /"tasks" must be an array/);
  // 顶层非对象：null 不许抛 TypeError，数组/标量不许当空状态静默加载后被 save 覆盖
  for (const [name, content] of [["null.json", "null"], ["arr.json", "[]"], ["str.json", '"x"'], ["num.json", "42"]] as const) {
    const file = join(dir, name);
    writeFileSync(file, content, "utf8");
    assert.throws(() => new WorkflowBridge(file), /must contain a JSON object/);
  }
  const nullEntry = join(dir, "null-entry.json");
  writeFileSync(nullEntry, JSON.stringify({ tasks: [null] }), "utf8");
  assert.throws(() => new WorkflowBridge(nullEntry), /"tasks" must contain only objects/);
  // 超限状态文件：稀疏文件造 >64MiB，不整读进内存就明确报错
  const { truncateSync } = await import("node:fs");
  const huge = join(dir, "huge.json");
  writeFileSync(huge, "{}", "utf8");
  truncateSync(huge, 64 * 1024 * 1024 + 1);
  assert.throws(() => new WorkflowBridge(huge), /exceeds 67108864 bytes/);
  const good = join(dir, "good.json");
  new WorkflowBridge(good).enqueueTask({ kind: "demo", title: "t" });
  assert.equal(statSync(good).mode & 0o777, 0o600);
});

test("store: entry-level corruption fails clearly instead of NaN stats / silent prune", async () => {
  const { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "workflow-bridge-"));
  const cases: [string, unknown, RegExp][] = [
    ["bad-status.json", { tasks: [{ id: "1", status: "bogus", createdAt: "2026-01-01T00:00:00Z" }] }, /tasks\[0\]\.status/],
    ["bad-date.json", { tasks: [{ id: "1", status: "done", createdAt: "2026-01-01T00:00:00Z", finishedAt: "junk" }] }, /tasks\[0\]\.finishedAt/],
    ["dup-id.json", { posts: [
      { id: "1", status: "scheduled", createdAt: "2026-01-01T00:00:00Z", scheduledAt: "2026-01-02T00:00:00Z" },
      { id: "1", status: "scheduled", createdAt: "2026-01-01T00:00:00Z", scheduledAt: "2026-01-03T00:00:00Z" },
    ] }, /posts\[1\]\.id \(duplicate\)/],
    ["bad-level.json", { guardEvents: [{ id: "1", level: "fatal", createdAt: "2026-01-01T00:00:00Z" }] }, /guardEvents\[0\]\.level/],
    ["bad-priority.json", { tasks: [{ id: "1", status: "queued", priority: "high", createdAt: "2026-01-01T00:00:00Z" }] }, /tasks\[0\]\.priority/],
  ];
  for (const [name, state, pattern] of cases) {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(state), "utf8");
    assert.throws(() => new WorkflowBridge(file), pattern, name);
  }
});

test("returned objects are clones: mutating them does not pollute stored state", () => {
  const bridge = new WorkflowBridge(null);
  const task = bridge.enqueueTask({ kind: "k", title: "one", payload: { n: 1 } });
  task.status = "done";
  task.title = "hacked";
  (task.payload as { n: number }).n = 99;
  const stored = bridge.getTask(task.id);
  assert.equal(stored.status, "queued");
  assert.equal(stored.title, "one");
  assert.equal((stored.payload as { n: number }).n, 1);
  bridge.listTasks()[0]!.status = "failed";
  assert.equal(bridge.getTask(task.id).status, "queued");
  const post = bridge.schedulePost({ platform: "x", text: "hi", scheduledAt: "2026-01-01T00:00:00Z" });
  post.status = "posted";
  assert.equal(bridge.listPosts()[0]!.status, "scheduled");
});

test("save failure rolls back in-memory state instead of diverging from disk", async () => {
  const { rmSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "workflow-bridge-"));
  const sub = join(dir, "sub");
  const bridge = new WorkflowBridge(join(sub, "state.json"));
  const first = bridge.enqueueTask({ kind: "k", title: "one" });
  // 目录被普通文件占住后 save 必失败：变更不能留在内存里
  rmSync(sub, { recursive: true, force: true });
  writeFileSync(sub, "occupied");
  assert.throws(() => bridge.enqueueTask({ kind: "k", title: "two" }));
  assert.deepEqual(bridge.listTasks().map((t) => t.title), ["one"]);
  assert.throws(() => bridge.claimTask(first.id, "w1"));
  assert.equal(bridge.getTask(first.id).status, "queued");
});

test("redactString masks percent-encoded credential assignments", async () => {
  const { redactString } = await import("../src/redact.ts");
  assert.equal(
    redactString("redirect=/cb%3Ftoken%3Dhunter2value note=password%3Ahunter2value x=1%26secret%3Dabc123value y=2%3Bapi_key%3Dabc123value"),
    "redirect=/cb%3Ftoken%3D[redacted] note=password%3A[redacted] x=1%26secret%3D[redacted] y=2%3Bapi_key%3D[redacted]",
  );
  assert.equal(redactString("status_code=200 author=ann"), "status_code=200 author=ann");
});

test("redactString masks pass_word/pass_phrase assignments, stops value at semicolon", async () => {
  const { redactString } = await import("../src/redact.ts");
  assert.equal(
    redactString("pass_word=hunter2value pass-phrase=alpha db_pass_word=hunter2value token=abc123value;courseId=10 pass_rate=90"),
    "pass_word=[redacted] pass-phrase=[redacted] db_pass_word=[redacted] token=[redacted];courseId=10 pass_rate=90",
  );
});
