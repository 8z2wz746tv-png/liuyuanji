-- 016：用户昵称 + 头像
--
-- ⚠️ **为什么加**：用户要求「我的」页顶部卡片第一行显示**用户的名字**，
--    并在账号信息里能**改名字、传头像**。users 表原来只有手机号
--    （还是受控字段加密存的），没有任何可展示的身份字段 ——
--    卡片只能拿果园名顶替，语义是错的。
--
-- ⚠️ **只加列，不动现有数据**：老账号的 nickname 是 NULL，
--    前端对 NULL 要如实显示占位（"用户 13800000000" 这种由手机号派生的兜底）
--    —— **不许编一个名字**。
--
-- ⚠️ 昵称是**用户自己起的名字**，不是实名认证 —— 允许任何文字，
--    但限长（展示位就那么宽，20 个字符已经够宽裕）。

ALTER TABLE users
  ADD COLUMN nickname TEXT,
  -- ⚠️ 头像存 media 表的 id（外键），**不在 users 里存二进制/对象键** ——
  --    媒体的生命周期（剥离元数据、GC、失败态）由 media 模块统一管，
  --    users 里再存一份必然漂。
  ADD COLUMN avatar_media_id UUID REFERENCES media(id) ON DELETE SET NULL;

-- ⚠️ 长度约束放库级：前端校验可以绕过，数据库不能。
ALTER TABLE users
  ADD CONSTRAINT users_nickname_len CHECK (nickname IS NULL OR length(nickname) BETWEEN 1 AND 20);
