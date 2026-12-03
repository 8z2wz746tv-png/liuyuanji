#!/bin/sh
# 建数据库角色。**部署版**（跟 infra/initdb/01-roles.sql 的区别见下）。
#
# ⚠️ 为什么不能直接用 `infra/initdb/01-roles.sql`：
#    那份是**开发用**的，密码写死成 `devpassword`。
#    部署包带着写死的密码等于没有密码 —— 任何人拿到 tar 就能连库。
#
# ⚠️ 必须是 `.sh` 而不是 `.sql`：PostgreSQL 官方镜像**只对 .sh 做环境变量替换**，
#    `.sql` 是原样灌进去的，`${VAR}` 不会被展开。
#
# ⚠️ **文件必须有执行位**（宿主上 `chmod 755`）。没有的话 postgres 打的是
#    `bad interpreter: Permission denied`，然后**照常继续启动** ——
#    角色根本没建，而后端只会说"密码不对"，很难指向这里。实测踩过。
set -e

: "${DB_APP_PASSWORD:?要设 DB_APP_PASSWORD}"
: "${DB_MIGRATE_PASSWORD:?要设 DB_MIGRATE_PASSWORD}"

echo "[initdb] 建角色 shiliu_app / shiliu_migrate"

# ⚠️ 用 psql 的 `\set` 变量而不是字符串拼接：
#    密码里有引号或反斜杠时，拼接会拼成语法错误（或者更糟，拼出一条能注入的语句）。
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_pw="$DB_APP_PASSWORD" \
  -v migrate_pw="$DB_MIGRATE_PASSWORD" <<-'EOSQL'
  CREATE ROLE shiliu_migrate LOGIN PASSWORD :'migrate_pw' CREATEDB;
  CREATE ROLE shiliu_app     LOGIN PASSWORD :'app_pw';

  GRANT CONNECT ON DATABASE :"DBNAME" TO shiliu_app, shiliu_migrate;

  -- ⚠️ **数据库级的 CREATE 是 pg-boss 要的**：它启动时要自己建 `pgboss` schema
  --    和一堆表/函数，那需要数据库级 CREATE 权限。不给的话 `queue.start()`
  --    报 `permission denied for database`，而现象是**迁移 011 失败、部署起不来**。
  --    ⚠️ 只给迁移角色，**应用角色不给** —— 业务进程不该能建 schema。
  GRANT CREATE ON DATABASE :"DBNAME" TO shiliu_migrate;

  -- public schema 归迁移角色，应用角色只拿 DML
  ALTER SCHEMA public OWNER TO shiliu_migrate;
  GRANT USAGE ON SCHEMA public TO shiliu_app;

  -- 以后迁移角色建的表/序列，应用角色自动可用（否则每加一张表都要补 GRANT）
  ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO shiliu_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE shiliu_migrate IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO shiliu_app;
EOSQL

echo "[initdb] 角色建好了"
