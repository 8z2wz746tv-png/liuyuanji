-- 006 · 修 005 里收过头的权限。
--
-- ⚠️ **005 我把 `record_media` 的 DELETE 也收掉了，结果 `attach()` 直接坏掉**
--    （实测报 `permission denied for table record_media`）。
--
--    005 的意图是"应用角色不能物理删**用户台账数据**"——
--    那是对的。但 `record_media` **不是台账数据，是关联表**：
--    编辑一条农事、换掉它的照片，正常做法就是删掉旧关联再插新的。
--
--    「不能删台账」和「不能改关联」是两件事，我混成了一个。
--
-- ⚠️ 收权限时要想清楚**收的是哪一类**：
--    · media / observations / jobs —— 是实体，关联记录要留痕，不收
--    · record_media —— 是关联，编辑时必须能改
GRANT DELETE ON record_media TO shiliu_app;

-- ⚠️ 顺便补一条：`assert_record_media_same_farm` 触发器要在**任何**插入路径上生效，
--    但应用角色能 DELETE 关联之后，可能出现"先删后插"的中间态。
--    这里不额外加约束 —— 中间态在同一个事务里，外部看不见。
COMMENT ON TABLE record_media IS
  '实体↔媒体的关联表。⚠️ 应用角色**可以** DELETE（编辑记录时换照片是正常操作）；「不能物理删台账」那条规则管的是 media/observations，不是这里。';
