-- 009 · 上像素数约束（**第二步**）。
--
-- ⚠️ 前置条件：`scripts/backfill-pixels.ts` 已经把所有 ready 行的
--    `pixel_count` 回填完（回填不了的标了 rejected + PIXEL_UNREADABLE）。
--
--    所以这一步**不需要**再放宽约束 —— 数据已经满足。
--    如果这里失败，说明回填没跑完，**应该先把回填跑完，不是改约束**。
ALTER TABLE media ADD CONSTRAINT media_pixel_ck CHECK (
  pixel_count IS NULL OR (pixel_count > 0 AND pixel_count <= 40000000)
);
-- ⚠️ **ready 必须有像素数** —— 没有的话就是"没检查过解压炸弹就当合格"
ALTER TABLE media ADD CONSTRAINT media_ready_pixel_ck CHECK (state <> 'ready' OR pixel_count IS NOT NULL);
-- ⚠️ **ready 不能是多帧图** —— 规格要求拒绝动画，不默默截首帧
ALTER TABLE media ADD CONSTRAINT media_ready_not_animated CHECK (state <> 'ready' OR is_animated = false);
