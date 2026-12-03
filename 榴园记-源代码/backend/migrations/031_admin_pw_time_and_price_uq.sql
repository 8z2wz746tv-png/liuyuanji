-- 031：补 `password_updated_at`，并修一个**静默失效**的唯一键
--
-- ① `admin_users.password_updated_at`
--    `018` 只存了 `password_hash` / `password_algo` / `updated_at`。
--    `updated_at` 不能代替它：改名字、停用账号都会动 `updated_at`，
--    而"密码最后一次是什么时候改的"是另一件事（判断"该不该提醒换密码"就看它）。
--
-- ② ⚠️ **`market_prices_uq` 原来在 grade 为 NULL 时完全不起作用**
--    约束是 `UNIQUE (variety, grade, unit, quoted_on, source_ref)`，
--    而 SQL 里 **NULL 互不相等** —— 于是"净皮甜 / 等级留空 / 元每斤 / 同一天 / 同一来源"
--    可以录**无数条**，界面拿到的是一堆同一天的价，不知道该信哪个。
--    实测：连录两条都返回 201。
--
--    修法是 `NULLS NOT DISTINCT`（PostgreSQL 15+）：把 NULL 当成一个**值**来比较。
--    另一种写法是给 grade 一个非空默认值（比如 ''），但那会污染数据
--    （"没写等级"和"等级是空字符串"应该是同一件事，但不该靠塞一个空串来表达）。

ALTER TABLE admin_users ADD COLUMN password_updated_at TIMESTAMPTZ;

ALTER TABLE market_prices DROP CONSTRAINT market_prices_uq;
CREATE UNIQUE INDEX market_prices_uq ON market_prices (variety, grade, unit, quoted_on, source_ref)
  NULLS NOT DISTINCT;
