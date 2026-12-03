-- 数据库角色。**两个角色分开**（规格 01 §5）：
--   shiliu        普通 API 角色：非 superuser、非 migration role，
--                 对 revision / idempotency 审计表**没有 UPDATE/DELETE**。
--   shiliu_migrate 迁移/清理/隐私清除用的受控角色。
--
-- ⚠️ 这两个角色是 AC23 的前提 —— "尝试直接更新 revision/receipt 要失败，
--    不是只靠 UI 不提供按钮"。所以权限必须在数据库层挡住。

CREATE ROLE shiliu_migrate LOGIN PASSWORD 'devpassword' CREATEDB;
CREATE ROLE shiliu_app     LOGIN PASSWORD 'devpassword';

GRANT CONNECT ON DATABASE shiliu TO shiliu_app, shiliu_migrate;

-- public schema 的归属交给迁移角色，应用角色只拿 DML
ALTER SCHEMA public OWNER TO shiliu_migrate;
GRANT USAGE ON SCHEMA public TO shiliu_app;

-- 以后迁移角色建的表/序列，应用角色自动可用
ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO shiliu_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO shiliu_app;
