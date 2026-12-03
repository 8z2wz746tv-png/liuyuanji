-- 021：把"能被发布出去"所需的那几个字段补齐
--
-- ⚠️ **背景**：发布的包（`KbPackage.entries`）里每条建议长这样（见 src/domain/advice.ts）：
--      { id, stages: string[], region, kind, text, dosage?, source: {type,ref,date}, reviewed, review: {by,org,date}, supersededBy? }
--    而 019 建的表只存了其中一部分 —— 差的不是"好看"，是**发不出去**：
--
--    · `stage` 是**单值**，而发布格式是**数组**。内置那 17 条里有 3 条挂在两个期别上
--      （比如"干腐病 7 月进入发病盛期"跨坐果+膨大）。单值存不下 ——
--      硬发的话那 3 条会**掉一个期别**，农户在其中一个期别里就看不到它了。
--    · 没有"建议类型"（warning/operation/input）。端上 `result/index.vue` **按它选图标**，
--      缺了就是图标错或者没有。
--    · 没有 `source.type`。
--    · 审定只存了**名字**，而发布要 `{by, org, date}` —— 缺"单位"。
--
-- ⚠️ 顺手把两个**静默失效**堵死（跟 020 同一个思路：让它在数据库层就进不去）：
--    · `stages` 空 / NULL 的建议**永远不会显示**：端上 `adviceFor` 是
--      `a.stages.includes(q.stage)`，空数组一条都匹配不上。而原来的表单里
--      「期别」有个「（不限）」选项 —— 选它存进去，界面上看着好好的，
--      手机上任何期别都不显示，而且不报错。
--    · `region` 为空同理：`adviceFor` 还要求 `a.region === q.region`。
--    所以：**建议必须有期别、必须有产区**（这是"能显示出来"的最低条件）。
--
-- ⚠️ 词表白名单在这里是**手写的常量**（CHECK 里没法引用 TS）。这不是"又抄了一份"：
--    有一条守门测试把这张白名单跟 `@shiliu/contracts` 的 `STAGE_IDS` 逐项比对，
--    两边不一致就判红（test/integration/admin-content.test.ts）。

ALTER TABLE content_items RENAME COLUMN stage TO stages;
ALTER TABLE content_items
  ALTER COLUMN stages TYPE TEXT[]
  USING (CASE WHEN stages IS NULL THEN NULL ELSE ARRAY[stages] END);

ALTER TABLE content_items ADD COLUMN advice_kind TEXT;
ALTER TABLE content_items ADD COLUMN source_type TEXT;
ALTER TABLE content_items ADD COLUMN review_org TEXT;

-- 非 advice 的行不许带建议专用字段
ALTER TABLE content_items DROP CONSTRAINT content_items_advice_only_ck;
ALTER TABLE content_items ADD CONSTRAINT content_items_advice_only_ck CHECK (
  (kind = 'advice')
  OR (stages IS NULL AND region IS NULL AND dosage IS NULL AND advice_kind IS NULL)
);

-- 建议必须有期别 + 产区 + 建议类型（缺一个就发不出去或者手机上不显示）
ALTER TABLE content_items ADD CONSTRAINT content_items_advice_required_ck CHECK (
  (kind = 'advice') <= (stages IS NOT NULL AND region IS NOT NULL AND advice_kind IS NOT NULL)
);

-- 期别：至少一个，且全部在词表里
ALTER TABLE content_items ADD CONSTRAINT content_items_stages_ck CHECK (
  stages IS NULL
  OR (
    array_length(stages, 1) >= 1
    AND stages <@ ARRAY[
      'dormant', 'bud_burst', 'squaring', 'flowering', 'fruit_set',
      'fruit_growth', 'coloring', 'ripe', 'leaf_fall'
    ]::text[]
  )
);

ALTER TABLE content_items ADD CONSTRAINT content_items_advice_kind_ck CHECK (
  advice_kind IS NULL OR advice_kind IN ('operation', 'warning', 'input')
);

-- 来源类型 + "建议必须写来源类型"
ALTER TABLE content_items ADD CONSTRAINT content_items_source_type_ck CHECK (
  source_type IS NULL OR source_type IN ('institute', 'paper', 'manual', 'expert')
);
ALTER TABLE content_items ADD CONSTRAINT content_items_advice_source_ck CHECK (
  (kind = 'advice') <= (source_type IS NOT NULL)
);

-- 审定人单位跟审定人**同时有、同时无**（发布要 {by, org, date} 三样都齐）
ALTER TABLE content_items ADD CONSTRAINT content_items_review_org_ck CHECK (
  (review IS NULL) = (review_org IS NULL)
);
