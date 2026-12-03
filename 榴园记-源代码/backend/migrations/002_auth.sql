-- 002 · 认证：验证码、会话、refresh 轮换、偏好。
--
-- ⚠️ 这几张表的**写入口只有一个**：auth service 的事务。
--    尤其 refresh_tokens 的"消费 + 轮换"必须在同一事务里带行锁，
--    不然并发刷新会签出两个新 token（AC04 验的就是这个）。

-- ── 验证码 ──
-- ⚠️ **只存 HMAC 摘要**，不存明文（规格 02 §2.1：otp_hmac）。
--    明文只在生成那一刻存在于内存里，发完就没了。
CREATE TABLE otp_challenges (
  id                  UUID        PRIMARY KEY,
  phone_hmac          BYTEA       NOT NULL,
  otp_hmac            BYTEA       NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,
  attempts            INTEGER     NOT NULL DEFAULT 0,
  consumed_at         TIMESTAMPTZ,
  provider_message_id TEXT,
  -- 登录幂等键（规格 02：request_key UUID UNIQUE）
  request_key         UUID        NOT NULL,
  -- ⚠️ 发送状态要**分开存**：dev provider 是"没真发"，
  --    存成一个笼统的"已发送"会骗到后面所有判断（AC01/AC46）
  send_state          TEXT        NOT NULL,
  send_error_code     TEXT,
  -- ⚠️ 每 IP 限额也要按数据库查（规格 01 §4 明写：多实例时限流状态不能放进程 Map）
  ip_hmac             BYTEA       NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT otp_attempts_range CHECK (attempts >= 0 AND attempts <= 5),
  CONSTRAINT otp_send_state_ck CHECK (send_state IN ('sent','not_sent_dev','failed')),
  CONSTRAINT otp_request_key_uq UNIQUE (request_key)
);
-- ⚠️ 限额是**按号码按时间窗查的**（规格 02 §2.1：不能靠读日志）。
--    这个索引让"这个号码最近 1 分钟发了几条"是一次索引扫，不是全表扫。
CREATE INDEX otp_phone_created_idx ON otp_challenges (phone_hmac, created_at DESC);

-- ── 会话 ──
-- 上面 001 已经建了 auth_sessions。

-- ── refresh token ──
-- ⚠️ 存 **hash 不存原文**（规格 02 §2.1：token_hash BYTEA PK）。
-- ⚠️ 旧 hash **保留到 session 过期** —— 用来检测"旧 token 被重放"。
--    立刻删掉的话，重放跟"没这个 token"就分不出来了。
CREATE TABLE refresh_tokens (
  token_hash       BYTEA       PRIMARY KEY,
  session_id       UUID        NOT NULL REFERENCES auth_sessions(id) ON DELETE RESTRICT,
  expires_at       TIMESTAMPTZ NOT NULL,
  consumed_at      TIMESTAMPTZ,
  replaced_by_hash BYTEA,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_session_idx ON refresh_tokens (session_id);

-- ── refresh 重放的短时回执 ──
-- ⚠️ 规格 02 §2.1：**仅此处**允许短期可解密的 token 回执。
--    场景：客户端发出 refresh，服务端轮换成功但**响应丢了**，
--    客户端拿同一个旧 token + 同一个 key 重试，120 秒内要拿回**同一个**结果。
--    没有这张表的话，要么重放失败（用户被登出），要么再轮换一次（旧 token 重用）。
CREATE TABLE refresh_replays (
  session_id           UUID        NOT NULL REFERENCES auth_sessions(id) ON DELETE RESTRICT,
  request_key          UUID        NOT NULL,
  old_token_hash       BYTEA       NOT NULL,
  response_ciphertext  TEXT        NOT NULL,
  expires_at           TIMESTAMPTZ NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, request_key)
);
CREATE INDEX refresh_replays_expires_idx ON refresh_replays (expires_at);

-- ── 用户偏好 ──
CREATE TABLE user_settings (
  user_id               UUID        PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  version               INTEGER     NOT NULL DEFAULT 1,
  -- ⚠️ 默认 false：**没表态就是不要**，不能替农户订阅
  notifications_enabled BOOLEAN     NOT NULL DEFAULT false,
  text_size             TEXT        NOT NULL DEFAULT 'large',
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT user_settings_version_ck CHECK (version >= 1),
  CONSTRAINT user_settings_text_size_ck CHECK (text_size IN ('standard','large'))
);
