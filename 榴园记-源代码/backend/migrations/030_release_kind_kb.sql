-- 030：发布包从"按内容类型"改成"整包"
--
-- ⚠️ 现在一次发布要带的东西不止农事建议了：
--    `entries`（建议）+ `notices`（政策/资讯）+ `market`（行情）+ `observations`（区域观测）。
--    它们是**同一份签名包**里的几段（端上验一次签、拿全部），
--    所以"这一版发的到底是什么类型"这个问题已经不成立了。
--
-- ⚠️ 为什么还是一份包而不是四份：端上只验一次签、只有一个版本号要单调递增；
--    拆成四份的话四份的版本会各自前进，回滚和"手机上现在是哪一版"立刻变成四维问题。
--
-- ⚠️ **旧行直接改过来，不留兼容分支**（docs/AGENTS.md §四）：
--    `kind='advice'` 是"当时只有建议"的遗留值，改成 `kb` 之后代码里只认 `kb`。
--    这一步是安全的：包本身（payload/sig）一个字节都没动，只是那一列的分类改了。

-- ⚠️ **先摘旧约束再改数据**：旧 CHECK 只允许 advice/policy/article，
--    直接 UPDATE 成 kb 会撞它（实测：迁移报 "violates check constraint"）。
ALTER TABLE content_releases DROP CONSTRAINT content_releases_kind_ck;
ALTER TABLE content_publish_jobs DROP CONSTRAINT content_publish_jobs_kind_ck;

UPDATE content_releases SET kind = 'kb' WHERE kind = 'advice';
UPDATE content_publish_jobs SET kind = 'kb' WHERE kind = 'advice';

ALTER TABLE content_releases ADD CONSTRAINT content_releases_kind_ck CHECK (kind = 'kb');
ALTER TABLE content_publish_jobs ADD CONSTRAINT content_publish_jobs_kind_ck CHECK (kind = 'kb');
