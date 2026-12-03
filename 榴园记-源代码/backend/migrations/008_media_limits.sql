-- 008 · 照片限制：8MiB + 像素数 + 动画标记（**第一步：加列，不上约束**）
--
-- ⚠️ **我 005 里写的是 50MiB，规格是 8MiB**（01 §83：「照片8MiB/张」）。
--    读漏了规格里的一句，写了个"看起来也合理"的更大的值 ——
--    这种错不会报错，只会让**配额和防解压炸弹的前提全部失效**。
--
-- ⚠️ 为什么拆成两步（008 加列、009 上约束）：
--    加约束时实测失败 —— 已有的 ready 行 `pixel_count` 是 NULL，
--    而 **ready 必须有像素数**（没检查过解压炸弹就不能当合格）。
--
--    正确做法是标准的**加列 → 回填 → 再上约束**：
--    `scripts/backfill-pixels.ts` 真去读对象存储里的文件、解析文件头回填。
--    SQL 里补算不了（要读文件、要解析）。
--
--    ⚠️ **不为装约束而放宽它**：那 82 行的像素数我们**真的不知道**，
--       把约束放宽成"可以为空"等于承认"没检查也算合格"。
ALTER TABLE media DROP CONSTRAINT media_size_ck;
ALTER TABLE media ADD CONSTRAINT media_size_ck CHECK (byte_size > 0 AND byte_size <= 8388608);

ALTER TABLE media ADD COLUMN pixel_count BIGINT;
ALTER TABLE media ADD COLUMN is_animated BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN media.pixel_count IS
  '解析文件头得到的宽×高。⚠️ 挡「8MiB 但解压后上亿像素」的解压炸弹。约束在 009。';
COMMENT ON COLUMN media.is_animated IS
  '多帧图片（APNG/动画 WebP）。⚠️ 规格要求拒绝，不默默截首帧。';
