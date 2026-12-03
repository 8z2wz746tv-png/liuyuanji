-- 010 · 让 GC 能删媒体。
--
-- ⚠️ 005 里我 `REVOKE DELETE ON media` —— 当时的想法是"应用角色不能物理删用户数据"。
--    **那个原则是对的，但 `media` 不是用户台账数据**：
--    这里要删的是**从未完成上传的会话**和**被拒的照片**，
--    24 小时后本来就没有保留价值，不删就是磁盘无限长大。
--
-- ⚠️ **安全边界不在"应用角色能不能 DELETE media"，而在"哪些 media 能被删"**：
--    `record_media.media_id` 上的外键是 **ON DELETE RESTRICT** ——
--    被任何业务记录引用的媒体，**数据库层面就删不掉**。
--
--    所以这一条 GRANT 不会让"已引用的图被误删"变成可能：
--    · 外键 RESTRICT 挡引用
--    · GC 自己还会锁行复查状态 + 查 record_media（双保险）
--
-- ⚠️ 这已经是我第三次在权限上"收过头"（record_media、s3 配置、这里）。
--    共同点：**我把"不许删台账"这条原则套到了不是台账的表上。**
--    收权限时问一句"这张表存的是**用户的内容**还是**系统的中间状态**"。
GRANT DELETE ON media TO shiliu_app;

COMMENT ON TABLE media IS
  '上传会话与处理状态。⚠️ 应用角色**可以** DELETE（GC 回收未完成/被拒的上传）；被 record_media 引用的由外键 RESTRICT 保护。';
