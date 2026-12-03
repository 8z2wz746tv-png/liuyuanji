-- 028：收购价 / 行情
--
-- ⚠️ 背景：首页那张价格表**是编的**，而且品种是红富士/皇冠梨/砂糖橘/阳光玫瑰/水蜜桃
--    —— 跟石榴一点关系都没有（原型留下的）。现在只能标"示例"。
--    要换成真数据，先得让它**录得进来**。
--
-- ⚠️ `price` 用 **TEXT 十进制字符串**，不是 numeric/float：
--    这个项目从 M1 起就定了"金额只收恰好两位小数的十进制字符串"
--    （packages/contracts 的 format.ts，AC17 专门验过 0.10+0.20）。
--    用 float 的话 3.85 会变成 3.8499999999999996，上屏就是那个数。
--
-- ⚠️ **只记"站里录的行情"**，不记农户自己的成交价 ——
--    后者是农户的私有数据（`harvests` / `ledger`），由服务端**算**出来给他自己看，
--    两边的来源、可信度、可见范围都不一样，混在一张表里迟早出事
--    （docs/AGENTS.md：数据分档不许混）。

CREATE TABLE market_prices (
  id          UUID        PRIMARY KEY,
  -- 品种：净皮甜 / 大红甜 / 突尼斯软籽……⚠️ 石榴的品种，不是随便什么水果
  variety     TEXT        NOT NULL,
  -- 等级：统货 / 一级 / 精品。可空
  grade       TEXT,
  price       TEXT        NOT NULL,
  -- 单位：元/斤、元/公斤。⚠️ 必填：没有单位的价没法比
  unit        TEXT        NOT NULL,
  quoted_on   DATE        NOT NULL,
  -- 报价来源：哪个市场、哪个收购商、哪个网站
  source_ref  TEXT        NOT NULL,
  source_date DATE        NOT NULL,
  note        TEXT,
  created_by  UUID        REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT market_prices_variety_ck CHECK (variety <> '' AND unit <> ''),
  -- ⚠️ 金额格式：最多三位整数 + 恰好两位小数（跟 format.ts 的 money 同一个口径）。
  --    不在数据库里放一个更松的格式 —— 那样"库里是合规的"就成了一句空话
  CONSTRAINT market_prices_price_ck CHECK (price ~ '^(0|[1-9][0-9]{0,5})\.[0-9]{2}$'),
  CONSTRAINT market_prices_source_ck CHECK (source_ref <> ''),
  -- ⚠️ 同一天、同一来源、同一品种同一等级只能有一条：录两遍就是两个价，
  --    界面上没法判断该信哪个
  CONSTRAINT market_prices_uq UNIQUE (variety, grade, unit, quoted_on, source_ref)
);

-- 首页要"这个品种最近几条"，所以按品种 + 日期倒序建索引
CREATE INDEX market_prices_lookup_idx ON market_prices (variety, quoted_on DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON market_prices TO shiliu_app;
