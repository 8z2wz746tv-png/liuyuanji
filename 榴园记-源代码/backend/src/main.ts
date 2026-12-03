/**
 * API 进程入口。
 *
 * ⚠️ **配置不合法就退出，不带着半份配置跑起来**（AC01）。
 */
import { buildApp } from './app.ts'
import { ConfigError, describeConfig, loadConfig } from './config.ts'
import { createDb } from './plugins/db.ts'
import { Pool } from 'pg'

import { Queue } from './queue/index.ts'

// ⚠️ **本地开发要加载 .env**。生产靠编排注入环境变量，没有这个文件也不影响。
//    不加载的话 `npm run dev` 直接报「N 项配置缺失」—— 实测踩到过。
import { loadDotenv } from './shared/dotenv.ts'
loadDotenv()

/**
 * API 进程的主流程：读配置 → 建连 → 建队列 → `buildApp` → 监听 → 挂退出钩子。
 *
 * 每一步都可能 `process.exit(1)` —— 这是故意的：带坏配置/坏连接启动，
 * 故障会推迟到第一个请求才暴露，那时现场已经丢了。
 * @sideEffect 占端口、建连接池与队列连接、注册 SIGINT/SIGTERM 处理器
 */
async function main(): Promise<void> {
  let config
  try {
    config = loadConfig()
  } catch (e) {
    if (e instanceof ConfigError) {
      // ⚠️ **打印到 stderr 并以非 0 退出** —— 这正是 AC01 要验的"启动失败"。
      //    不 catch 了继续跑：带半份配置启动比启动失败危险得多。
      console.error(e.message)
      process.exit(1)
    }
    throw e
  }

  // ⚠️ 建连失败就**退出**，不带着坏连接池启动 —— 那样第一个请求才炸，
  //    错误现场已经丢了
  let db
  let pool: Pool
  try {
    db = createDb(config.databaseUrl)
    await db.ping()
    // ⚠️ auth 服务直接要 Pool（要手动开事务和行锁，Kysely 那层包不住 FOR UPDATE）
    pool = new Pool({ connectionString: config.databaseUrl, max: 10 })

  } catch (e) {
    console.error(`数据库连不上，拒绝启动：${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }

  // ⚠️ API 进程也建队列连接（用来**入队**），但**不注册处理器** ——
  //    消费任务是 worker 的事。
  const queue = new Queue({ connectionString: config.databaseUrl })
  await queue.start()

  const app = await buildApp({ config, db, pool, queue })
  console.log('[启动] ' + describeConfig(config).join('  '))
  /**
   * ⚠️ **API 进程不该有签名私钥**。
   *    docs/backend-v1/01-architecture.md：签名由受控发布任务取密钥，
   *    不把私钥发给 API/客户端。API 被攻破就能给所有手机推任意内容 ——
   *    而那正是签名要防的事。
   *    ⚠️ 这里只**告警不拒启动**：真拒了的话，运维改 compose 之前整个后端起不来，
   *       而发布功能本来就没坏。告警足够让人发现配错了。
   */
  if (config.kbSigningKey !== null) {
    console.warn(
      '  ⚠️ API 进程拿到了 KB_SIGNING_KEY。签名应该在 worker 里做（私钥不该发给 API）。\n' +
        '     检查 compose：这个变量只配给 worker 服务。'
    )
  }

  // 优雅退出：先摘流（stop 不再接新请求），等在途的收尾
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      console.log(`[退出] 收到 ${sig}，停止接新请求…`)
      void app
        .close()
        .then(() => db.close())
        .then(() => pool.end())
        .then(() => queue.stop())
        .then(() => process.exit(0))
    })
  }

  // 监听 0.0.0.0 而不是回环：容器里回环地址从外面进不来。对外暴露由反向代理/安全组管
  await app.listen({ port: config.port, host: '0.0.0.0' })
}

void main()
