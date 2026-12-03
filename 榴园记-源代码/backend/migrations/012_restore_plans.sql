-- 012 · 恢复计划。
--
-- ⚠️ 规格 04 §7：
--   > check 只读验证…生成**有期限的 plan**、计数和差异
--   > apply 只能恢复到**新 farm**，重新映射所有 ID 与外键，保留 import 来源
--   > **同 plan 重复执行返回同一 newFarmId**
--
-- ⚠️ **plan 必须落库，不能只放内存**：
--    `check` 和 `apply` 是**两条命令**（可能隔几分钟、甚至换一台机器跑）。
--    plan 放内存的话 apply 找不到它 —— 那就只能重新 check，
--    而重新 check 期间源文件可能已经变了。
--
-- ⚠️ **plan 要存文件 sha256**：apply 时重新核对，
--    防止"check 的是 A 文件，apply 的是 B 文件"。
CREATE TABLE restore_plans (
  id                UUID        NOT NULL PRIMARY KEY,
  -- ⚠️ 备份文件的 sha256。apply 时重新算一遍核对
  file_sha256       TEXT        NOT NULL,
  file_bytes        BIGINT      NOT NULL,
  -- ⚠️ 计划本身的 sha256。apply 要 `--confirm <planSha256>` ——
  --    这是"人类确认"那个动作的凭据
  plan_sha256       TEXT        NOT NULL,
  -- 备份文件里记录的来源 farm（不是恢复到哪个 farm）
  source_farm_id    TEXT        NOT NULL,
  source_schema_version INTEGER NOT NULL,
  -- ⚠️ 规格：apply 需要**受控运维身份**。记下来是谁提交的
  requested_by      TEXT        NOT NULL,
  -- 计数（实体、媒体、缺失媒体）
  counts            JSONB       NOT NULL DEFAULT '{}'::jsonb,
  -- 校验发现的问题。**有问题也不阻断 check** ——
  -- 用户要能看到"哪些照片缺了"，那本身是有用信息
  diffs             JSONB       NOT NULL DEFAULT '[]'::jsonb,
  -- ⚠️ **有期限**（规格明写）。过期就得重新 check
  expires_at        TIMESTAMPTZ NOT NULL,
  -- ⚠️ 幂等：同一个 plan 重复 apply 返回同一个 new_farm_id
  applied_at        TIMESTAMPTZ,
  new_farm_id       UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT restore_plans_sha_ck CHECK (file_sha256 ~ '^[0-9a-f]{64}$' AND plan_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT restore_plans_bytes_ck CHECK (file_bytes > 0),
  -- ⚠️ **applied 必须有 new_farm_id** —— 否则"应用过"但不知道恢复到哪，幂等就断了
  CONSTRAINT restore_plans_applied_ck CHECK (
    (applied_at IS NULL AND new_farm_id IS NULL)
    OR (applied_at IS NOT NULL AND new_farm_id IS NOT NULL)
  )
);
CREATE INDEX restore_plans_created_idx ON restore_plans (created_at);

-- ⚠️ **恢复出来的 farm 要标记来源**（规格：「保留 import 来源」）。
--    不标的话，一个恢复出来的园子和正常建的园子长得一样，
--    后续对账、清理演示数据时都分不清。
ALTER TABLE farms ADD COLUMN import_source TEXT;
ALTER TABLE farms ADD COLUMN imported_at TIMESTAMPTZ;
ALTER TABLE farms ADD COLUMN imported_from_plan UUID REFERENCES restore_plans (id) ON DELETE RESTRICT;

-- ⚠️ 权限：应用角色**不该碰**恢复计划表。
--    规格明写「apply 需受控运维身份和人类确认，**不暴露公网接口**」——
--    也就是说这是 CLI 的事，不是 API 的事。
REVOKE INSERT, UPDATE, DELETE ON restore_plans FROM shiliu_app;
REVOKE UPDATE ON farms FROM shiliu_app;

COMMENT ON TABLE restore_plans IS
  '恢复计划。⚠️ 应用角色无写权限 —— apply 是**受控运维操作**（CLI），不暴露公网接口。';
