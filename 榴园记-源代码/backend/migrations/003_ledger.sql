-- 003 · 台账：农事、收支、采收、任务、变更日志、回执。
--
-- ⚠️ 三条贯穿全表的设计：
--
-- ① **公用版本列**（id/farm_id/version/created_at/updated_at/deleted_at）。
--    创建 version=1，每次成功替换/删除/恢复 +1。**只有服务端能赋值**。
--    客户端传 version 是"我以为它是第几版"，服务端据此做乐观锁（AC12）。
--
-- ② **所有跨业务关联用 (farm_id, id) 复合键**（规格 02 §1）。
--    单 UUID 外键挡不住跨账号关联 —— AC06 验的就是这个。
--
-- ③ **物理外键默认 RESTRICT**，不级联删除用户账本。
--    软删除、回收站、隐私清除是**三条不同路径**（规格 02 §1）。

-- ── 变更日志：同步游标的来源 ──
-- ⚠️ 规格 07 §不可变规则 3：**禁止 nextval 充当提交水位**。
--    所有业务写走**同一个 farm 锁序号服务** —— 见 `next_change_seq()`。
--    为什么不能用 sequence：sequence 的值在事务提交前就分配了，
--    所以"序号小的先提交"不成立，增量同步会**跳过**晚提交的小序号（AC30）。
CREATE TABLE change_log (
  farm_id        UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  -- 提交水位。由 next_change_seq() 在同一事务里取
  seq            BIGINT      NOT NULL,
  entity_type    TEXT        NOT NULL,
  entity_id      UUID        NOT NULL,
  version        INTEGER     NOT NULL,
  op             TEXT        NOT NULL,
  -- ⚠️ 只存"变了哪些字段"和必要标识，**不存用户正文**（规格 02：便于隐私清除）
  changed_fields TEXT[]      NOT NULL DEFAULT '{}',
  -- 同步纪元。410 重置后换一个，老的 cursor 会被拒（AC32）
  sync_epoch     UUID        NOT NULL,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (farm_id, seq),
  CONSTRAINT change_log_op_ck CHECK (op IN ('create','update','delete','restore')),
  CONSTRAINT change_log_version_ck CHECK (version >= 1)
);
CREATE INDEX change_log_entity_idx ON change_log (farm_id, entity_type, entity_id);

-- ── 提交水位：按 farm 串行取号 ──
-- ⚠️ 取号时**锁住 farm 行**，保证同一 farm 的变更序号严格单调，
--    且拿到号的顺序 == 提交顺序。这是增量同步"不漏不重"的前提（AC30）。
CREATE FUNCTION next_change_seq(p_farm_id UUID) RETURNS BIGINT AS $$
DECLARE
  v_seq BIGINT;
BEGIN
  UPDATE farms SET change_seq = change_seq + 1
   WHERE id = p_farm_id
  RETURNING change_seq INTO v_seq;
  IF v_seq IS NULL THEN
    RAISE EXCEPTION 'farm % 不存在', p_farm_id;
  END IF;
  RETURN v_seq;
END;
$$ LANGUAGE plpgsql;

-- ── 农事 ──
CREATE TABLE operations (
  id                UUID        NOT NULL,
  farm_id           UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  scope_id          UUID        NOT NULL,
  kind              TEXT        NOT NULL,
  -- ⚠️ 只有 kind='other' 才能有自定义名，其余必须为空（AC14）
  custom_label      TEXT,
  -- ⚠️ **occurred_on 是真实作业日，不是创建时间**（规格 02 §1）。
  --    农户晚上补记昨天的活，两种日期必须分开。
  occurred_on       DATE        NOT NULL,
  occurred_time     TIME,
  note              TEXT,
  worked_area_mu    NUMERIC(10,3),
  irrigation_volume_m3 NUMERIC(12,3),
  duration_minutes  INTEGER,

  version           INTEGER     NOT NULL DEFAULT 1,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ,

  PRIMARY KEY (farm_id, id),
  CONSTRAINT operations_scope_fk FOREIGN KEY (farm_id, scope_id) REFERENCES scopes (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT operations_kind_ck CHECK (kind IN
    ('irrigation','fertilize','spray','prune','thin_fruit','bag','weed','harvest_prep','other')),
  -- AC14：custom_label ≤ 12 且只有 other 能填
  CONSTRAINT operations_custom_ck CHECK (
    (kind = 'other' AND custom_label IS NOT NULL AND length(custom_label) BETWEEN 1 AND 12)
    OR (kind <> 'other' AND custom_label IS NULL)
  ),
  CONSTRAINT operations_note_len CHECK (note IS NULL OR length(note) <= 2000),
  CONSTRAINT operations_version_ck CHECK (version >= 1),
  -- 规格 02：duration 1..10080 分钟（最多 7 天）
  CONSTRAINT operations_duration_ck CHECK (duration_minutes IS NULL OR (duration_minutes >= 1 AND duration_minutes <= 10080)),
  CONSTRAINT operations_area_ck CHECK (worked_area_mu IS NULL OR (worked_area_mu >= 0.001 AND worked_area_mu <= 1000000.000)),
  -- AC20：作业日不能是未来（这里只挡明显离谱的；"当地今天"由服务层判）
  CONSTRAINT operations_occurred_range CHECK (occurred_on >= DATE '1900-01-01')
);
CREATE INDEX operations_farm_date_idx ON operations (farm_id, occurred_on DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX operations_scope_kind_idx ON operations (farm_id, scope_id, kind, occurred_on) WHERE deleted_at IS NULL;

-- ── 农事用料 ──
CREATE TABLE operation_materials (
  farm_id        UUID        NOT NULL,
  operation_id   UUID        NOT NULL,
  ordinal        INTEGER     NOT NULL,
  product_name   TEXT        NOT NULL,
  registration_no TEXT,
  quantity       NUMERIC(12,3) NOT NULL,
  unit           TEXT        NOT NULL,
  water_volume_l NUMERIC(12,3),
  -- 标签上的安全间隔。⚠️ **采前安全期**跟"用药间隔"是两回事
  label_pre_harvest_interval_days INTEGER,
  label_reference TEXT,
  PRIMARY KEY (farm_id, operation_id, ordinal),
  CONSTRAINT materials_op_fk FOREIGN KEY (farm_id, operation_id) REFERENCES operations (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT materials_name_len CHECK (length(product_name) BETWEEN 1 AND 120),
  CONSTRAINT materials_reg_len CHECK (registration_no IS NULL OR length(registration_no) <= 80),
  constraint materials_qty_range CHECK (quantity >= 0.001 AND quantity <= 999999999.999),
  constraint materials_interval_range CHECK (label_pre_harvest_interval_days IS NULL OR (label_pre_harvest_interval_days >= 0 AND label_pre_harvest_interval_days <= 365)),
  constraint materials_ref_len CHECK (label_reference IS NULL OR length(label_reference) <= 500)
);

-- ── 收支 ──
CREATE TABLE ledger_entries (
  id                  UUID        NOT NULL,
  farm_id             UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  scope_id            UUID        NOT NULL,
  direction           TEXT        NOT NULL,
  category            TEXT        NOT NULL,
  -- ⚠️ NUMERIC(11,2)，**不用 JS 浮点**（规格 02 §1）。AC17 验纯十进制。
  amount              NUMERIC(11,2) NOT NULL,
  occurred_on         DATE        NOT NULL,
  occurred_time       TIME,
  counterparty        TEXT,
  related_operation_id UUID,
  related_harvest_id  UUID,
  note                TEXT,

  version             INTEGER     NOT NULL DEFAULT 1,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ,

  PRIMARY KEY (farm_id, id),
  CONSTRAINT ledger_scope_fk FOREIGN KEY (farm_id, scope_id) REFERENCES scopes (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT ledger_direction_ck CHECK (direction IN ('expense','income')),
  -- ⚠️ **金额必须 > 0**，正负由 direction 表达（规格 02 §1：不收负金额）
  CONSTRAINT ledger_amount_range CHECK (amount > 0 AND amount < 1000000000),
  CONSTRAINT ledger_note_len CHECK (note IS NULL OR length(note) <= 2000),
  CONSTRAINT ledger_counterparty_len CHECK (counterparty IS NULL OR length(counterparty) <= 120),
  CONSTRAINT ledger_version_ck CHECK (version >= 1),
  CONSTRAINT ledger_occurred_range CHECK (occurred_on >= DATE '1900-01-01'),
  -- ⚠️ 关联的农事/采收必须**同 farm**（复合外键）
  CONSTRAINT ledger_op_fk FOREIGN KEY (farm_id, related_operation_id) REFERENCES operations (farm_id, id) ON DELETE RESTRICT
);
CREATE INDEX ledger_farm_date_idx ON ledger_entries (farm_id, occurred_on DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX ledger_dir_cat_idx ON ledger_entries (farm_id, direction, category, occurred_on) WHERE deleted_at IS NULL;

-- ── 采收 ──
CREATE TABLE harvests (
  id           UUID        NOT NULL,
  farm_id      UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  scope_id     UUID        NOT NULL,
  occurred_on  DATE        NOT NULL,
  occurred_time TIME,
  -- ⚠️ 统一 kg。页面可以显示斤，**保存前用十进制精确转换**（1 斤 = 0.5 kg）
  weight_kg    NUMERIC(12,3) NOT NULL,
  grade        TEXT,
  note         TEXT,

  version      INTEGER     NOT NULL DEFAULT 1,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at   TIMESTAMPTZ,

  PRIMARY KEY (farm_id, id),
  CONSTRAINT harvests_scope_fk FOREIGN KEY (farm_id, scope_id) REFERENCES scopes (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT harvests_weight_range CHECK (weight_kg > 0 AND weight_kg <= 999999999.999),
  CONSTRAINT harvests_grade_len CHECK (grade IS NULL OR length(grade) <= 40),
  CONSTRAINT harvests_note_len CHECK (note IS NULL OR length(note) <= 2000),
  CONSTRAINT harvests_version_ck CHECK (version >= 1),
  CONSTRAINT harvests_occurred_range CHECK (occurred_on >= DATE '1900-01-01')
);
CREATE INDEX harvests_farm_date_idx ON harvests (farm_id, occurred_on DESC, id DESC) WHERE deleted_at IS NULL;

-- 收支关联采收（要等 harvests 建好才能加这个外键）
ALTER TABLE ledger_entries
  ADD CONSTRAINT ledger_harvest_fk FOREIGN KEY (farm_id, related_harvest_id)
  REFERENCES harvests (farm_id, id) ON DELETE RESTRICT;

-- ── 任务 ──
CREATE TABLE tasks (
  id                   UUID        NOT NULL,
  farm_id              UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  scope_id             UUID        NOT NULL,
  title                TEXT        NOT NULL,
  due_on               DATE        NOT NULL,
  status               TEXT        NOT NULL DEFAULT 'open',
  -- ⚠️ **只能由服务端按状态设**，客户端传它要拒（AC22）
  completed_at         TIMESTAMPTZ,
  related_operation_id UUID,
  note                 TEXT,

  version              INTEGER     NOT NULL DEFAULT 1,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at           TIMESTAMPTZ,

  PRIMARY KEY (farm_id, id),
  CONSTRAINT tasks_scope_fk FOREIGN KEY (farm_id, scope_id) REFERENCES scopes (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT tasks_status_ck CHECK (status IN ('open','done','cancelled')),
  -- ⚠️ AC22：completed_at 与 status **必须一致** ——
  --    这是数据库层的保证，不只靠服务层代码写对
  CONSTRAINT tasks_completed_consistency CHECK (
    (status = 'done' AND completed_at IS NOT NULL)
    OR (status <> 'done' AND completed_at IS NULL)
  ),
  CONSTRAINT tasks_title_len CHECK (length(title) BETWEEN 1 AND 80),
  CONSTRAINT tasks_note_len CHECK (note IS NULL OR length(note) <= 2000),
  CONSTRAINT tasks_version_ck CHECK (version >= 1),
  CONSTRAINT tasks_op_fk FOREIGN KEY (farm_id, related_operation_id) REFERENCES operations (farm_id, id) ON DELETE RESTRICT
);
CREATE INDEX tasks_farm_status_idx ON tasks (farm_id, status, due_on, id) WHERE deleted_at IS NULL;

-- ── 变更回执（幂等） ──
-- ⚠️ AC10/AC11：同一个 operationId 重放 100 次只产生 1 条业务行。
--    这张表就是那个"记账本"。
CREATE TABLE mutation_receipts (
  farm_id         UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  operation_id    UUID        NOT NULL,
  user_id         UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  device_id       UUID,
  -- ⚠️ 请求内容指纹。同一个 operationId 换了 payload → IDEMPOTENCY_CONFLICT（AC11）
  request_hash    TEXT        NOT NULL,
  entity_type     TEXT,
  entity_id       UUID,
  entity_version  INTEGER,
  change_sequence BIGINT,
  result          JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (farm_id, operation_id)
);
CREATE INDEX mutation_receipts_created_idx ON mutation_receipts (created_at);

-- ── 已清理实体的墓碑 ──
-- ⚠️ 规格 02：实体物理清理时写入，账号存续期间保留，
--    阻止"换个 operationId 复用已清理的 entityId"。**不含用户正文**。
CREATE TABLE entity_tombstones (
  farm_id      UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  entity_type  TEXT        NOT NULL,
  entity_id    UUID        NOT NULL,
  last_version INTEGER     NOT NULL,
  purged_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (farm_id, entity_type, entity_id)
);
