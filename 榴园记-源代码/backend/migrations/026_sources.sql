-- 026：来源库（手册 / 论文 / 网站 / 专家口述）
--
-- ⚠️ 为什么需要它：`content_items` 上现在把来源**摊平成三个字段**
--    （`source_ref` / `source_date` / `source_type`）—— 结果就是
--    **同一份《xx石榴栽培手册》2023 版被打了十几遍**，每一次都可能打错一个字，
--    而且没法回答"这份资料支撑了哪些建议"。
--
-- ⚠️ 但**不是把 content_items 的三个字段删掉改成外键**，那会丢一个关键性质：
--    来源要**快照**。资料条目后来被人改了（改了日期、改了机构），
--    已经发出去的内容不该跟着变 —— 发布包里带的必须是**当时那份**。
--    所以：`sources` 是**库**（可复用、可维护），`content_items.source_id` 是**可选链接**，
--    三个快照字段仍然留着并保持权威。
--    "这条是从库里挑的" → `source_id` 有值；"这条的来源被改过" → 快照与库不一致，能查出来。
--
-- ⚠️ **不设 `updated_at` 触发器**：更新走代码，跟其它表一致。

CREATE TABLE sources (
  id          UUID        PRIMARY KEY,
  -- 能指得到的东西：URL、文献编号、书名+版次页码
  ref         TEXT        NOT NULL,
  source_type TEXT        NOT NULL,
  -- 资料本身的日期（不是录入日期）。用药类超过 5 年一律不得放开剂量，靠它判
  ref_date    DATE        NOT NULL,
  -- 发布/出版机构。可选，但填了才能在界面上按机构找
  org         TEXT,
  note        TEXT,
  created_by  UUID        REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT sources_type_ck CHECK (source_type IN ('institute', 'paper', 'manual', 'expert')),
  -- ⚠️ 空串不算"有来源"（跟 content_items_source_ck 同一个口径）
  CONSTRAINT sources_ref_ck CHECK (ref <> ''),
  -- ⚠️ 同一份资料不该有两行：ref + 日期定唯一。
  --    **没加 source_type** —— 同一份资料偶尔会被标成手册或论文，
  --    那属于"该改哪一行"的问题，不该因此多出一行重复资料
  CONSTRAINT sources_ref_uq UNIQUE (ref, ref_date)
);

CREATE INDEX sources_org_idx ON sources (org);
CREATE INDEX sources_date_idx ON sources (ref_date DESC);

-- 内容指向库里的哪一条。⚠️ 可空：历史数据（内置那 17 条）是直接写三个字段的
ALTER TABLE content_items
  ADD COLUMN source_id UUID REFERENCES sources(id) ON DELETE SET NULL;

CREATE INDEX content_items_source_idx ON content_items (source_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON sources TO shiliu_app;
