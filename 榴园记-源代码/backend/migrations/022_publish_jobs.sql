-- 022：发布任务（谁在什么时候点了发布、成没成）
--
-- ⚠️ 为什么需要这张表：发布**不是** API 直接签名（见 docs/backend-v1/01-architecture.md：
--    "KB 签名由受控发布任务取密钥，**不把私钥发给 API/客户端**"）。
--    链路是：API 把任务排进队列 → **worker**（它才有密钥）取出来签 → 写 `content_releases`。
--
--    于是从"点了按钮"到"签名完成"中间隔着**另一个进程**。不记这张表的话：
--    · 界面上点完发布什么都不会发生（要等 worker 起来）；
--    · worker 没配签名密钥时，任务失败得**无声无息** ——
--      运维看到的是"点了没反应"，而不是"这台 worker 没密钥"。
--    "点了没反应"比报错难查得多，所以把每次请求记下来，失败原因如实写进 `error`。
--
-- ⚠️ 跟 `content_releases` 分开：那张是**发出去的东西**（不可改的账），
--    这张是**请求**（会失败、会重试）。混在一张表里就没法表达"这一版没发成功"。

CREATE TABLE content_publish_jobs (
  id             UUID        PRIMARY KEY,
  kind           TEXT        NOT NULL,
  -- ⚠️ 状态只这三种。**没有 "cancelled"** —— 排进队列就一定会被 worker 取走，
  --    要么成功要么失败，中途取消会留下"说不上成功还是失败"的中间态
  status         TEXT        NOT NULL,
  -- 要求发的目标版本号（worker 发出来的必须就是它，不然两边对不上）
  target_version INTEGER     NOT NULL,
  -- 失败原因（人话）。成功时为 NULL
  error          TEXT,
  note           TEXT,
  requested_by   UUID        NOT NULL REFERENCES admin_users(id),
  requested_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ,

  CONSTRAINT content_publish_jobs_kind_ck   CHECK (kind IN ('advice', 'policy', 'article')),
  CONSTRAINT content_publish_jobs_status_ck CHECK (status IN ('pending', 'ok', 'failed')),
  -- ⚠️ 终态必须有结束时间、且必须有失败原因；非终态不许有结束时间。
  --    没有这条的话会出现"status=failed 但 error 是 NULL"这种查不出原因的记录
  CONSTRAINT content_publish_jobs_done_ck CHECK (
    (status = 'pending') = (finished_at IS NULL)
    AND (status = 'failed') <= (error IS NOT NULL)
  )
);

-- 后台列表按时间倒序看最近几条
CREATE INDEX content_publish_jobs_at_idx ON content_publish_jobs (requested_at DESC);

GRANT SELECT, INSERT, UPDATE ON content_publish_jobs TO shiliu_app;
