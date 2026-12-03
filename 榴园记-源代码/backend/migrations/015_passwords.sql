-- 015：账号密码登录
--
-- ⚠️ **为什么加密码**：用户要求"账号密码登录，在后端数据库验证"。
--    原来是"验证码即注册"，登录必须收短信 —— 对老年农户来说
--    每次登录都要等短信、还要看验证码，太麻烦。
--
-- ⚠️ **只加列，不动任何现有数据**（约 8800 个老账号没有密码，
--    它们的 `password_hash` 是 NULL，需要时再补 —— 见文件末尾那段说明）。

ALTER TABLE users
  -- ⚠️ **存的是 scrypt 派生结果，不是密码本身**。
  --    格式 `scrypt$N$r$p$salt$hash` —— **参数存在串里**，
  --    这样以后调 scrypt 参数（提高 N）时，老密码还能照原参数验，
  --    不用强制所有人改密码。
  ADD COLUMN password_hash TEXT,
  -- ⚠️ 单独一列记算法名：以后换算法（比如上 Argon2id）时，
  --    靠它分流，而不是去 `password_hash` 里猜前缀
  ADD COLUMN password_algo TEXT,
  ADD COLUMN password_updated_at TIMESTAMPTZ,

  -- ⚠️ **登录失败计数 + 锁定时间**。没有这两个的话，
  --    密码登录就是一个可以无限试的口子 —— 6 位数字密码几小时就能爆破完。
  --    验证码那边有 `otp_challenges` 的限流，密码这边必须自己有一份。
  ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN locked_until TIMESTAMPTZ;

-- ⚠️ **有哈希就必须有算法名**，反之亦然。
--    只写一半的话，验密码时不知道该用哪个算法 —— 那会把用户锁在门外，
--    而且现象是"密码明明对却登不上"，极难查。
ALTER TABLE users
  ADD CONSTRAINT users_password_pair_ck
  CHECK ((password_hash IS NULL) = (password_algo IS NULL));

-- ⚠️ 失败计数不许为负
ALTER TABLE users
  ADD CONSTRAINT users_failed_logins_ck CHECK (failed_logins >= 0);

-- ⚠️ **为什么不顺手删掉没密码的老账号**：
--    那是"动用户数据"，得由用户明确要求（他确实要求了 —— 但那是
--    **一次性的清理动作**，不是迁移的一部分）。
--    迁移脚本必须对任何环境都安全：生产库里不该因为跑了一次迁移
--    就把 8000 个用户删掉。
--
--    清理脚本在 `scripts/reset-test-accounts.ts`，**要显式跑才生效**。

COMMENT ON COLUMN users.password_hash IS
  'scrypt 派生结果，格式 scrypt$N$r$p$salt_b64$hash_b64。NULL = 这个账号没有密码，只能走验证码登录';
COMMENT ON COLUMN users.failed_logins IS
  '连续登录失败次数。成功登录清零；达到阈值后配合 locked_until 锁定';
