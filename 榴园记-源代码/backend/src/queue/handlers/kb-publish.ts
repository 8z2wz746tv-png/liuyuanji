/**
 * 知识库发布的 worker 处理器。**签名只在这里发生**。
 *
 * ⚠️ 为什么要单独一个 handler 而不是塞进 API：见
 *    `modules/admin/publish.ts` 文件头，以及 docs/backend-v1/01-architecture.md 那句
 *    "KB 签名由受控发布任务取密钥，**不把私钥发给 API/客户端**"。
 *
 * ⚠️ 失败**必须抛出去**（让队列记为失败、按策略重试），
 *    但 `PublishService.run` 已经把原因写进 `content_publish_jobs` 了 ——
 *    所以后台界面上看得到"失败 + 为什么"，不用去翻队列。
 */
import type { Pool } from 'pg'

import { PublishService } from '../../modules/admin/publish.ts'

export interface KbPublishResult {
  version: number
  entries: number
  /** 队列重投时发现任务已经处理过 —— 直接跳过，不是失败 */
  skipped?: boolean
}

/**
 * 跑一次知识库发布：读库 → 组包 → 签名 → 写 `kb_releases` + 更新 job 行。
 * @param deps.pool 连接池（worker 那份，来源 `new Pool({ connectionString })`）
 * @param deps.signingKey 签名私钥，来源 `config.kbSigningKey`；null 时 publish 会明确报错
 * @param jobId `content_publish_jobs.id`，来源队列任务数据的 `jobId`
 * @returns 版本号与条目数；`entries < 0` 是 worker.ts 判"这一版已经发过了"的约定
 * @throws 队列记失败并重试；失败原因同时写在这条 job 行上（后台界面看得到）
 * @sideEffect 写 `kb_releases` / `content_publish_jobs`
 */
export async function runKbPublish(
  deps: { pool: Pool; signingKey: string | null },
  jobId: string
): Promise<KbPublishResult> {
  return new PublishService(deps.pool).run(jobId, deps.signingKey)
}
