import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { WorkflowBridge } from "../src/bridge.ts";
import { createBridgeServer, parseEnvInteger, RateLimiter } from "../src/server.ts";

async function withServer(
  token: string | undefined,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createBridgeServer(new WorkflowBridge(null), { token });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test("REST: health, task flow, guard event, post due, stats", async () => {
  await withServer(undefined, async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);

    const created = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "install-run", title: "装跑示例", source: "cron" }),
    });
    assert.equal(created.status, 201);
    const task = (await created.json()) as { id: string };

    const claimed = await fetch(`${base}/api/tasks/claim-next`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ worker: "agent-1" }),
    });
    assert.equal(((await claimed.json()) as { id: string }).id, task.id);

    const result = await fetch(`${base}/api/tasks/${task.id}/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true, summary: "跑通", artifacts: { screenshot: "a.png" } }),
    });
    assert.equal(((await result.json()) as { status: string }).status, "done");

    const guard = await fetch(`${base}/api/guard/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "wechat.online" }),
    });
    const event = (await guard.json()) as { id: string };
    const ack = await fetch(`${base}/api/guard/events/${event.id}/ack`, { method: "POST" });
    assert.ok(((await ack.json()) as { ackedAt: string }).ackedAt);

    await fetch(`${base}/api/posts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        platform: "x",
        text: "预排帖",
        scheduledAt: new Date(Date.now() - 1000).toISOString(),
      }),
    });
    const due = (await (await fetch(`${base}/api/posts/due`)).json()) as unknown[];
    assert.equal(due.length, 1);

    const stats = (await (await fetch(`${base}/api/stats`)).json()) as {
      tasks: { done: number };
    };
    assert.equal(stats.tasks.done, 1);

    const missing = await fetch(`${base}/api/tasks/nope`);
    assert.equal(missing.status, 404);
  });
});

test("REST: bearer token enforced when configured, health stays open", async () => {
  await withServer("test-token", async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/stats`)).status, 401);
    const ok = await fetch(`${base}/api/stats`, {
      headers: { authorization: "Bearer test-token" },
    });
    assert.equal(ok.status, 200);
  });
});

test("REST: dashboard requires auth when token set, health stays open", async () => {
  await withServer("t", async (base) => {
    assert.equal((await fetch(`${base}/`)).status, 401);
    const ok = await fetch(`${base}/`, { headers: { authorization: "Bearer t" } });
    assert.equal(ok.status, 200);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
});

test("REST: POST body over 1MiB rejected with 413", async () => {
  await withServer(undefined, async (base) => {
    const res = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "demo", title: "x".repeat(Math.ceil(1.1 * 1024 * 1024)) }),
    });
    assert.equal(res.status, 413);
  });
});

test("REST: rate limit returns 429 with retry-after, health exempt", async () => {
  const server = createBridgeServer(new WorkflowBridge(null), { token: undefined, rateLimitMax: 2 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/api/stats`)).status, 200);
    assert.equal((await fetch(`${base}/api/stats`)).status, 200);
    const limited = await fetch(`${base}/api/stats`);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally {
    server.close();
  }
});

test("REST: maintenance prune and reclaim-stale endpoints", async () => {
  await withServer(undefined, async (base) => {
    const created = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "demo", title: "t" }),
    });
    const task = (await created.json()) as { id: string };
    await fetch(`${base}/api/tasks/${task.id}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ worker: "w" }),
    });
    const reclaim = await fetch(`${base}/api/tasks/reclaim-stale`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxAgeMs: 1 }),
    });
    assert.equal(reclaim.status, 200);
    const prune = await fetch(`${base}/api/maintenance/prune`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retentionMs: 0 }),
    });
    assert.equal(prune.status, 200);
    assert.deepEqual(await prune.json(), { tasks: 0, guardEvents: 0, posts: 0 });
  });
});

test("REST: rate limit can be disabled and window resets", async () => {
  const disabled = createBridgeServer(new WorkflowBridge(null), {
    token: undefined,
    rateLimitMax: 0,
  });
  await new Promise<void>((resolve) => disabled.listen(0, "127.0.0.1", resolve));
  const disabledBase = `http://127.0.0.1:${(disabled.address() as AddressInfo).port}`;
  try {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await fetch(`${disabledBase}/api/stats`)).status, 200);
    }
  } finally {
    disabled.close();
  }

  const windowed = createBridgeServer(new WorkflowBridge(null), {
    token: undefined,
    rateLimitMax: 1,
    rateLimitWindowMs: 500,
  });
  await new Promise<void>((resolve) => windowed.listen(0, "127.0.0.1", resolve));
  const windowedBase = `http://127.0.0.1:${(windowed.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${windowedBase}/api/stats`)).status, 200);
    assert.equal((await fetch(`${windowedBase}/api/stats`)).status, 429);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal((await fetch(`${windowedBase}/api/stats`)).status, 200);
  } finally {
    windowed.close();
  }

  assert.throws(
    () => createBridgeServer(new WorkflowBridge(null), { rateLimitMax: -1 }),
    /invalid rateLimitMax/,
  );
  assert.throws(
    () => createBridgeServer(new WorkflowBridge(null), { rateLimitWindowMs: 0 }),
    /invalid rateLimitWindowMs/,
  );
});

test("REST: security headers, 401 challenge, 415 non-JSON body, timeouts set", async () => {
  const server = createBridgeServer(new WorkflowBridge(null), { token: "t" });
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.requestTimeout, 120_000);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.headers.get("cache-control"), "no-store");
    assert.equal(health.headers.get("x-frame-options"), "DENY");
    const denied = await fetch(`${base}/api/stats`);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get("www-authenticate"), "Bearer");
    const dashboard = await fetch(`${base}/`, {
      headers: { authorization: "Bearer t" },
    });
    assert.match(dashboard.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    const wrongType = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "text/plain" },
      body: JSON.stringify({ kind: "demo", title: "t" }),
    });
    assert.equal(wrongType.status, 415);
    const badFilter = await fetch(`${base}/api/tasks?status=bogus`, {
      headers: { authorization: "Bearer t" },
    });
    assert.equal(badFilter.status, 400);
  } finally {
    server.close();
  }
});

test("rate limiter table is hard-capped: flood of new IPs fails closed, known IPs unaffected", () => {
  const limiter = new RateLimiter(5, 60_000, 3);
  const t0 = 1_000_000;
  assert.equal(limiter.check("10.0.0.1", t0), 0);
  assert.equal(limiter.check("10.0.0.2", t0), 0);
  assert.equal(limiter.check("10.0.0.3", t0), 0);
  // Table full of fresh entries: a brand-new IP is limited, not stored.
  assert.ok(limiter.check("10.0.0.4", t0) >= 1);
  assert.ok(limiter.check("10.0.0.5", t0) >= 1);
  // Already-tracked IPs keep their normal allowance.
  assert.equal(limiter.check("10.0.0.1", t0), 0);
  // After the window passes, expired entries are swept and new IPs get in.
  assert.equal(limiter.check("10.0.0.4", t0 + 60_000), 0);
  assert.throws(
    () => createBridgeServer(new WorkflowBridge(null), { rateLimitMaxEntries: 0 }),
    /invalid rateLimitMaxEntries/,
  );
});

test("parseEnvInteger: blank means fallback, hex/exponent rejected", () => {
  assert.equal(parseEnvInteger("BRIDGE_PORT", undefined, 8787), 8787);
  assert.equal(parseEnvInteger("BRIDGE_PORT", "", 8787), 8787);
  assert.equal(parseEnvInteger("BRIDGE_RATE_LIMIT_MAX", "  ", 300), 300);
  assert.equal(parseEnvInteger("BRIDGE_RATE_LIMIT_MAX", "0", 300), 0);
  assert.equal(parseEnvInteger("BRIDGE_PORT", " 8790 ", 8787), 8790);
  assert.throws(() => parseEnvInteger("BRIDGE_PORT", "0x2253", 8787), /invalid BRIDGE_PORT/);
  assert.throws(() => parseEnvInteger("BRIDGE_PORT", "8.787e3", 8787), /invalid BRIDGE_PORT/);
  assert.throws(() => parseEnvInteger("BRIDGE_PORT", "-1", 8787), /invalid BRIDGE_PORT/);
});

test("REST: extra path segments do not silently match a route", async () => {
  await withServer(undefined, async (base) => {
    assert.equal((await fetch(`${base}/api/stats/extra`)).status, 404);
    assert.equal((await fetch(`${base}/api/posts/due/extra`)).status, 404);
    const created = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "demo", title: "严格路由" }),
    });
    const task = (await created.json()) as { id: string };
    const bad = await fetch(`${base}/api/tasks/${task.id}/result/extra`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ok: true, summary: "不该落" }),
    });
    assert.equal(bad.status, 404);
    const after = (await (await fetch(`${base}/api/tasks/${task.id}`)).json()) as { status: string };
    assert.equal(after.status, "queued");
  });
});
