-- 018：后台管理系统的管理员账号
--
-- ⚠️ **单独一张表，不是在 `users` 上加 `is_admin`**。三条理由，每条都具体：
--
--   ① `users` 是**手机号自注册**的表，手机号还是**加密**的
--      （`phone_ciphertext` + `phone_hmac`）。想做"手机号白名单"根本查不了 ——
--      得先解密全表。管理员用**邮箱**，跟手机号那套完全无关。
--   ② 混在一张表里的话，**一次迁移写错、一次注册流程的边界漏掉就是提权**。
--      而 `users` 那条注册路径是所有人可达的 —— 风险面完全不同。
--   ③ `users` 有"删除账号"流程（`status='deletion_pending'`），
--      管理员混在里面会被连带影响：农户删自己的号，顺手把管理员也删了。
--
-- ⚠️ **不复用农户的 token 签发**。管理员会话用不同的 `iss` / `aud`，
--    两种 token **互相不能混用** —— 农户的 token 打管理接口必须 401。
--    ⚠️ 那个"必须 401"要有自动化测试，不能靠"记得配"。

CREATE TABLE admin_users (
  id            UUID        PRIMARY KEY,
  -- ⚠️ 邮箱做登录名。**不做手机号** —— 见上面 ①
  email         TEXT        NOT NULL,
  -- 跟农户密码同一套格式：`scrypt$N$r$p$salt$hash`（算法名前缀）
  -- ⚠️ 不复用 `users.password_hash` 那两列的写法是因为**表都不一样**，
  --    以后给管理员换 Argon2id 不用动农户那边
  password_hash TEXT        NOT NULL,
  password_algo TEXT        NOT NULL,
  display_name  TEXT        NOT NULL,
  -- ⚠️ **角色现在就一个值**。不做 RBAC 矩阵 —— 见 docs/后台管理系统清单.md §五：
  --    这个项目只有"录入"和"审定"两种事，做成细粒度权限是假复杂度。
  --    但**列在这里**，以后真需要加角色时不用改表结构。
  role          TEXT        NOT NULL DEFAULT 'admin',
  status        TEXT        NOT NULL DEFAULT 'active',
  failed_logins INTEGER     NOT NULL DEFAULT 0,
  locked_until  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- ⚠️ **邮箱唯一**，而且**大小写不敏感** ——
  --    `Admin@x.com` 和 `admin@x.com` 是同一个人。
  --    不归一化的话会出现两个账号，而且他从哪个登进去要看大小写，很难查。
  CONSTRAINT admin_users_email_uq UNIQUE (email),
  CONSTRAINT admin_users_email_ck CHECK (email = lower(email) AND email LIKE '%_@_%'),
  CONSTRAINT admin_users_role_ck CHECK (role IN ('admin')),
  CONSTRAINT admin_users_status_ck CHECK (status IN ('active', 'disabled')),
  CONSTRAINT admin_users_failed_ck CHECK (failed_logins >= 0)
);

-- ⚠️ 锁定时用的查询：按邮箱取账号。唯一约束已经建了索引，这条不用再加。

-- ⚠️ **应用角色要能用这张表**。`004_roles.sql` 里给 `shiliu_app` 配的是
--    "以后迁移角色建的表自动可用"（`ALTER DEFAULT PRIVILEGES`），
--    但那条**只对迁移角色后来建的表生效** —— 而这里的迁移就是用迁移角色跑的，
--    所以照理已经覆盖。
--
--    ⚠️ 但**显式再授一次**，理由：`ALTER DEFAULT PRIVILEGES` 依赖"建表的人和
--       那条 default privileges 的 FOR ROLE 是同一个人"。这个前提在
--       `docker-entrypoint-initdb.d` 建的库上成立，在**手工建的库上不一定** ——
--       而那时症状是"后台一登录就 permission denied for relation admin_users"，
--       很难指向这里。显式授一次，两种库都对。
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_users TO shiliu_app;

-- ⚠️ **不给 DELETE 之外更少的权限**：管理员账号要能停用（UPDATE status），
--    也要能真删（误建的账号）。但**不做物理删除**的话这行可以更保守 ——
--    现在保留 DELETE，因为"建错一个管理员"是常见操作，停用会让那个邮箱
--    永远占着（唯一约束），换个人用同一个邮箱就建不了。
