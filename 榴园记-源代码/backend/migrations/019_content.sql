-- 019：后台内容（农事建议 / 政策 / 资讯）
--
-- ⚠️ **一张表 + `kind` 区分，不是三张表**。三种内容要守的规则**是同一套**
--    （有来源、能追溯、能作废），而"谁在什么时候改的"「能不能发出去」也是同一套流程。
--    分三张表的话，守门和发布逻辑要写三遍 —— 那正是这个后台最怕的
--    （见 docs/后台管理系统清单.md §七：守门逻辑只能有一份）。
--
-- ⚠️ **`source_ref` / `source_date` 设 NOT NULL**：让"没有来源"这条
--    在**数据库层就存不进去**，而不是等打包时才判红。
--    **能存进去的错数据，迟早会被发出去。**

CREATE TABLE content_items (
  id            UUID        PRIMARY KEY,
  -- ⚠️ 三种内容共用一张表。以后加第四种（比如"常见问题"）改 CHECK 就行，不用建表
  kind          TEXT        NOT NULL,
  title         TEXT        NOT NULL,
  -- 正文。农事建议是"一句话"，政策/资讯可以长一点
  body          TEXT        NOT NULL,

  /* ── 农事建议专用（其它 kind 为 NULL） ── */
  -- ⚠️ 用 `stage`（单数）而不是数组：后台录入时选一个期别，
  --    而 `Advice.stages` 是数组 —— 映射在 service 层做。
  --    ⚠️ 存数组进数据库就只能 JSONB，那样"按期别查"要全表扫。
  stage         TEXT,
  region        TEXT,

  /* ── 剂量。⚠️ 只有 expert_approved 才允许非空 ── */
  dosage        TEXT,
  review        TEXT,
  reviewed_at   TIMESTAMPTZ,
  superseded_by UUID,

  /* ── 来源。**必填** ── */
  source_ref    TEXT        NOT NULL,
  source_date   DATE        NOT NULL,

  /* ── 状态机 ── */
  -- draft         录入中，还没交（只有录入员看得到）
  -- unreviewed    交上来了，等审定（**跟包里那 17 条同一个状态**）
  -- expert_approved 审过了，可以发
  -- deprecated    作废（必须写 superseded_by）
  status        TEXT        NOT NULL DEFAULT 'draft',

  created_by    UUID        NOT NULL REFERENCES admin_users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT content_items_kind_ck   CHECK (kind IN ('advice', 'policy', 'article')),
  CONSTRAINT content_items_status_ck CHECK (status IN ('draft', 'unreviewed', 'expert_approved', 'deprecated')),

  -- ⚠️ **非农事建议不许有 stage/region** —— 不然一页政策带着"膨大期"，
  --    查询和建议引擎都会被它污染
  CONSTRAINT content_items_advice_only_ck CHECK (
    kind = 'advice' OR (stage IS NULL AND region IS NULL AND dosage IS NULL)
  ),

  -- ⚠️ **剂量只有审定过的才许有**。这是守门规则②在数据库层的落点 ——
  --    服务端校验漏了也挡得住。**未审定的剂量等于没有出处。**
  CONSTRAINT content_items_dosage_ck CHECK (dosage IS NULL OR status = 'expert_approved'),

  -- ⚠️ **审定过就必须有审定人 + 审定时间**（守门规则③）。
  --    出事要能追到人，"系统里写着审过了但不知道谁审的"等于没审。
  CONSTRAINT content_items_review_ck CHECK (
    (status = 'expert_approved') = (review IS NOT NULL AND reviewed_at IS NOT NULL)
  ),

  -- ⚠️ **作废必须指路**（守门规则④）。
  --    ⚠️ 不在这里校验"指向的条目存在" —— 那要子查询，CHECK 里做不了。
  --       服务端和打包守门都会查（`lintAdvice` 里那条）。
  CONSTRAINT content_items_deprecated_ck CHECK (
    (status = 'deprecated') = (superseded_by IS NOT NULL)
  ),

  -- ⚠️ 空串不算"有来源"。`source_ref = ''` 能过 NOT NULL，但过不了这条
  CONSTRAINT content_items_source_ck CHECK (source_ref <> '' AND title <> '' AND body <> '')
);

-- ⚠️ **不给自己当替代**（自环）。多跳的环（A→B→A）数据库拦不住，
--    那是服务端的事 —— 但最常见的"自己指自己"这里就挡掉。
ALTER TABLE content_items
  ADD CONSTRAINT content_items_no_self_supersede_ck CHECK (superseded_by IS NULL OR superseded_by <> id);

-- ⚠️ 后台列表按 kind + status 筛，还要按更新时间倒序
CREATE INDEX content_items_kind_status_idx ON content_items (kind, status, updated_at DESC);

-- ⚠️ **发布记录**。谁在什么时候把哪一版发了出去 —— 出事要能追。
--    ⚠️ 存**签名后的完整包**（`payload` + `sig`），不是"指向当前数据"的引用：
--       内容改了之后还要能拿出**当时发出去的那一份**原始字节
--       （否则"端上验签对不上"时无从比对）。
CREATE TABLE content_releases (
  id            UUID        PRIMARY KEY,
  kind          TEXT        NOT NULL,
  version       INTEGER     NOT NULL,
  -- ⚠️ base64。端上拿它验签 —— **存的就是当时发出去的字节**
  payload       TEXT        NOT NULL,
  sig           TEXT        NOT NULL,
  released_by   UUID        NOT NULL REFERENCES admin_users(id),
  released_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- ⚠️ 回滚是"重新发布上一版"，不是"删掉这一版" —— 所以要有备注说明为什么
  note          TEXT,
  CONSTRAINT content_releases_kind_ck CHECK (kind IN ('advice', 'policy', 'article')),
  CONSTRAINT content_releases_version_uq UNIQUE (kind, version)
);

-- ⚠️ **应用角色要能用这两张表**。见 018 里同一处的说明：
--    `ALTER DEFAULT PRIVILEGES` 在手工建的库上不一定覆盖，显式授一次。
GRANT SELECT, INSERT, UPDATE, DELETE ON content_items TO shiliu_app;
GRANT SELECT, INSERT ON content_releases TO shiliu_app;
-- ⚠️ `content_releases` **不给 UPDATE / DELETE**：
--    那是发布流水，跟审计记录一个性质 —— 改它等于篡改"当时发了什么"。
--    要撤只能发新版本（`note` 里写为什么）。
