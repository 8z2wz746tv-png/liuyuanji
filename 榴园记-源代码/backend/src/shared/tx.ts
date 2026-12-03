/**
 * 一个事务里跑一段。**只给后台那几个模块用**（内容/来源/行情/观测/管理员）。
 *
 * ⚠️ 为什么必须同事务：这些模块现在要**同时写两处** —— 业务数据 + 操作日志。
 *    分开写的话，两次写之间崩了就是两种坏法：
 *    · 数据写了、日志没写 → 改过的东西查不到谁改的（审计形同虚设）
 *    · 日志写了、数据没写 → 记录说改了，其实没改
 *    ⚠️ 更不能"写失败就把日志删掉"那种补救：要么一起成，要么一起不成。
 *
 * ⚠️ 农户端那套走 `shared/mutation.ts`（它还要取变更序号、写回执），
 *    跟这里不是一回事 —— 那边是**同步协议**的一部分，这边只是"几处写要原子"。
 */
import type { Pool, PoolClient } from 'pg'

/** 能做查询的东西：连接池、或事务里的那个 client */
export type Db = Pick<Pool, 'query'>

/**
 * 在一个事务里跑 `fn`：开始 → 干活 → 提交；抛错则回滚后再抛。
 * @param pool pg 连接池，来源各 service 构造时注入的那个
 * @param fn 拿到事务内 client 的回调；里面所有写都在同一个事务里
 * @returns `fn` 的返回值（成功提交之后）
 * @sideEffect BEGIN/COMMIT/ROLLBACK，并从池里借还一个连接
 */
export async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (e) {
    // ⚠️ 回滚本身失败也要把**原始错误**抛出去 —— 回滚的错是次要的，
    //    盖掉原始错误会让人查错方向
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}
