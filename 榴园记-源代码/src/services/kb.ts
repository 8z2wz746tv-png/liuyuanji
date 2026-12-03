import type { Advice, MarketSnapshot, Notice, RegionObservation } from '@shiliu/contracts'
import type { ApiResponse } from '@/domain/api'
import { verifyKb, type KbEnvelope, type KbRejectReason } from '@/domain/kbVerify'
import { KB_PUBLIC_KEY } from '@/domain/kbKey'
import { API_PREFIX, HAS_BACKEND } from './backend/config'
import { apiBase } from './backend/endpoint'

/**
 * 知识库热更新：去后端拿签名包 → 端上验签 → 过了才换。
 *
 * ⚠️ **验签不过就继续用包里自带那份**，不是"警告一下照样用"。
 * 拿不到 WebCrypto（老内核）同样是拒收——宁可不更新，也不装没验过的包。
 */

export type KbOutcome =
  | {
      kind: 'updated'
      version: number
      entries: Advice[]
      /** 政策 / 资讯。⚠️ 包里的那一节读不懂时是**空数组**，且 `warnings` 里有一条 */
      notices: Notice[]
      /** 站里录的行情。没发过这一节时是 null */
      market: MarketSnapshot | null
      observations: RegionObservation[]
      /** 哪几段读不懂被跳过了。**空数组是常态** */
      warnings: string[]
    }
  | { kind: 'rejected'; reason: KbRejectReason }
  /** 连不上我们自己的后端。**不是"验证失败"**，两者要分开说 */
  | { kind: 'unreachable' }

/**
 * @param o checkKbUpdate 的结果
 * @param currentVersion 端上自带那份的版本，用于"服务器上的包不比当前新"那句话
 * @returns 一句状态文案；store/index.ts 的 refreshKb 写进 store.kb.status
 */
export function kbOutcomeText(o: KbOutcome, currentVersion: number): string {
  switch (o.kind) {
    case 'updated': {
      // ⚠️ 读不懂的那几段要**说出来**：不说的话，"资讯页还是老样子"会被当成
      //    "后台没发"，而其实是那一段格式不对被跳过了
      const warn = o.warnings.length > 0 ? `；${o.warnings.join('；')}` : ''
      return `已更新到 v${o.version}（建议 ${o.entries.length} 条${o.notices.length > 0 ? `、资讯 ${o.notices.length} 条` : ''}${o.market !== null ? '、行情' : ''}）${warn}`
    }
    case 'unreachable':
      return '连不上服务器，继续用自带的建议'
    case 'rejected':
      switch (o.reason) {
        case 'older_version':
          return `服务器上的包不比当前新，已拒收（当前 v${currentVersion}）`
        case 'bad_signature':
          return '更新包验证不通过，已拒收，继续用自带的建议'
        case 'no_crypto':
          return '这台设备不支持验签，已拒收更新，继续用自带的建议'
        case 'bad_shape':
          return '更新包读不懂，已拒收'
      }
  }
}

/**
 * 拉一版知识库包并验签，过了才返回 updated。
 *
 * @param currentVersion 端上当前的版本号，来自 store.kb.version；包必须严格更大
 * @returns updated（带 entries/notices/market/observations/warnings）/ rejected（带原因）/ unreachable
 */
export async function checkKbUpdate(currentVersion: number): Promise<KbOutcome> {
  // ⚠️ 没接后端时**不要发请求**：`BACKEND_BASE` 是空串的话会打到页面自己
  //    （同源路径 `/api/v1/kb`），拿到的是 index.html，报的是"读不懂"而
  //    不是"没接后端" —— 排查方向直接错。
  if (!HAS_BACKEND) return { kind: 'unreachable' }
  let res: UniApp.RequestSuccessCallbackResult
  try {
    res = await new Promise<UniApp.RequestSuccessCallbackResult>((resolve, reject) => {
      uni.request({
        // ⚠️ 跟其它接口**同一个后端地址**（`services/backend/config.ts`）——
        //    原来打的是 `127.0.0.1:8787`，那是**老的 server/ 原型**，
        //    新后端里根本没有这个路由，所以这条热更新路径一直是断的。
        url: `${apiBase()}${API_PREFIX}/kb`,
        method: 'GET',
        timeout: 10000,
        success: resolve,
        fail: reject,
      })
    })
  } catch {
    return { kind: 'unreachable' }
  }

  if (res.statusCode !== 200) return { kind: 'unreachable' }
  const body = res.data as ApiResponse<KbEnvelope> | undefined
  if (!body || body.ok !== true) return { kind: 'unreachable' }

  const r = await verifyKb(body.data, currentVersion, KB_PUBLIC_KEY)
  if (!r.ok) return { kind: 'rejected', reason: r.reason }
  return {
    kind: 'updated',
    version: r.pkg.version,
    entries: r.pkg.entries,
    notices: r.pkg.notices ?? [],
    market: r.pkg.market ?? null,
    observations: r.pkg.observations ?? [],
    warnings: r.warnings,
  }
}
