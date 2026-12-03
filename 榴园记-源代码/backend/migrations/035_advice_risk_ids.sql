-- 建议的「天气风险对策」维度：这条建议写给哪种天气风险（暴雨/霜冻/高温…）。
--
-- ⚠️ 跟 disease_classes 并列：期别（stages）= 什么时候做什么；
--    病害（disease_classes）= 得什么病怎么治；风险（risk_ids）= 遇到哪种天气怎么办。
--    三个维度互不替代，混在一起会同时错三边。
-- ⚠️ 白名单与 contracts 的 ADVICE_RISK_IDS 一致。

ALTER TABLE content_items
  ADD COLUMN IF NOT EXISTS risk_ids text[];

ALTER TABLE content_items
  DROP CONSTRAINT IF EXISTS content_items_risk_ids_ck;

ALTER TABLE content_items
  ADD CONSTRAINT content_items_risk_ids_ck
  CHECK (
    risk_ids IS NULL
    OR risk_ids <@ ARRAY['crack','sunburn','frost','disease_rain','bloom_rain','wind','drought','hail']::text[]
  );

COMMENT ON COLUMN content_items.risk_ids IS
  '天气风险对策（可为空=按期别）。取值见 contracts/advice.ts 的 ADVICE_RISK_IDS';
