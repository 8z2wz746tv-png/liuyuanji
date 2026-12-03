/**
 * 新用户开园。
 *
 * ⚠️ 必需：原来没有任何地方能建园子，而 6 处业务接口都报「还没有果园」——
 *    新用户登录后走进死胡同。
 * ⚠️ 单独一个模块而不是塞进 `/auth/verify`：开园是**业务初始化**（建 plot +
 *    记账设置），跟认证是两件事；分出来才能单独测（开两次该是同一个，幂等），
 *    老用户登录时也要能补开。
 */
import type { Pool, PoolClient } from 'pg'

import { ApiError } from '../../plugins/errors.ts'

/**
 * @param deps.pool 数据库连接池；`buildApp()` 里以 `{ pool }` 传进来
 * @param deps.now 注入时钟（当前实现未使用）
 * @param userId 要开园的用户 —— 由登录路由 `ensureFarm(r.userId)` 传入
 */
export interface ProvisionDeps {
  pool: Pool
  now?: () => number
}

export interface ProvisionResult {
  farmId: string
  /** ⚠️ **这次是不是新建的**。老用户登录时是 false —— 界面据此决定要不要引导 */
  created: boolean
}

/**
 * 确保这个用户有一个园子。**幂等**。
 *
 * ⚠️ 幂等靠的是**「先查再建 + 唯一约束兜底」**，不是"调一次就建一个"：
 *    并发两次登录（两台设备同时第一次登录）会同时进这里 ——
 *    没有唯一约束的话会建出**两个园子**，而用户只看到第一个，
 *    另一个永远查不到但占着数据。
 */
/**
 * @param deps.pool 连接池
 * @param userId 登录成功的用户 id，来自 `auth/routes.ts` 的 `r.userId`
 * @returns `{farmId, created}`；登录路由把它塞进响应让前端决定要不要引导
 * @sideEffect 需要时插 `farms` + 根 `scopes` 行（label「我的果园」），幂等
 */
export async function ensureFarm(deps: ProvisionDeps, userId: string): Promise<ProvisionResult> {
  // ① 已经有了就直接返回（绝大多数情况走这条）
  const existing = await deps.pool.query<{ id: string }>(
    // ⚠️ **只找没归档的**。归档的园子是历史数据（见 014 迁移），
    //    当成活的会让业务写进一个"已经作废"的园子
    `SELECT id FROM farms WHERE owner_user_id = $1 AND archived = false ORDER BY created_at LIMIT 1`,
    [userId]
  )
  if (existing.rows[0]) return { farmId: existing.rows[0].id, created: false }

  // ② 没有就建。整个建园过程**一个事务** ——
  //    建了 farm 但没建 plot 的话，这个园子是**不可用**的
  //    （所有业务都要 scope_id，而它没有）
  const client = await deps.pool.connect()
  try {
    await client.query('BEGIN')

    // ⚠️ **再查一次，而且这次锁住**。
    //    第一次查和这里之间，另一台设备可能刚建好
    const again = await client.query<{ id: string }>(
      `SELECT id FROM farms WHERE owner_user_id = $1 AND archived = false FOR UPDATE`, [userId]
    )
    if (again.rows[0]) {
      await client.query('COMMIT')
      return { farmId: again.rows[0].id, created: false }
    }

    const farmId = await insertFarmWithRootPlot(client, userId)
    await client.query('COMMIT')
    return { farmId, created: true }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    // ⚠️ 唯一约束冲突（并发建园）→ **重查一次返回已有的那个**，
    //    不把 23505 抛给用户 —— 他想看到的不是"数据库错误"
    if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') {
      const r = await deps.pool.query<{ id: string }>(
        `SELECT id FROM farms WHERE owner_user_id = $1 AND archived = false ORDER BY created_at LIMIT 1`, [userId]
      )
      if (r.rows[0]) return { farmId: r.rows[0].id, created: false }
    }
    throw e
  } finally {
    client.release()
  }
}

/**
 * 建园子 + 它的根地块（plot）。
 *
 * ⚠️ **根 plot 是必须的**：业务表的 `scope_id` 指向 `scopes`，
 *    没有它连一条农事都记不了。而 `scopes` 里 `plot` 是层级的第一层。
 */
async function insertFarmWithRootPlot(client: PoolClient, userId: string): Promise<string> {
  const farm = await client.query<{ id: string }>(
    `INSERT INTO farms (id, owner_user_id, sync_epoch)
     VALUES (gen_random_uuid(), $1, gen_random_uuid())
     RETURNING id`,
    [userId]
  )
  const farmId = farm.rows[0]!.id

  // ⚠️ 根地块的 label 用**中性**的"我的果园"，不编具体名字 ——
  //    编一个"秦园 3 号地"会让用户以为系统知道他的地在哪
  await client.query(
    `INSERT INTO scopes (id, farm_id, kind, label) VALUES ($1, $2, 'plot', $3)`,
    [farmId, farmId, '我的果园']
  )

  return farmId
}

/**
 * 手动开园（用户点「新建果园」）。
 *
 * ⚠️ **已经有园子时明确拒绝**（不静默忽略）：
 *    静默忽略的话，用户点完"新建果园"什么都没发生，
 *    他不知道是成功了还是没反应。
 *    要加第二个园子得走"多园管理"，那是另一件事（首版按一位农户一个园做）。
 */
/**
 * @param deps.pool 连接池
 * @param userId 要建园的用户
 * @param label 用户起的园名，1–40 字，会改在根 plot 的 `scopes.label` 上
 * @returns `{farmId, created:true}`
 * @sideEffect 插 `farms` + 根 `scopes`，再改 plot 的 label；已有园子时抛 400
 */
export async function createFarm(deps: ProvisionDeps, userId: string, label: string): Promise<ProvisionResult> {
  const trimmed = label.trim()
  if (trimmed.length === 0 || trimmed.length > 40) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '果园名字要 1–40 个字',
      hint: '例如「东坡石榴园」',
    })
  }
  const r = await ensureFarm(deps, userId)
  if (!r.created) {
    throw new ApiError('VALIDATION_FAILED', {
      message: '这个账号已经有一个果园了',
      hint: '首版一位农户一个园子。多个园子的功能还没做',
      details: { farmId: r.farmId },
    })
  }
  // 把根地块改成用户起的名字
  await deps.pool.query(
    `UPDATE scopes SET label = $2, version = version + 1 WHERE farm_id = $1 AND kind = 'plot'`,
    [r.farmId, trimmed]
  )
  return r
}
