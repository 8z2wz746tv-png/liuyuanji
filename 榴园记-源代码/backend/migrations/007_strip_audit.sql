-- 007 · 元数据剥离的留痕。
--
-- ⚠️ **为什么要记这张表**：剥离是"我们替你删掉了照片里的位置信息"这件事的**证据**。
--    没有留痕的话：
--      · 出了隐私投诉，说不清到底剥没剥
--      · 想统计"多少照片带 GPS"，没有数据
--      · 剥离器有 bug 漏了一段，看不出来
--
-- ⚠️ **表里不含照片内容、不含原图** —— 只有段名、布尔值和 sha256。
--    留痕本身不能变成第二个泄漏点。
CREATE TABLE media_strip_audit (
  media_id            UUID        NOT NULL PRIMARY KEY REFERENCES media (id) ON DELETE RESTRICT,
  -- 剥掉了哪些段，如 {APP1(Exif/XMP),COM(注释)}
  removed_segments    TEXT[]      NOT NULL DEFAULT '{}',
  -- ⚠️ 语义是"**剥离前**检测到 GPS 迹象"，**不是**"用户同意共享位置"
  had_gps_metadata    BOOLEAN     NOT NULL,
  -- 剥前（= 上传的原始字节）和剥后的 sha256
  before_sha256       TEXT        NOT NULL,
  after_sha256        TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT strip_before_sha_ck CHECK (before_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT strip_after_sha_ck CHECK (after_sha256 ~ '^[0-9a-f]{64}$')
);
REVOKE UPDATE, DELETE ON media_strip_audit FROM shiliu_app;

COMMENT ON COLUMN media_strip_audit.had_gps_metadata IS
  '剥离**前**检测到 GPS 迹象。不是"用户同意共享位置"。';
