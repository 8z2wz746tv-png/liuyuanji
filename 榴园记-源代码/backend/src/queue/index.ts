/**
 * 任务队列（pg-boss）。
 *
 * ⚠️ 用它而不是 Redis/BullMQ：任务和业务数据在同一个 PostgreSQL 里，
 *    "写完任务然后进程崩了"这种情况两边是一起回滚或一起提交的。
 * 三个必须做对的地方：队列要显式建（v10+ 起 send 到不存在的队列会失败）；
 * `work` 的回调收的是**数组**；worker 要能优雅退出，否则留下做了一半的状态。
 */
// ⚠️ pg-boss 12 是**具名导出**（`import PgBoss from 'pg-boss'` 会报
//    "has no default export"）。10.x 的写法在 12 里不通。
import { PgBoss } from 'pg-boss'

/** 队列名。**唯一出处** —— 别处不许再写字符串字面量 */
export const QUEUES = {
  export: 'export',
  bootstrap: 'bootstrap',
  accountDeletion: 'account_deletion',
  mediaGc: 'media_gc',
  /**
   * 知识库发布。
   * ⚠️ 它单独一个队列，因为**只有 worker 有签名私钥**（见
   *    docs/backend-v1/01-architecture.md：签名由受控发布任务取密钥）。
   *    API 只往这里投任务，签不出来也签不了。
   */
  kbPublish: 'kb_publish',
} as const

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES]

export interface QueueDeps {
  connectionString: string
}

/**
 * pg-boss 的薄封装：队列名统一从 `QUEUES` 取，启动即建队列，消费/入队各一个方法。
 * 生命周期：main.ts 只 `start` + `send`（入队），worker.ts 再 `work`（消费）。
 */
export class Queue {
  private readonly boss: PgBoss
  private started = false

  constructor(deps: QueueDeps) {
    this.boss = new PgBoss({
      connectionString: deps.connectionString,
      // ⚠️ 跟 API 用同一个库，但**不要抢 API 的连接池**。
      //    任务多的时候把连接占满，API 就接不了请求了。
      max: 4,
      // ⚠️ 保留策略**在 v12 里挪到了队列级**（`createQueue` 的 options）。
      //    v10 的 `archiveCompletedAfterSeconds` / `deleteAfterDays` /
      //    `retentionDays` 在 v12 里**不存在**，写了会报 TS2769。
      //    这属于"升级依赖时的 API 迁移"，不是配置写错。
    })
  }

  /**
   * 连库并**显式建全部队列**（v10+ 不建就 send 会失败）。重复调用是幂等的。
   * @sideEffect 连 PostgreSQL、建 pg-boss 的 schema 与队列；失败直接抛
   */
  async start(): Promise<void> {
    if (this.started) return
    // ⚠️ 启动时的错误要**抛出去**（连不上库、schema 建不了），
    //    吞掉的话 worker 会"看起来在跑"但什么都不做
    await this.boss.start()
    for (const name of Object.values(QUEUES)) {
      // ⚠️ v10+ 必须显式建队列。不建的话 send 会失败，
      //    而失败信息是 "queue not found"，很容易被当成"队列服务没起来"
      await this.boss.createQueue(name, {
        // ⚠️ **跟 API 用同一个库，但任务不该把库撑爆**：
        //    默认删掉完成任务是 7 天，未完成留 14 天。
        //    这里收紧到 1 天 / 7 天 —— 出问题时查一天的日志够了，
        //    而默认值会让 `job` 表无声地长大。
        deleteAfterSeconds: 24 * 3600,
        retentionSeconds: 7 * 24 * 3600,
        // ⚠️ **expireInSeconds 是这个设计的核心参数**：
        //    pg-boss 靠它判断"某个 worker 是不是挂了"。
        //    默认 15 分钟太长 —— 进程被 kill 之后，
        //    那个任务要 15 分钟才被重新派发，用户看到的是"卡住了"。
        //    120 秒是"导出任务正常跑完"和"崩溃能被及时发现"之间的取舍。
        expireInSeconds: 120,
      })
    }
    this.started = true
  }

  /**
   * 优雅停止：等手上这批任务跑完（最多 30 秒）再断开。
   * @sideEffect 关连接；超时后仍未结束的任务会被重新派发（expireInSeconds 兜底）
   */
  async stop(): Promise<void> {
    if (!this.started) return
    // ⚠️ graceful：等正在跑的任务结束。默认立即断开会留下半成品。
    //    ⚠️ v12 的 StopOptions 是 `{close, graceful, timeout}` ——
    //       v10 的 `wait` 在这里**不存在**，写了会报 TS2353。
    //       超时也给它：真有卡死的任务时不能无限等。
    await this.boss.stop({ graceful: true, timeout: 30_000 })
    this.started = false
  }

  /** 入队。返回任务 id（已存在同 key 时返回 null） */
  /**
   * 入队。重试策略固定：3 次、间隔 30 秒、指数退避。
   * @param name 队列名（只认 `QUEUES` 里的值）
   * @param data 任务负载；消费端按各自泛型取（如 `{ jobId }`）
   * @param options.singletonKey 同一个键同时只允许一个在跑（如同一 farm 的导出）
   * @returns 新任务 id；同 key 的任务已存在时返回 null
   * @sideEffect 往 `job` 表插一行
   */
  async send(name: QueueName, data: object, options?: { singletonKey?: string }): Promise<string | null> {
    return this.boss.send(name, data, {
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      // ⚠️ 同一 farm 的同类任务串行（避免两个导出同时跑抢资源）
      ...(options?.singletonKey ? { singletonKey: options.singletonKey } : {}),
    })
  }

  /**
   * 注册处理器。
   *
   * ⚠️ **`work` 回调收的是数组** —— 一次给你一批。写成单个 job 的话
   *    每个任务都会报 undefined，而且**不会抛错**（forEach 一个 undefined 是空操作），
   *    表现为"任务永远停在 running"。
   */
  async work<T extends object>(name: QueueName, handler: (job: { id: string; data: T }) => Promise<void>): Promise<void> {
    await this.boss.work<T>(name, async (jobs: { id: string; data: T }[]) => {
      for (const job of jobs) {
        await handler({ id: job.id, data: job.data })
      }
    })
  }

  /** 看队列里积了多少（健康检查/运维用） */
  async stats(name: QueueName): Promise<{ queued: number; active: number; failed: number }> {
    // ⚠️ v12 里 `getQueueSize` **不存在**（v10 有），换成 `getQueueStats`。
    //    它返回的是按状态分组的数组。
    const rows = await this.boss.getQueueStats(name)
    let queued = 0
    let active = 0
    let failed = 0
    for (const r of rows) {
      queued += r.queuedCount ?? 0
      active += r.activeCount ?? 0
      failed += r.failedCount ?? 0
    }
    return { queued, active, failed }
  }

  /** 暴露底层实例，给需要直接用的场景（比如测试里手动触发） */
  raw(): PgBoss {
    return this.boss
  }
}
