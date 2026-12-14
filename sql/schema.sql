-- 可选 SQL 数据层镜像：当前实现是 JSON 文件存储（零依赖、原子写）。
-- 量级上来后迁 SQLite/Postgres 时按此建表，字段与 src/types.ts 一一对应。
-- JSON 字段（payload/detail/meta/artifacts/media）用 JSONB（Postgres）或 TEXT（SQLite）。

CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}',
  priority    INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL DEFAULT 'manual',
  status      TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  created_at  TIMESTAMPTZ NOT NULL,
  claimed_at  TIMESTAMPTZ,
  claimed_by  TEXT,
  finished_at TIMESTAMPTZ,
  result      JSONB
);
CREATE INDEX IF NOT EXISTS idx_tasks_claim ON tasks (status, kind, priority DESC, created_at);

CREATE TABLE IF NOT EXISTS guard_events (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  level      TEXT NOT NULL CHECK (level IN ('info','warn','error')),
  detail     JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL,
  acked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_guard_unacked ON guard_events (acked_at, name);

CREATE TABLE IF NOT EXISTS scheduled_posts (
  id           TEXT PRIMARY KEY,
  platform     TEXT NOT NULL,
  text         TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  media        JSONB NOT NULL DEFAULT '[]',
  meta         JSONB NOT NULL DEFAULT '{}',
  status       TEXT NOT NULL CHECK (status IN ('scheduled','posted','cancelled','failed')),
  created_at   TIMESTAMPTZ NOT NULL,
  posted_at    TIMESTAMPTZ,
  url          TEXT
);
CREATE INDEX IF NOT EXISTS idx_posts_due ON scheduled_posts (status, scheduled_at);
