-- 029：区域性病虫害 / 物候观测（农技站录的那一份）
--
-- ⚠️ 跟农户端的 `observations` **不是一回事**，别混：
--    · `observations`（已存在）是**某个农户自己园子**里拍到的，带照片、按 scope 归属
--    · 这张表是**站里对一片产区**的判断（"今年干腐病偏重"），没有具体地块
--    前者的用途是农户自己的记录，后者是**给所有人看的预警**。
--    数据分档不许混（docs/AGENTS.md §六）：来源、可信度、可见范围三样都不同。
--
-- ⚠️ 有 `status` 而不是直接发布：站里先记下来，确认之后再进包。
--    没有这一步的话，一次误判会直接推到所有农户手机上。

CREATE TABLE region_observations (
  id           UUID        PRIMARY KEY,
  region       TEXT        NOT NULL,
  kind         TEXT        NOT NULL,
  -- 观测对象：干腐病 / 桃蛀螟 / 萌芽期 / 冻害……
  subject      TEXT        NOT NULL,
  -- 发生程度。⚠️ 三档，不给"数值" —— 区域级的发生程度本来就是定性的，
  --    编一个百分数出来只会让人以为它很准
  level        TEXT        NOT NULL,
  observed_on  DATE        NOT NULL,
  -- 关联期别（可空）。端上可以据此只在该期别提示
  stages       TEXT[],
  detail       TEXT        NOT NULL,
  source_ref   TEXT        NOT NULL,
  source_date  DATE        NOT NULL,
  status       TEXT        NOT NULL,
  created_by   UUID        REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT region_observations_kind_ck CHECK (kind IN ('pest', 'disease', 'phenology', 'weather_damage')),
  CONSTRAINT region_observations_level_ck CHECK (level IN ('low', 'medium', 'high')),
  CONSTRAINT region_observations_status_ck CHECK (status IN ('draft', 'published', 'archived')),
  CONSTRAINT region_observations_text_ck CHECK (region <> '' AND subject <> '' AND detail <> '' AND source_ref <> ''),
  -- ⚠️ 期别只认词表（同 content_items_stages_ck 的白名单，另有守门测试比对代码词表）
  CONSTRAINT region_observations_stages_ck CHECK (
    stages IS NULL
    OR (
      array_length(stages, 1) >= 1
      AND stages <@ ARRAY[
        'dormant', 'bud_burst', 'squaring', 'flowering', 'fruit_set',
        'fruit_growth', 'coloring', 'ripe', 'leaf_fall'
      ]::text[]
    )
  ),
  -- ⚠️ 同一天、同一区域、同一对象只记一条：记两条的话"今年到底偏不偏重"要看哪条？
  CONSTRAINT region_observations_uq UNIQUE (region, subject, observed_on)
);

CREATE INDEX region_observations_lookup_idx ON region_observations (region, observed_on DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON region_observations TO shiliu_app;
