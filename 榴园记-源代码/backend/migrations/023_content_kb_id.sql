-- 023：`kb_id` —— 发布包里的条目 id
--
-- ⚠️ 为什么不能直接用主键 `id` 当发布 id：
--    `id` 是 UUID（`superseded_by` 靠它做外键）。而内置那 17 条的 id 是
--    **可读的稳定串**（`xx-dry-rot-jul`…），它们已经跟着 App 发到手机上了。
--    直接换成 UUID 的话：同一条建议在"自带包"和"后台发出去的包"里是**两个不同的 id**，
--    追溯"这条是从哪来的、被谁改过"时对不上；而且新装一台机器种子出来的 UUID 又不一样。
--
-- ⚠️ 后台新建的条目不用管这一列：默认值 `gen_random_uuid()::text` 自动填。
--    默认值是"给新行用"，不是"给旧行兜底" —— 种子和后台都不需要自己造 id。
--
-- ⚠️ 加 UNIQUE：发布包里两条同 id 的条目，端上按 id 取建议的地方会取到哪条全看顺序。
--    这种错静默、而且只在发布之后才出现，所以让它在数据库层就进不去。

ALTER TABLE content_items ADD COLUMN kb_id TEXT NOT NULL DEFAULT gen_random_uuid()::text;
ALTER TABLE content_items ADD CONSTRAINT content_items_kb_id_uq UNIQUE (kb_id);
