-- 001 · 身份与果园骨架。
--
-- 覆盖规格 02 §2.1 的第一部分：users / auth_sessions / farms / scopes。
-- ⚠️ OTP 相关的三张表放 002 —— 它们依赖 users，分开放便于单独回看。

-- ⚠️ 全部用 `timestamptz`，不用 `timestamp`。
--    `timestamp` 不带时区，跨时区读写会静默偏移 —— 农户记的"几月几号"会错一天。
--    规格 02 §1：createdAt/updatedAt 是服务端 UTC RFC3339，TIMESTAMPTZ。

CREATE TABLE users (
  id                UUID        PRIMARY KEY,
  -- 明文手机号受控字段加密后存这里（规格 02 §2.1）
  phone_ciphertext  TEXT        NOT NULL,
  -- HMAC(phone) 唯一索引。查询走这个，不解密全表
  phone_hmac        BYTEA       NOT NULL,
  status            TEXT        NOT NULL DEFAULT 'active',
  terms_version     TEXT        NOT NULL,
  privacy_version   TEXT        NOT NULL,
  consented_at      TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_status_ck CHECK (status IN ('active','deletion_pending')),
  CONSTRAINT users_phone_hmac_uq UNIQUE (phone_hmac)
);

CREATE TABLE auth_sessions (
  id            UUID        PRIMARY KEY,
  user_id       UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  platform      TEXT        NOT NULL,
  device_label  TEXT,
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT auth_sessions_platform_ck CHECK (platform IN ('h5','app')),
  -- 规格 02：device_label ≤ 80
  CONSTRAINT auth_sessions_label_len CHECK (device_label IS NULL OR length(device_label) <= 80)
);
-- 规格 02 明写：索引 user_id, revoked_at
CREATE INDEX auth_sessions_user_revoked_idx ON auth_sessions (user_id, revoked_at);

CREATE TABLE farms (
  id             UUID        PRIMARY KEY,
  owner_user_id  UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- 首版固定，不允许改（规格 02 §1）
  timezone       TEXT        NOT NULL DEFAULT 'Asia/Shanghai',
  currency       TEXT        NOT NULL DEFAULT 'CNY',
  -- 同步纪元。410 重置时换一个（AC32）
  sync_epoch     UUID        NOT NULL,
  -- 提交序号水位。⚠️ **不是 nextval**（规格 07 §不可变规则 3）
  change_seq     BIGINT      NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT farms_tz_ck CHECK (timezone = 'Asia/Shanghai'),
  CONSTRAINT farms_currency_ck CHECK (currency = 'CNY')
);
-- 规格 02：索引 owner_user_id, id
CREATE INDEX farms_owner_idx ON farms (owner_user_id, id);

-- ── scopes：园子/片区/树/果实四层一棵树 ──
-- ⚠️ 规格 02 §2.1 第 1 条：根 plot 的 id **等于** farm.id，每 farm 恰好一个活 root。
-- ⚠️ 所有跨业务关联用 (farm_id,id) 复合键，单 UUID 挡不住跨账号关联。
CREATE TABLE scopes (
  id                UUID        NOT NULL,
  farm_id           UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  kind              TEXT        NOT NULL,
  parent_id         UUID,
  label             TEXT        NOT NULL,
  cultivar          TEXT,
  note              TEXT,
  lat               NUMERIC(9,6),
  lon               NUMERIC(9,6),
  area_mu           NUMERIC(10,3),
  planted_on        DATE,
  planting_precision TEXT,
  traits            TEXT[]      NOT NULL DEFAULT '{}',
  reported_health   TEXT,
  archived          BOOLEAN     NOT NULL DEFAULT false,
  observation_id    UUID,
  fruit_index       INTEGER,

  -- 公用版本列（规格 02 §1）
  version           INTEGER     NOT NULL DEFAULT 1,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ,

  PRIMARY KEY (farm_id, id),
  CONSTRAINT scopes_kind_ck CHECK (kind IN ('plot','block','tree','fruit')),
  CONSTRAINT scopes_version_ck CHECK (version >= 1),
  -- 规格 02：label ≤ 80、cultivar ≤ 80、note ≤ 2000
  CONSTRAINT scopes_label_len CHECK (length(label) BETWEEN 1 AND 80),
  CONSTRAINT scopes_cultivar_len CHECK (cultivar IS NULL OR length(cultivar) <= 80),
  CONSTRAINT scopes_note_len CHECK (note IS NULL OR length(note) <= 2000),
  -- 规格 02 §2.1 第 3 条：lat/lon 同时为空或同时有效
  CONSTRAINT scopes_latlon_both_or_none CHECK ((lat IS NULL) = (lon IS NULL)),
  CONSTRAINT scopes_lat_range CHECK (lat IS NULL OR (lat >= -90 AND lat <= 90)),
  CONSTRAINT scopes_lon_range CHECK (lon IS NULL OR (lon >= -180 AND lon <= 180)),
  -- 规格 02：面积范围 0.001—1000000.000
  CONSTRAINT scopes_area_range CHECK (area_mu IS NULL OR (area_mu >= 0.001 AND area_mu <= 1000000.000)),
  -- 规格 02 §2.1 第 4 条：plantedOn 与 precision 同空或同非空
  CONSTRAINT scopes_planted_pair CHECK ((planted_on IS NULL) = (planting_precision IS NULL)),
  CONSTRAINT scopes_precision_ck CHECK (planting_precision IS NULL OR planting_precision IN ('day','month')),
  -- month 精度必须是当月 01 日（规格 02 §2.1 第 4 条）
  CONSTRAINT scopes_month_first_day CHECK (planting_precision IS DISTINCT FROM 'month' OR date_part('day', planted_on) = 1),
  CONSTRAINT scopes_health_ck CHECK (reported_health IS NULL OR reported_health IN ('normal','needs_attention','unknown')),
  -- traits 最多 12 个（规格 02 §2.1）
  CONSTRAINT scopes_traits_len CHECK (array_length(traits, 1) IS NULL OR array_length(traits, 1) <= 12),
  -- 规格 02 §2.1 第 9 条：archived 只允许 block/tree
  CONSTRAINT scopes_archived_kind CHECK (NOT archived OR kind IN ('block','tree')),
  -- 规格 02 §2.1 第 5 条：fruit 必须有 observation_id 和 fruit_index，其他 kind 必须为空
  CONSTRAINT scopes_fruit_fields CHECK (
    (kind = 'fruit' AND observation_id IS NOT NULL AND fruit_index IS NOT NULL AND fruit_index >= 1)
    OR (kind <> 'fruit' AND observation_id IS NULL AND fruit_index IS NULL)
  ),
  -- 规格 02 §2.1 第 4 条：只有 tree 能填树专属字段
  CONSTRAINT scopes_tree_only_fields CHECK (
    kind = 'tree'
    OR (planted_on IS NULL AND traits = '{}' AND reported_health IS NULL)
  ),
  -- 规格 02 §2.1 第 9 条：plot / fruit 必须 archived = false
  CONSTRAINT scopes_plot_fruit_not_archived CHECK (kind IN ('block','tree') OR archived = false),
  -- 规格 02 §2.1 第 5 条：fruit 的 label 由"本次第 N 个"生成，且 fruit 不许 cultivar/坐标/面积
  CONSTRAINT scopes_fruit_no_extras CHECK (
    kind <> 'fruit' OR (cultivar IS NULL AND lat IS NULL AND lon IS NULL AND area_mu IS NULL)
  ),
  -- 规格 02 §2.1：areaMu 仅 plot/block 可填
  CONSTRAINT scopes_area_kind CHECK (area_mu IS NULL OR kind IN ('plot','block')),

  -- 规格 02 §2.1 第 1 条：父级必须同 farm（复合 FK 而不是单 UUID）
  CONSTRAINT scopes_parent_fk FOREIGN KEY (farm_id, parent_id) REFERENCES scopes (farm_id, id) ON DELETE RESTRICT
);

-- 规格 02 §2.1 第 1 条：每 farm 恰好一个活 root plot
CREATE UNIQUE INDEX scopes_one_root_per_farm ON scopes (farm_id)
  WHERE kind = 'plot' AND deleted_at IS NULL;

-- 规格 02 §2.1 第 6 条：tree 的 label 在同 block 内活跃记录中唯一（大小写归一）
--   block 的 label 在同 root 中同理 —— 用 **部分唯一索引**，不只做先查后插
CREATE UNIQUE INDEX scopes_tree_label_uq ON scopes (farm_id, parent_id, lower(label))
  WHERE kind = 'tree' AND deleted_at IS NULL;
CREATE UNIQUE INDEX scopes_block_label_uq ON scopes (farm_id, lower(label))
  WHERE kind = 'block' AND deleted_at IS NULL;

-- 规格 02 §2.1 第 5 条：UNIQUE(farm_id, observation_id, fruit_index)
CREATE UNIQUE INDEX scopes_fruit_uq ON scopes (farm_id, observation_id, fruit_index)
  WHERE kind = 'fruit' AND deleted_at IS NULL;

-- 常用查询：按 farm + kind 找活的作用域
CREATE INDEX scopes_farm_kind_idx ON scopes (farm_id, kind) WHERE deleted_at IS NULL;
