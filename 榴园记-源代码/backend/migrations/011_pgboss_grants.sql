-- 011 · 让应用角色能用 pg-boss 的 schema。
--
-- ⚠️ **实测踩到**：worker 用应用角色启动报 `permission denied for schema pgboss`。
--    pg-boss 要自己建 schema 和一堆表/函数，**那是 DDL 权限** ——
--    应用角色不该有 DDL 权限（那是对的：业务进程不该能建表）。
--
-- 所以分两步：
--   ① **一次性**：用迁移角色跑一次 `queue.start()`，把 pgboss schema 装好
--      （`scripts/migrate.ts` 之后会带上这一步，见 README）
--   ② 这个迁移：把那个 schema 的**使用权**授给应用角色
--
-- ⚠️ 为什么不用 `GRANT ALL`：应用角色只需要读写 job 表、用序列。
--    **DDL 权限一概不给** —— 那才是"业务进程不该能建表"那条原则。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss') THEN
    -- ⚠️ **不存在就明确报错**，不静默跳过 ——
    --    跳过的话部署脚本"成功"了，而 worker 起不来
    RAISE EXCEPTION 'pgboss schema 不存在 —— 先用迁移角色跑一次 queue.start() 装它';
  END IF;

  EXECUTE 'GRANT USAGE ON SCHEMA pgboss TO shiliu_app';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO shiliu_app';
  EXECUTE 'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO shiliu_app';
  -- ⚠️ **之后新建的表也要能访问** —— pg-boss 会在升级时加表/加分区。
  --    不设默认权限的话，"今天能用，明天 pg-boss 加个分区表就 500"
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA pgboss
             GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO shiliu_app';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA pgboss
             GRANT USAGE, SELECT ON SEQUENCES TO shiliu_app';
END $$;

COMMENT ON SCHEMA pgboss IS
  'pg-boss 的表。⚠️ 应用角色只有 DML 权限（无 DDL）—— 那是"业务进程不该能建表"这条原则。';
