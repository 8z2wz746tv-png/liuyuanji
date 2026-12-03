/**
 * refresh 轮换 + 重用检测 + 会话吊销。
 *
 * 三个场景不能混成一个"刷新失败"：
 * ① 正常轮换：旧 token 作废、发新的、**旧 hash 留着不删**；
 * ② 响应丢失后重试（同 key、120 秒内）：返回**同一个**新 token ——
 *    没有这条，弱网下刷新一次就被登出；
 * ③ 旧 token 换了个 key 再用 = 被偷了 → **撤销整个 session**
 *    （只拒这一次不够，小偷手里还有刚拿到的新 token）。
 * ⚠️ 旧 hash 必须留到 session 过期：立刻删掉的话 ② 和 ③ 就分不出来，
 *    都表现为"查不到这个 token"。
 */
import type { Pool } from 'pg'

import type { AppConfig } from '../../config.ts'
import { hashToken, REFRESH_TTL_SECONDS, type TokenService } from './token.ts'

export const REPLAY_TTL_SECONDS = 120

export type RefreshOutcome =
  | { ok: true; accessToken: string; refreshToken: string; replayed: boolean }
  | { ok: false; error: 'REFRESH_INVALID' | 'SESSION_REVOKED' | 'REFRESH_REUSED' }

export interface RefreshDeps {
  pool: Pool
  config: AppConfig
  tokens: TokenService
  now?: () => number
}

/**
 * refresh 轮换、响应丢失后的重放、旧 token 重用检测、会话吊销。
 * `buildApp()` 建一个实例，`registerAuthRoutes` 与 auth-guard 都拿它。
 */
export class RefreshService {
  private readonly deps: RefreshDeps
  constructor(deps: RefreshDeps) {
    this.deps = deps
  }

  private get now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /**
   * 轮换。**整个流程一个事务**，关键行 `FOR UPDATE`。
   *
   * 并发同旧 token：第二个事务会阻塞在行锁上，等第一个提交后
   * 它查到的 `consumed_at` 已非空 —— 走 ② 或 ③ 的分支，
   * **不会签出两个新 token**。
   */
  /**
   * @param rawToken 客户端带来的 refresh 原文：h5 从 cookie `refresh_token` 取，
   *   app 从 body `refreshToken` 取（都在 `POST /auth/refresh` 里选定）
   * @param requestKey 请求头 `Idempotency-Key`（UUID），落 `refresh_replays.request_key`
   * @returns 成功给新 access + 新 refresh + `replayed` 标记，路由据此回响应并种 cookie；
   *   失败给三种原因，路由统一翻成 401 `UNAUTHENTICATED`
   * @sideEffect 写 `refresh_tokens`（旧行 consumed_at、新行）、`refresh_replays`、
   *   `auth_sessions.last_seen_at`；撞到重用时给 `auth_sessions.revoked_at` 赋值
   */
  async rotate(rawToken: string, requestKey: string): Promise<RefreshOutcome> {
    const now = this.now
    const hash = hashToken(rawToken)
    const client = await this.deps.pool.connect()
    try {
      await client.query('BEGIN')

      const t = await client.query<{
        session_id: string
        consumed_at: Date | null
        expires_at: Date
        user_id: string
        revoked_at: Date | null
      }>(
        `SELECT rt.session_id, rt.consumed_at, rt.expires_at, s.user_id, s.revoked_at
           FROM refresh_tokens rt
           JOIN auth_sessions s ON s.id = rt.session_id
          WHERE rt.token_hash = $1
          FOR UPDATE OF rt`,
        [Buffer.from(hash, 'hex')]
      )
      const row = t.rows[0]
      if (!row) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'REFRESH_INVALID' }
      }
      if (row.revoked_at !== null) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'SESSION_REVOKED' }
      }
      if (row.expires_at.getTime() < now) {
        await client.query('ROLLBACK')
        return { ok: false, error: 'REFRESH_INVALID' }
      }

      if (row.consumed_at !== null) {
        /* ── 旧 token 又被用了 ── */
        // ② 同一个 key、120 秒内 → 拿回同一个结果（响应丢了在重试）
        const replay = await client.query<{ response_ciphertext: string; expires_at: Date }>(
          `SELECT response_ciphertext, expires_at FROM refresh_replays
            WHERE session_id = $1 AND request_key = $2`,
          [row.session_id, requestKey]
        )
        const rp = replay.rows[0]
        if (rp && rp.expires_at.getTime() > now) {
          const plain = this.deps.tokens.openReplay(rp.response_ciphertext)
          await client.query('COMMIT')
          if (plain === null) return { ok: false, error: 'REFRESH_INVALID' }
          const parsed = JSON.parse(plain) as { accessToken: string; refreshToken: string }
          return { ok: true, ...parsed, replayed: true }
        }
        // ③ 换了 key 再用 = 被偷了 → **撤销整个 session**
        await client.query(`UPDATE auth_sessions SET revoked_at = to_timestamp($2/1000.0) WHERE id = $1`, [
          row.session_id,
          now,
        ])
        await client.query('COMMIT')
        return { ok: false, error: 'REFRESH_REUSED' }
      }

      /* ── 正常轮换 ── */
      const newToken = this.deps.tokens.newRefreshToken()
      const newHash = hashToken(newToken)
      const expiresAt = now + REFRESH_TTL_SECONDS * 1000

      await client.query(`UPDATE refresh_tokens SET consumed_at = to_timestamp($2/1000.0), replaced_by_hash = $3 WHERE token_hash = $1`, [
        Buffer.from(hash, 'hex'),
        now,
        Buffer.from(newHash, 'hex'),
      ])
      await client.query(
        `INSERT INTO refresh_tokens (token_hash, session_id, expires_at) VALUES ($1,$2,to_timestamp($3/1000.0))`,
        [Buffer.from(newHash, 'hex'), row.session_id, expiresAt]
      )
      const accessToken = await this.deps.tokens.signAccess(row.user_id, row.session_id, now)

      // 存重放回执（120 秒）
      const sealed = this.deps.tokens.sealReplay(JSON.stringify({ accessToken, refreshToken: newToken }))
      await client.query(
        `INSERT INTO refresh_replays (session_id, request_key, old_token_hash, response_ciphertext, expires_at)
         VALUES ($1,$2,$3,$4,to_timestamp($5/1000.0))
         ON CONFLICT (session_id, request_key) DO UPDATE SET response_ciphertext = EXCLUDED.response_ciphertext`,
        [row.session_id, requestKey, Buffer.from(hash, 'hex'), sealed, now + REPLAY_TTL_SECONDS * 1000]
      )
      await client.query(`UPDATE auth_sessions SET last_seen_at = to_timestamp($2/1000.0) WHERE id = $1`, [
        row.session_id,
        now,
      ])

      await client.query('COMMIT')
      return { ok: true, accessToken, refreshToken: newToken, replayed: false }
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  /** 退出：撤销当前 session。**幂等** —— 重复调用不报错 */
  /**
   * @param sessionId 要吊销的会话 id，来自 `POST /auth/logout` 的 body.sessionId
   * @returns 无返回值
   * @sideEffect 给 `auth_sessions.revoked_at` 赋值；此后守卫的 `isSessionLive` 会判死
   */
  async logout(sessionId: string): Promise<void> {
    await this.deps.pool.query(
      `UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, to_timestamp($2/1000.0)) WHERE id = $1`,
      [sessionId, this.now]
    )
  }

  /**
   * AC05：每个请求都要查 session 有没有被吊销。
   *
   * ⚠️ **不能只看 JWT 有没有过期** —— access 有效 15 分钟，
   *    农户在 A 手机点了退出，B 手机偷来的 access 还能再用 15 分钟。
   */
  /**
   * @param sessionId 来自 access 载荷的 `sid`（守卫 `requireAuth` 里传）
   * @returns 没被吊销且没过期给 true；false 时守卫抛 401
   */
  async isSessionLive(sessionId: string): Promise<boolean> {
    const r = await this.deps.pool.query<{ live: boolean }>(
      `SELECT (revoked_at IS NULL AND expires_at > now()) AS live FROM auth_sessions WHERE id = $1`,
      [sessionId]
    )
    return r.rows[0]?.live === true
  }
}
