-- 017：识别的**果实明细**。
--
-- ⚠️ **为什么加**（2026-10-15 用户报"果园页的树与果实不显示"）：
--    `observations` 只存"这一次识别"的结论（期别、置信度、状态），
--    **没有地方存"这一张图里检出了哪几颗果"** ——
--    于是前端的果实明细只活在一次会话的内存里，一刷新就 0 个果。
--    写路径当时只做了一半（存了 observation，丢了产物）。
--
-- ⚠️ **为什么是子表而不是 JSONB 列**：
--    果实要能被查询（"这片园子这周成熟果有几颗"），
--    塞进 JSONB 就只能全表扫 + 应用层解析。
--    而且规格 02 §2.2 明说"果实是这次识别的**产物**，不是它的父级" ——
--    本来就是一对多，子表是它的自然形状。
--
-- ⚠️ **不单独建 version / deleted_at**：果实不是独立实体，
--    它随 observation 一起生、一起亡（`ON DELETE CASCADE`）。
--    给它自己一套软删/版本，会造出"识别还在、果实被单独删了"这种
--    谁也解释不清的中间态。变更审计由 observation 那条 change_log 承担。
--
-- ⚠️ **`defects` 用 NULL 和空数组区分两件事**：
--      NULL      = 这个识别器**不判缺陷**（现在的 YOLO11n 就是这样）
--      '{}'::text[] = 判过了，**没看出问题**
--    合成一个的话，"没判"会被显示成"健康"—— 那是替模型编结论。
--    （见 docs/AGENTS.md 第三节「缺值给 null，不编 0」）

CREATE TABLE observation_fruits (
  farm_id         UUID      NOT NULL,
  observation_id  UUID      NOT NULL,
  -- ⚠️ 这张图里的第几颗，**1 起**。跟前端 `Fruit.index` 对齐
  idx             INTEGER   NOT NULL,

  -- ⚠️ 近景走病害分类器，**整图一个标签，不知道单颗期别** → 允许 NULL
  stage           TEXT,
  size_grade      TEXT,
  -- ⚠️ 单张照片没有参照物就测不出绝对尺寸，**NULL 是常态**，不是缺数据
  diameter_mm     NUMERIC(6,1),
  defects         TEXT[],
  -- 归一化检测框，0~1
  box_x           NUMERIC(6,5) NOT NULL,
  box_y           NUMERIC(6,5) NOT NULL,
  box_w           NUMERIC(6,5) NOT NULL,
  box_h           NUMERIC(6,5) NOT NULL,
  confidence      NUMERIC(4,3) NOT NULL,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (observation_id, idx),
  -- ⚠️ 复合外键：果实**不能跨 farm 挂到别的园子的识别上**
  CONSTRAINT observation_fruits_obs_fk
    FOREIGN KEY (farm_id, observation_id) REFERENCES observations (farm_id, id) ON DELETE CASCADE,
  CONSTRAINT observation_fruits_idx_ck CHECK (idx >= 1),
  -- 检测框必须在归一化范围内。越界说明模型输出或换算写错了，不该静默存下来
  CONSTRAINT observation_fruits_box_ck CHECK (
    box_x >= 0 AND box_x <= 1 AND box_y >= 0 AND box_y <= 1
    AND box_w > 0 AND box_w <= 1 AND box_h > 0 AND box_h <= 1
    AND box_x + box_w <= 1.00001 AND box_y + box_h <= 1.00001
  ),
  CONSTRAINT observation_fruits_conf_ck CHECK (confidence >= 0 AND confidence <= 1)
);

-- 按识别查果实是主路径（列表接口一次捞一批）
CREATE INDEX observation_fruits_farm_obs_idx ON observation_fruits (farm_id, observation_id);

COMMENT ON TABLE observation_fruits IS
  '识别的果实明细。随 observation 级联删除；defects 为 NULL 表示该识别器不判缺陷';
