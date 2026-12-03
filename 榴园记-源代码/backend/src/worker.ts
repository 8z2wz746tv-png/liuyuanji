/**
 * 【演示功能③ · 一键发布与签名】 后台 worker。
 *
 * ⚠️ **这个文件原来是 `process.exit(1)`** —— 因为队列没接的时候，
 *    "起来但什么都不做"比"明确退出"更糟：编排系统会以为它在跑。
 *    现在队列接了，它**真的消费任务**。
 *
 * ⚠️ 三个必须做对的点：
 * ① **配置校验不过就退出**（跟 API 一样）
 * ② **优雅退出**：收到信号后把正在跑的任务跑完再停
 * ③ **没实现的任务类型要明确报错**，不能默默 ack ——
 *    默默 ack 的话任务"成功"了，但什么都没做，而且**再也重试不了**
 */
import { runBootstrapJob, runExportJob } from './modules/jobs/service.ts'
import { runMediaGc, type MediaGcResult } from './queue/handlers/media-gc.ts'
import { runKbPublish } from './queue/handlers/kb-publish.ts'
import { Queue, QUEUES } from './queue/index.ts'
import { createStorage } from './modules/media/storage.ts'
import { ConfigError, loadConfig } from './config.ts'
import { TokenService } from './modules/auth/token.ts'
import { createDb } from './plugins/db.ts'
import { Pool } from 'pg'

// ⚠️ **本地开发要加载 .env**。生产靠编排注入环境变量，没有这个文件也不影响。
//    不加载的话 `npm run dev` 直接报「N 项配置缺失」—— 实测踩到过。
import { loadDotenv } from './shared/dotenv.ts'
loadDotenv()

async function main(): Promise<void> {
  let config
  try {
    config = loadConfig()
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message)
      process.exit(1)
    }
    throw e
  }

  const db = createDb(config.databaseUrl)
  try {
    await db.ping()
  } catch (e) {
    console.error(`连不上数据库：${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }

  const pool = new Pool({ connectionString: config.databaseUrl, max: 8 })
  pool.on('error', (e) => { console.error('空闲连接出错（连接会被替换）', e.message) })

  const storage = createStorage({
    driver: config.mediaStorageDriver,
    ...(config.mediaLocalRoot !== null ? { localRoot: config.mediaLocalRoot } : {}),
    s3: config.s3,
  })

  const queue = new Queue({ connectionString: config.databaseUrl })
  await queue.start()
  console.log(`worker 起来了（存储：${storage.kind}）`)
  // ⚠️ 明确说出来。不报的话"点发布没反应"会被当成界面坏了
  console.log(
    config.kbSigningKey === null
      ? '  ⚠️ 没配 KB_SIGNING_KEY —— 发布会被拒绝（错误写在发布记录里），其它任务不受影响'
      : '  ✓ 有知识库签名密钥，可以发布'
  )

  /* ── 媒体回收 ──
     任务的 data 形如 `{ farmId? }`，但处理器**不看它** ——
     回收是全局扫描（跨所有 farm），按 farm 限定反而会漏掉没人访问的园子。
     投递方：定时排程/运维手工 `SELECT` 之后 send。 */
  await queue.work<{ farmId?: string }>(QUEUES.mediaGc, async (job) => {
    const r: MediaGcResult = await runMediaGc({ pool, storage })
    // ⚠️ 日志里带 job id，出问题能对上
    console.log(`[media_gc ${job.id}] 扫描 ${r.scanned}，删行 ${r.deletedRows}，删对象 ${r.deletedObjects}，` +
      `跳过（被引用 ${r.skippedReferenced} / 已处理 ${r.skippedBecameReady}）`)
  })

  /* ── 导出 / bootstrap ──
     ⚠️ **明确抛错，不默默 ack**。
        默默 ack 的话任务显示"成功"，但 artifact 根本不存在 ——
        客户端会拿到一个 404 然后说"导出坏了"，而队列里看不出任何问题。 */
  /* ── 导出 ── */
  await queue.work<{ jobId: string }>(QUEUES.export, async (job) => {
    const r = await runExportJob({ pool, storage }, job.data.jobId)
    console.log(`[export ${job.id}] ${r.skipped ? '已就绪，跳过' : '生成完成'} sha256=${r.sha256.slice(0, 12)}…`)
  })

  /* ── bootstrap 全量快照 ── */
  const tokens = new TokenService(config)
  // bootstrap 要签下载链接，所以多了 `tokens`（API 进程那份 TokenService）
  await queue.work<{ jobId: string }>(QUEUES.bootstrap, async (job) => {
    const r = await runBootstrapJob({ pool, storage, tokens }, job.data.jobId)
    console.log(`[bootstrap ${job.id}] ${r.skipped ? '已就绪，跳过' : '生成完成'} sha256=${r.sha256.slice(0, 12)}…`)
  })
  // ⚠️ 还没实现 —— 明确抛错让队列记失败，绝不默默 ack（ack 了就再也重试不了）
  await queue.work<{ userId: string }>(QUEUES.accountDeletion, async (job) => {
    throw new Error(`account_deletion 还没实现（job ${job.id}）`)
  })

  /* ── 知识库发布 ──
     ⚠️ **签名密钥只在这个进程里**。API 进程故意没有它 ——
        见 config.ts 的 `kbSigningKey` 与 docs/backend-v1/01-architecture.md。
     ⚠️ 没配的话**不在这里拦**：worker 照样起，等真有人点发布时
        由 handler 明确报"这台 worker 没配签名密钥"（写在 job 行上，界面看得到）。
        启动时直接拒会让"只想跑媒体回收"的部署也起不来。 */
  // `job.data.jobId` 是 `content_publish_jobs` 的主键，由 API 侧 `PublishService.enqueue` 投递
  await queue.work<{ jobId: string }>(QUEUES.kbPublish, async (job) => {
    const r = await runKbPublish({ pool, signingKey: config.kbSigningKey }, job.data.jobId)
    if (r.entries < 0) {
      console.log(`[kb_publish ${job.id}] 这一版已经发过了，跳过`)
      return
    }
    console.log(`[kb_publish ${job.id}] 已发布 v${r.version}，${r.entries} 条`)
  })

  /* ── 优雅退出 ── */
  let stopping = false
  const shutdown = (sig: string) => {
    if (stopping) return
    stopping = true
    console.log(`收到 ${sig}，等在跑的任务结束…`)
    void (async () => {
      try {
        await queue.stop()
        await pool.end()
        await db.close()
        console.log('worker 已退出')
        process.exit(0)
      } catch (e) {
        console.error(`退出时出错：${e instanceof Error ? e.message : String(e)}`)
        process.exit(1)
      }
    })()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

await main()
