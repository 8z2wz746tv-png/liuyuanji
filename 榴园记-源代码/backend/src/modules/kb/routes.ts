/**
 * 知识库更新包。**无鉴权** —— 公开的、已签名的内容包，不含账号信息；前端在登录前就拉。
 *
 * ⚠️ 这个路由原来是**断的**：前端一直打 `127.0.0.1:8787/v1/kb`（老的 `server/` 原型），
 *    新后端里根本没有它 —— 农户看到的永远是包里自带那几条，后台发布了也送不到手机。
 * ⚠️ **每次从磁盘现读、不缓存**：发布后不用重启；排查时手改一下文件就能试出
 *    "端上拒收"那条路径，**不用给服务端开后门**。
 * ⚠️ **只发已签名的包，不在这里现拼**：签名是 worker 的职责
 *    （`modules/admin/publish.ts`，带 5 条守门）。这里现拼等于绕过守门。
 *    端上验签不过就拒收、继续用自带那份。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { PublishService } from '../admin/publish.ts'

/**
 * 包的位置。
 *
 * ⚠️ 默认按**仓库布局**推：`backend/src/modules/kb/routes.ts` → 仓库根 → `dist/kb/kb.json`。
 *    容器里 `backend/` 和 `dist/` 都在 `/app` 下，同一个相对关系成立。
 *    ⚠️ `KB_PATH` 可以显式覆盖 —— 部署时包挂在别处（比如只读卷）就指过去。
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_KB_PATH = resolve(HERE, '..', '..', '..', '..', 'dist', 'kb', 'kb.json')
const KB_PATH = process.env.KB_PATH ?? DEFAULT_KB_PATH

interface KbEnvelope {
  payload: string
  sig: string
}

/**
 * 读并**校验外壳形状**。
 *
 * ⚠️ 只校验"是不是 `{payload, sig}` 两个字符串" —— **不验签名**。
 *    验签要有公钥、而且在端上做（`domain/kbVerify.ts` 已经实现且注入验证过）。
 *    服务端再验一遍是多余的，而且**公钥放服务端等于把"谁签的"这个判断也搬到服务端**，
 *    端上就失去了"我不信服务端"的能力。
 *
 * ⚠️ 形状不对**不能装作"包是空的"发出去**：端上会当成 `bad_shape` 拒收，
 *    而运维看到的是一个 200 —— 排查方向直接错了。这里返回 null，由调用方报 500。
 */
function readEnvelope(): KbEnvelope | null {
  let raw: string
  try {
    raw = readFileSync(KB_PATH, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { payload, sig } = parsed as Partial<KbEnvelope>
  if (typeof payload !== 'string' || typeof sig !== 'string') return null
  if (payload.length === 0 || sig.length === 0) return null
  return { payload, sig }
}

/**
 * 发哪个包给端上。**数据库里发过的优先，其次才是磁盘上那份**。
 *
 * ⚠️ 顺序不能反：磁盘上那份是**自带包的副本**（v2），
 *    后台发布的版本一定比它新。反过来读的话，后台发布成功了、
 *    手机上拉到的还是那份旧的 —— 也就是"发布功能没接上"。
 * ⚠️ 库里没有发布记录（全新部署、还没点过发布）时才回退到文件：
 *    那时候文件是唯一的包。两处都没有就 404 说清楚。
 */
/**
 * 挂知识库包路由。由 `app.ts` 在**登录路由之外**调用（无鉴权，登录前就会拉）。
 *
 * @param app Fastify 实例
 * @param deps.publish 发布服务（app.ts 注入 `new PublishService(pool)`），
 *   只用它的 `latestEnvelope('kb')` 读库里最新一次发布的包
 * @returns 无，只挂 `GET /api/v1/kb`
 * @sideEffect 每次请求读一次磁盘（`KB_PATH`）或查一次库；不缓存、不写盘
 */
export async function registerKbRoutes(app: FastifyInstance, deps: { publish: PublishService }): Promise<void> {
  /**
   * `GET /api/v1/kb` —— 发已签名的知识库更新包。
   *
   * 谁调：前端冷启动/热更新（登录前也会调），响应读 `body.data.{payload,sig}` 后本地验签。
   * 参数：无。园子/账号都不参与 —— 包里没有账号信息。
   * 取包顺序：`publish.latestEnvelope('kb')`（`kb_releases` 里最新一条）
   *   → 回退读磁盘 `KB_PATH`（默认 `dist/kb/kb.json`，可用 `KB_PATH` 环境变量覆盖）。
   * 返回：HTTP 200 `{ok:true,data:{payload,sig}}`；两处都拿不到时 **HTTP 404** +
   *   `{ok:false,code:'NOT_FOUND',message,hint}`（hint 里带找的路径，方便运维定位）。
   */
  app.get('/api/v1/kb', async (req: FastifyRequest, reply: FastifyReply) => {
    const released = await deps.publish.latestEnvelope('kb')
    if (released !== null) {
      req.log.info({ version: released.version, source: 'db' }, '知识库包来自数据库（后台发过的）')
      return reply.send({ ok: true, data: { payload: released.payload, sig: released.sig } })
    }
    const env = readEnvelope()
    if (env === null) {
      /**
       * ⚠️ **给明确的错误，不给 200 + 空包**。
       *
       *    "还没发过、也没打过包"和"包坏了"都走这里，但**运维要看得出是哪一种** ——
       *    所以把路径和原因写进 hint。老原型那个 404 只说"没有这个接口"，
       *    而真实情况是"文件在但内容不对"，很难指向。
       */
      req.log.warn({ kbPath: KB_PATH }, '既没发布过，磁盘上的包也读不出来')
      return reply.status(404).send({
        ok: false,
        code: 'NOT_FOUND',
        message: '还没有可用的知识库包',
        hint: `在后台点一次发布，或跑 npm run build-kb 生成（找的位置：${KB_PATH}）`,
      })
    }
    req.log.info({ source: 'file', path: KB_PATH }, '知识库包来自磁盘（还没在后台发过）')
    // ⚠️ 信封跟其它接口一致（`{ ok, data }`）—— 端上 `kb.ts` 读的就是 `body.data`
    return reply.send({ ok: true, data: env })
  })
}

/** 给测试和日志用 */
export const kbPath = join(KB_PATH)
