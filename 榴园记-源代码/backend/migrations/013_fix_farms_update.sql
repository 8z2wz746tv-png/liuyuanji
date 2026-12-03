-- 013 · 修 012 收过头的 farms UPDATE 权限。
--
-- ⚠️ **012 我写了 `REVOKE UPDATE ON farms FROM shiliu_app` —— 那是个大错。**
--
--    本意是"防止应用角色改 farm 的归属字段（owner_user_id）"。
--    但 PostgreSQL 的权限是**表级**的，不能只收一列 ——
--    收掉 UPDATE 就等于**连 change_seq 都不能推进**。
--
--    而 `next_change_seq(farm_id)` 靠的正是：
--        UPDATE farms SET change_seq = change_seq + 1 WHERE id = ...
--    它是**整个写入口的地基**（每个 mutation 都要调它取提交水位）。
--
--    实测症状：`permission denied for table farms`，
--    所有走 runMutation 的测试全红（tasks/harvests/ledger/operations/replace/trash/sync…）。
--
-- ⚠️ **这才是真正的"收过头"** —— 前四次（record_media / media / s3 配置 / restore_plans）
--    里有三次是误判，这一次是**把地基收掉了**。
--
--    ⚠️ 教训：**收权限前先 grep 这个表在被谁写**。
--       `farms` 看起来是"账号归属数据"，但它同时是**提交水位的载体**。
--       一张表兼两种身份时，表级 REVOKE 一定错。
--
-- 正确做法：把 UPDATE 还回去，需要防的"改归属"用**触发器**（列级判断），
-- 不是表级权限 —— 见下面。
GRANT UPDATE ON farms TO shiliu_app;

/**
 * ⚠️ 用**触发器**守住真正想守的那件事：`owner_user_id` 不许被改。
 *
 *    表级权限做不到列级控制，但触发器可以。
 *    这样 change_seq 照常能推进，而归属字段动不了。
 */
CREATE OR REPLACE FUNCTION assert_farm_owner_immutable() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.owner_user_id <> OLD.owner_user_id THEN
    RAISE EXCEPTION 'farm 的归属人不许改（旧 % 新 %）—— 换主人要走恢复/迁移流程',
      OLD.owner_user_id, NEW.owner_user_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- ⚠️ import_source / imported_at 也只在"建立时"写一次，之后不改
  IF OLD.imported_from_plan IS NOT NULL AND NEW.imported_from_plan IS DISTINCT FROM OLD.imported_from_plan THEN
    RAISE EXCEPTION '已记录来源的 farm 不许改 import 来源';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ⚠️ **触发器只对应用角色生效不行** —— PostgreSQL 触发器没有"按角色"的粒度。
--    直接对所有 UPDATE 生效，包括迁移脚本。
--    迁移脚本要改归属的话得先 DROP 触发器 —— 那是**显式的**，比静默允许好。
DROP TRIGGER IF EXISTS farms_owner_immutable ON farms;
CREATE TRIGGER farms_owner_immutable BEFORE UPDATE ON farms
  FOR EACH ROW EXECUTE FUNCTION assert_farm_owner_immutable();

COMMENT ON FUNCTION assert_farm_owner_immutable() IS
  '⚠️ 守 farm.owner_user_id 不被改。012 里我用表级 REVOKE 想守这个，结果把 change_seq 的推进也收掉了 —— 表级权限做不到列级控制，只能靠触发器。';
