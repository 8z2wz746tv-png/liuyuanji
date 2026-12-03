-- 004 · 数据库角色权限。**AC23 的实体**。
--
-- ⚠️ 规格 01 §5 原文：
--    > 正常 API 数据库角色非 superuser/非 migration role；
--    > 对 revision/idempotency 审计表**无 UPDATE/DELETE**。
--
-- ⚠️ 验收 AC23 原文：
--    > 尝试直接更新 revision/receipt，或插跨 farm 关联
--    > → 普通 API DB 角色无权限/约束拒绝；**不是只靠 UI 不提供按钮**
--
-- 所以这条必须在**数据库层**做到。应用代码里"我们不写这个表"不构成保证 ——
-- 一个 SQL 注入、一次误改、一个新同事加的"修复脚本"都能绕过它。

-- ── 审计表：应用角色只能读和插，**不能改不能删** ──
-- mutation_receipts：回执一旦写下就是"这次操作发生过"的证据，改了等于篡改历史
-- change_log：同步游标的来源，改了会让客户端漏数据或重复应用
REVOKE UPDATE, DELETE ON mutation_receipts FROM shiliu_app;
REVOKE UPDATE, DELETE ON change_log FROM shiliu_app;
REVOKE UPDATE, DELETE ON entity_tombstones FROM shiliu_app;

-- ⚠️ schema_migrations 连**读**都不给应用角色更彻底，
--    但 /health/ready 要读最高版本（AC48），所以保留 SELECT。
REVOKE UPDATE, DELETE, INSERT ON schema_migrations FROM shiliu_app;

-- ── 业务表的 DELETE 也收掉 ──
-- ⚠️ 规格 02 §1：**物理外键 RESTRICT，不级联删除用户账本**；
--    软删除、回收站、隐私清除是三条不同路径。
--    应用角色**不该有物理 DELETE 用户台账的能力** ——
--    隐私清除走独立的受控角色（M2 的删除 manifest）。
REVOKE DELETE ON operations, ledger_entries, harvests, tasks FROM shiliu_app;
REVOKE DELETE ON operation_materials FROM shiliu_app;
-- ⚠️ record_media 在 M2 才建，那一步再一起收权限
REVOKE DELETE ON scopes, farms, users FROM shiliu_app;

-- ── version 列不许被直接改小/改乱 ──
-- ⚠️ 版本冲突检测（AC12）全靠 version 单调递增。
--    应用角色能随便 SET version 的话，乐观锁就是纸糊的。
--    这里用触发器守住：**新版本必须严格大于旧版本**。
CREATE OR REPLACE FUNCTION assert_version_monotonic() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'version 必须严格递增（旧 % 新 %）—— 乐观锁靠这个', OLD.version, NEW.version
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER operations_version_monotonic BEFORE UPDATE ON operations
  FOR EACH ROW EXECUTE FUNCTION assert_version_monotonic();
CREATE TRIGGER ledger_version_monotonic BEFORE UPDATE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION assert_version_monotonic();
CREATE TRIGGER harvests_version_monotonic BEFORE UPDATE ON harvests
  FOR EACH ROW EXECUTE FUNCTION assert_version_monotonic();
CREATE TRIGGER tasks_version_monotonic BEFORE UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION assert_version_monotonic();
CREATE TRIGGER scopes_version_monotonic BEFORE UPDATE ON scopes
  FOR EACH ROW EXECUTE FUNCTION assert_version_monotonic();

-- ── 跨 farm 关联：约束层已经用复合外键挡住（001/003 里每条都有）──
-- 这里再补一条：**change_log 的 entity 必须属于同一个 farm**。
-- 复合外键在 change_log 上不适用（它是多态的），用触发器。
CREATE OR REPLACE FUNCTION assert_change_log_same_farm() RETURNS TRIGGER AS $$
DECLARE
  v_farm UUID;
BEGIN
  -- 按 entity_type 去对应的表里核对 farm_id
  CASE NEW.entity_type
    WHEN 'operation' THEN SELECT farm_id INTO v_farm FROM operations WHERE id = NEW.entity_id;
    WHEN 'ledger_entry' THEN SELECT farm_id INTO v_farm FROM ledger_entries WHERE id = NEW.entity_id;
    WHEN 'harvest' THEN SELECT farm_id INTO v_farm FROM harvests WHERE id = NEW.entity_id;
    WHEN 'task' THEN SELECT farm_id INTO v_farm FROM tasks WHERE id = NEW.entity_id;
    WHEN 'scope' THEN SELECT farm_id INTO v_farm FROM scopes WHERE id = NEW.entity_id;
    ELSE RETURN NEW; -- 其他实体类型不校验（M2 补）
  END CASE;
  IF v_farm IS NOT NULL AND v_farm <> NEW.farm_id THEN
    RAISE EXCEPTION 'change_log 的实体不属于这个 farm —— 跨账号关联被拒'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER change_log_same_farm BEFORE INSERT ON change_log
  FOR EACH ROW EXECUTE FUNCTION assert_change_log_same_farm();
