-- 建议的「对症」维度：这条建议是写给哪种病害的。
--
-- ⚠️ 期别（stages）和病害是两个维度：
--    原来的建议只按期别筛，识别出「炭疽病」时给的是该期农事建议，跟病对不上。
--    这里加一列存病害键；**为空 = 原行为（按期别）**，不改变已有 17 条。
-- ⚠️ 白名单与 `packages/contracts/src/vision.ts` 的 DISEASE_CLASSES 一致，
--    守门测试会比对（见 backend/test/unit 里的词表比对）。

ALTER TABLE content_items
  ADD COLUMN IF NOT EXISTS disease_classes text[];

ALTER TABLE content_items
  DROP CONSTRAINT IF EXISTS content_items_disease_classes_ck;

ALTER TABLE content_items
  ADD CONSTRAINT content_items_disease_classes_ck
  CHECK (
    disease_classes IS NULL
    OR disease_classes <@ ARRAY['alternaria','anthracnose','bacterial_blight','cercospora','healthy']::text[]
  );

COMMENT ON COLUMN content_items.disease_classes IS
  '对症病害（可为空=按期别）。取值见 contracts/vision.ts 的 DISEASE_CLASSES';
