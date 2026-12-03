-- 025：后台操作日志（谁在什么时候改了什么、改动前后是什么）
--
-- ⚠️ 为什么需要它：内容改动**现在只有 `created_by` 和 `updated_at`** ——
--    也就是说"这条被谁改过、改成什么样"完全查不到。审定的内容被改回草稿，
--    名字还留在 `review` 里，但**改了什么、什么时候改的**没有任何记录。
--    "出事要能追到人"这件事，光有最后一版是不够的。
--
-- ⚠️ **不是 `change_log`**：那张表是农户端**多设备同步**用的（按 farm_id 排 seq），
--    记的是同步给设备的实体变更，没有"哪个管理员干了什么"。两者目的不同，不要混。
--
-- ⚠️ **只增不改**（跟 `content_releases` 一样）：给应用角色只授 SELECT/INSERT。
--    能改的审计日志等于没有审计 —— 出事时第一件事就是把记录改掉。
--
-- ⚠️ `actor_email` **冗余存一份**：`actor_id` 外键设成 `ON DELETE SET NULL`，
--    这样删账号不会毁掉历史，也不会因为外键挡住清理。改名/停用之后，
--    靠这份快照仍然看得出**当时是谁**。

CREATE TABLE admin_audit_log (
  -- ⚠️ 自增整数主键（不是 UUID）：这是严格按时间追加的流水，
  --    "看最近 N 条"是唯一读法，自增键天然有序也省一个索引
  id          BIGSERIAL   PRIMARY KEY,
  actor_id    UUID        REFERENCES admin_users(id) ON DELETE SET NULL,
  actor_email TEXT        NOT NULL,
  -- 动作词表：`实体.动作`。**取值由代码里的词表管**（modules/admin/audit.ts），
  -- 这里不建 CHECK：加一个动作就要改迁移，而动作是代码概念
  action      TEXT        NOT NULL,
  -- 影响的表名 / 资源类型：content_items / market_prices / sources / admin_users / content_releases
  entity      TEXT        NOT NULL,
  entity_id   TEXT,
  -- 改动前后。⚠️ 新建时 `before` 为 NULL、作废/删除时 `after` 为 NULL ——
  --    "没有"和"空对象"不是一回事，别折成 `{}`
  before      JSONB,
  after       JSONB,
  -- 人话说明：失败原因、作废指向了谁、备注……
  note        TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- ⚠️ 一条记录至少要能说出"干了什么"和"对谁"
  CONSTRAINT admin_audit_log_action_ck CHECK (action <> '' AND entity <> '')
);

-- 后台列表按时间倒序看最近几条
CREATE INDEX admin_audit_log_at_idx ON admin_audit_log (at DESC);
-- "这条内容被谁改过"要按实体查
CREATE INDEX admin_audit_log_entity_idx ON admin_audit_log (entity, entity_id, at DESC);

GRANT SELECT, INSERT ON admin_audit_log TO shiliu_app;
-- ⚠️ 自增序列也要授，不然 INSERT 报 permission denied for sequence
GRANT USAGE, SELECT ON SEQUENCE admin_audit_log_id_seq TO shiliu_app;
-- ⚠️ **不给 UPDATE / DELETE**：见文件头
