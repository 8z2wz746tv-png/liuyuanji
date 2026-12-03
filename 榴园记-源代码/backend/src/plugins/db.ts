/**
 * 数据库连接（Kysely + pg）。三条规矩：
 * ① 连应用角色（`shiliu_app`）不是超级用户：它对 `schema_migrations` 只读，
 *    手滑写了 UPDATE 数据库会挡住。
 * ② 连接池有上限 —— 不设的话尖峰打满连接，表现是"所有接口一起慢"，更难查。
 * ③ `/health/ready` 要真查：连得上 + schema 版本**等于**代码期望的版本，
 *    落后就 503（旧代码接新库跑比停服危险）。
 */
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool, types } from 'pg'

/**
 * ⚠️ **`DATE`（OID 1082）一律按字符串读，不要转成 JS `Date`**。
 *
 *    默认行为是"本地零点"的 Date，一被 `toISOString()` 格式化就**退回一天**：
 *    本地 2026-08-20 00:00 (UTC+8) → UTC 2026-08-19T16:00Z → 切片得到 08-19。
 *    实测就是这么发现的：后台录"2026-08-20 的报价"，手机上显示 08-19。
 *    ⚠️ 日期列（`*_on` / `ref_date` / `source_date`）本来就是**日子**不是时刻。
 *    ⚠️ 放这里是为了"一个口径只写一处"：各处池子都经过这个模块。
 *    ⚠️ `TIMESTAMPTZ`（时刻）不动 —— 那些地方要的就是绝对时间。
 */
types.setTypeParser(1082, (v: string) => v)

/**
 * 当前代码期望的 schema 版本。**改迁移时一起改这里** —— 加了迁移却没抬这个数，
 * 新库会被 /health/ready 报 SCHEMA_BEHIND，服务一直不 ready。
 * 读取方：app.ts 的 `/health/ready`（v < 期望 → 503 SCHEMA_BEHIND，v > 期望 → 503 SCHEMA_AHEAD）
 */
export const EXPECTED_SCHEMA_VERSION = 36

export interface Db {
  /** 建连并做一次连通性检查。连不上就抛 —— 不返回一个"以后可能会好"的对象 */
  ping(): Promise<void>
  /** AC48：返回实际的最高迁移版本；读不到返回 null（不返回 0 冒充） */
  schemaVersion(): Promise<number | null>
  close(): Promise<void>
  /** 原始 Kysely 实例，业务查询用 */
  kysely: Kysely<Record<string, never>>
}

/**
 * 建一个 Kysely 实例 + 它自己的 pg 池。
 * @param connectionString Postgres 连接串，来源 `config.databaseUrl`
 * @returns Db 门面（ping / schemaVersion / close / kysely）；main/worker 各建一份
 * @sideEffect 建连接池（惰性连库，构造不等待）；注册池的 'error' 监听，缺它会杀进程
 */
export function createDb(connectionString: string): Db {
  const pool = new Pool({
    connectionString,
    max: 10,
    // ⚠️ 连不上时快速失败，不要挂 30 秒 —— 那会让 /health/ready 卡住
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
  })

  /**
   * ⚠️ 不是可选的：`pg` 池在空闲连接出错时 `emit('error')`，而 EventEmitter 上
   *    没有监听器的 `'error'` 会**直接抛、干掉整个进程**（停掉 PostgreSQL
   *    API 就当场死，连 `/health/live` 都连不上）。
   *    只记日志即可 —— 池子会自己重建连接，`/health/ready` 会如实报不可达。
   */
  pool.on('error', (err) => {
    console.error(`[db] 空闲连接出错（池会自动重建，不退出进程）：${err.message}`)
  })

  const kysely = new Kysely<Record<string, never>>({
    dialect: new PostgresDialect({ pool }),
  })

  return {
    kysely,
    async ping() {
      await sql`SELECT 1`.execute(kysely)
    },
    async schemaVersion() {
      try {
        const r = await sql<{ version: number | null }>`
          SELECT max(version) AS version FROM schema_migrations
        `.execute(kysely)
        const v = r.rows[0]?.version
        // ⚠️ 表在但一条迁移都没有 → max() 是 null。**返回 null 不返回 0** ——
        //    "没有迁移"和"版本 0"在判断上不是一回事
        return v === undefined ? null : v
      } catch {
        // 表不存在（还没迁移）→ null，让上层报 SCHEMA_MISSING 而不是崩
        return null
      }
    },
    async close() {
      await kysely.destroy()
    },
  }
}
