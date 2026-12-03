-- 005 · 媒体、观察、任务队列。M2 的核心。
--
-- ⚠️ 贯穿这三张表的一条规则（规格 02 §2/§3）：
--    **媒体只有 `ready` 才可附到业务记录**。
--    没有 ready 的照片时农事正文**仍可先同步**，图片显示"待上传" ——
--    否则农户在信号差的地里拍完照，正文也存不下来了。
--
--    ⚠️ 业务 API **不保存临时路径、blob URL、永久公开 URL**。
--       存了的话，换域名/换存储/权限收紧之后，那些 URL 全变成死链或泄漏点。

-- ── media：上传会话 + 处理状态 ──
CREATE TABLE media (
  id                  UUID        NOT NULL PRIMARY KEY,
  farm_id             UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  uploaded_by         UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- ⚠️ S3 对象键。**唯一** —— 同一把钥匙不能被两个 media 指
  object_key          TEXT        NOT NULL UNIQUE,
  original_name       TEXT        NOT NULL,
  -- 客户端声明的 sha256。⚠️ **不可信**，只用来对账
  declared_sha256     TEXT,
  -- 服务端实际算出来的。**这个才是校验依据**
  actual_sha256       TEXT,
  byte_size           BIGINT      NOT NULL,
  mime_type           TEXT        NOT NULL,
  state               TEXT        NOT NULL DEFAULT 'awaiting_upload',
  failure_code        TEXT,
  -- 处理后的（缩略图/压缩）对象键。**只有 ready 才有**
  processed_object_key TEXT,
  -- 拍摄时间。⚠️ 从 EXIF 取，取不到就是 NULL，**不拿上传时间顶**
  captured_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 未完成的上传会占用空间，到期清理
  expires_at          TIMESTAMPTZ,
  version             INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT media_state_ck CHECK (state IN ('awaiting_upload','processing','ready','rejected','deleted')),
  CONSTRAINT media_name_len CHECK (length(original_name) BETWEEN 1 AND 120),
  -- ⚠️ sha256 是 64 位十六进制。格式不对的话，对账时比不出问题
  CONSTRAINT media_declared_sha_ck CHECK (declared_sha256 IS NULL OR declared_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT media_actual_sha_ck CHECK (actual_sha256 IS NULL OR actual_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT media_size_ck CHECK (byte_size > 0 AND byte_size <= 52428800),  -- 单张 ≤ 50MiB
  -- ⚠️ 只接图片。允许任意 mime 的话，上传接口就成了文件托管
  CONSTRAINT media_mime_ck CHECK (mime_type IN ('image/jpeg','image/png','image/webp','image/heic')),
  CONSTRAINT media_version_ck CHECK (version >= 1),
  -- ⚠️ **ready 必须有处理后的对象键**；其余状态不该有 ——
  --    没有这条的话会出现"显示已就绪但取不到图"
  CONSTRAINT media_ready_ck CHECK (
    (state = 'ready' AND processed_object_key IS NOT NULL)
    OR (state <> 'ready' AND processed_object_key IS NULL)
  ),
  -- ⚠️ **rejected 必须有原因** —— 让用户看到"为什么这张不合格"
  CONSTRAINT media_rejected_ck CHECK (state <> 'rejected' OR failure_code IS NOT NULL),
  -- ⚠️ **不能校验通过却没有 actual_sha256** —— 那等于没校验
  CONSTRAINT media_verified_ck CHECK (state <> 'ready' OR actual_sha256 IS NOT NULL)
);
CREATE INDEX media_farm_state_idx ON media (farm_id, state, id);

-- ── observations：一次识别（或人工判断） ──
CREATE TABLE observations (
  id                    UUID        NOT NULL,
  farm_id               UUID        NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  -- ⚠️ 只能挂 block/tree（规格 02：scope_id 限 block/tree）。**不能挂果实** ——
  --    果实是这次识别的产物，不是它的父级
  scope_id              UUID        NOT NULL,
  -- ⚠️ 拍摄时间，**不是上传时间**。农户晚上整理白天拍的照片很常见
  captured_at           TIMESTAMPTZ NOT NULL,
  -- ⚠️ **可为 NULL** —— 人工判断可以没有照片（规格 02 §2.2）
  media_id              UUID,
  task                  TEXT        NOT NULL,
  source                TEXT        NOT NULL,
  model_id              TEXT,
  model_version         TEXT,
  status                TEXT        NOT NULL,
  stage                 TEXT,
  confidence            NUMERIC(4,3),
  disease_class         TEXT,
  reason                TEXT,
  supersedes_observation_id UUID,

  version               INTEGER     NOT NULL DEFAULT 1,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ,

  PRIMARY KEY (farm_id, id),
  CONSTRAINT observations_scope_fk FOREIGN KEY (farm_id, scope_id) REFERENCES scopes (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT observations_media_fk FOREIGN KEY (media_id) REFERENCES media (id) ON DELETE RESTRICT,
  -- ⚠️ supersedes 必须是**同 farm** 的 observation（复合外键）
  CONSTRAINT observations_supersedes_fk FOREIGN KEY (farm_id, supersedes_observation_id) REFERENCES observations (farm_id, id) ON DELETE RESTRICT,
  CONSTRAINT observations_task_ck CHECK (task IN ('phenology_detection','disease_classification','manual_stage')),
  CONSTRAINT observations_source_ck CHECK (source IN ('device_model','manual')),
  CONSTRAINT observations_status_ck CHECK (status IN ('accepted','abstained')),
  -- ⚠️ **abstained 必须有 reason**（规格：模型答不上来要说清为什么）。
  --    空着的话界面只能显示"没结果"，用户不知道是没拍到还是模型不认识
  CONSTRAINT observations_abstain_reason_ck CHECK (status <> 'abstained' OR reason IS NOT NULL),
  CONSTRAINT observations_reason_len CHECK (reason IS NULL OR length(reason) <= 500),
  -- ⚠️ confidence 0..1
  CONSTRAINT observations_confidence_ck CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  -- ⚠️ **不能自己 supersede 自己** —— 循环的第一种形态。
  --    更长的环由下面的触发器挡
  CONSTRAINT observations_no_self_supersede CHECK (supersedes_observation_id IS NULL OR supersedes_observation_id <> id),
  CONSTRAINT observations_version_ck CHECK (version >= 1)
);
CREATE INDEX observations_farm_scope_idx ON observations (farm_id, scope_id, captured_at DESC, id DESC) WHERE deleted_at IS NULL;

-- ⚠️ **禁止循环 supersede**（规格 02 §2.2 明写）。
--    自环由上面的 CHECK 挡；这里挡长度 ≥2 的环。
CREATE OR REPLACE FUNCTION assert_no_supersede_cycle() RETURNS TRIGGER AS $$
DECLARE
  v_cur UUID;
  v_hops INT := 0;
BEGIN
  IF NEW.supersedes_observation_id IS NULL THEN RETURN NEW; END IF;
  v_cur := NEW.supersedes_observation_id;
  WHILE v_cur IS NOT NULL AND v_hops < 100 LOOP
    IF v_cur = NEW.id THEN
      RAISE EXCEPTION 'observation 的 supersedes 形成了环 —— 会造成无限回溯'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT supersedes_observation_id INTO v_cur
      FROM observations WHERE farm_id = NEW.farm_id AND id = v_cur;
    v_hops := v_hops + 1;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER observations_no_cycle BEFORE INSERT OR UPDATE ON observations
  FOR EACH ROW EXECUTE FUNCTION assert_no_supersede_cycle();

-- ── record_media：实体 ↔ 媒体 的关联 ──
-- ⚠️ 规格 02 §2：**不直接开放此表的写 API** ——
--    必须通过实体服务验证"目标实体和媒体同属一个 farm 且媒体 active"。
CREATE TABLE record_media (
  farm_id     UUID NOT NULL REFERENCES farms(id) ON DELETE RESTRICT,
  entity_type TEXT NOT NULL,
  entity_id   UUID NOT NULL,
  media_id    UUID NOT NULL REFERENCES media (id) ON DELETE RESTRICT,
  ordinal     INTEGER NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_type, entity_id, media_id),
  CONSTRAINT record_media_entity_ck CHECK (entity_type IN ('operation','ledger_entry','harvest','task','observation')),
  CONSTRAINT record_media_ordinal_ck CHECK (ordinal >= 0)
);
CREATE INDEX record_media_media_idx ON record_media (farm_id, media_id);

-- ⚠️ **媒体必须属于同一个 farm**（规格：不产生跨 farm 外键关系）。
--    media_id 是单列外键，复合外键在这里用不上（多态），用触发器。
CREATE OR REPLACE FUNCTION assert_record_media_same_farm() RETURNS TRIGGER AS $$
DECLARE v_media_farm UUID;
BEGIN
  SELECT farm_id INTO v_media_farm FROM media WHERE id = NEW.media_id;
  IF v_media_farm IS NULL THEN
    RAISE EXCEPTION '媒体不存在' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_media_farm <> NEW.farm_id THEN
    RAISE EXCEPTION '媒体不属于这个 farm —— 跨账号关联被拒' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER record_media_same_farm BEFORE INSERT OR UPDATE ON record_media
  FOR EACH ROW EXECUTE FUNCTION assert_record_media_same_farm();

-- ── jobs：导出 / bootstrap 快照 / 账号注销 ──
CREATE TABLE jobs (
  id             UUID        NOT NULL PRIMARY KEY,
  user_id        UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  farm_id        UUID        REFERENCES farms(id) ON DELETE RESTRICT,
  type           TEXT        NOT NULL,
  state          TEXT        NOT NULL DEFAULT 'queued',
  -- ⚠️ 幂等：同一个 requestKey 重复提交返回同一个 job（规格 02 §3）
  request_key    UUID        NOT NULL,
  request_hash   TEXT        NOT NULL,
  input          JSONB       NOT NULL DEFAULT '{}',
  artifact_key   TEXT,
  artifact_sha256 TEXT,
  byte_size      BIGINT,
  -- ⚠️ 快照必须记住它是在哪个 seq/epoch 上取的 ——
  --    不记的话，客户端没法判断"这个快照之后该从哪里接着拉"
  snapshot_seq   BIGINT,
  snapshot_epoch UUID,
  error_code     TEXT,
  error_message  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  expires_at     TIMESTAMPTZ,

  CONSTRAINT jobs_type_ck CHECK (type IN ('export','bootstrap','account_deletion')),
  CONSTRAINT jobs_state_ck CHECK (state IN ('queued','running','ready','failed','expired')),
  -- ⚠️ **ready 必须有 artifact + sha256 + 大小** ——
  --    少一个客户端就没法校验完整性，"下载了一个坏文件"是静默的数据事故
  CONSTRAINT jobs_ready_ck CHECK (
    state <> 'ready' OR (artifact_key IS NOT NULL AND artifact_sha256 IS NOT NULL AND byte_size IS NOT NULL)
  ),
  -- ⚠️ **failed 必须有 error_code** —— 否则用户只看到"失败了"不知为什么
  CONSTRAINT jobs_failed_ck CHECK (state <> 'failed' OR error_code IS NOT NULL),
  -- ⚠️ bootstrap 必须记 snapshot_seq/epoch
  CONSTRAINT jobs_bootstrap_ck CHECK (
    type <> 'bootstrap' OR state <> 'ready' OR (snapshot_seq IS NOT NULL AND snapshot_epoch IS NOT NULL)
  ),
  CONSTRAINT jobs_sha_ck CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[0-9a-f]{64}$'),
  UNIQUE (user_id, type, request_key)
);
CREATE INDEX jobs_state_idx ON jobs (state, created_at);

-- ── 收权限（跟 004 一致：应用角色不能物理删用户数据） ──
REVOKE DELETE ON media, observations, record_media, jobs FROM shiliu_app;
