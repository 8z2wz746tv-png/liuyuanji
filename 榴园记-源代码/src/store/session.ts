/**
 * 会话：启动时恢复登录、登出。
 *
 * access token 只在内存，刷新页面就没了，必须靠 refresh cookie 换一次新的。
 * 这一步得在启动时做，否则每次刷新都回登录页（而库里的 session 还在）。
 *
 * 不能阻塞首屏：先渲染，恢复会话在后台跑，换到 token 再触发一次数据加载。
 * 例外：配了后端且没登录时不能显示演示数据，所以「清空」是同步做的。
 */
import { HAS_BACKEND } from '@/services/backend/config'
import { refreshSession } from '@/services/backend/auth'
import { me } from '@/services/backend/entities'

import { bootstrapFromBackend } from './backend'

/** 当前登录态。**页面据此决定要不要跳登录页** */
export const sessionState = {
  /** 'unknown' = 还没问过后端（启动那一瞬间） */
  value: 'unknown' as 'unknown' | 'anonymous' | 'authenticated',
  /** 上次恢复会话失败的原因。**如实留着**，别吞掉 */
  lastError: null as string | null,
}

/** 登录成功之后：记下园子并加载数据 */
/**
 * 登录成功之后：记下园子并加载数据。
 *
 * @param farmId 登录响应里的 farmId；null = 园子没开好，走"清空 + 提示"那条路
 * @sideEffect 改 sessionState，并触发 bootstrapFromBackend
 */
export async function onLoggedIn(farmId: string | null): Promise<void> {
  sessionState.value = 'authenticated'
  sessionState.lastError = null
  await bootstrapFromBackend(farmId)
}

/**
 * 启动时恢复会话。**不阻塞首屏**。
 *
 * ⚠️ 返回值只给"我做了什么"用，调用方**不该 await 它来渲染首屏**。
 */
/**
 * 正在跑的那次会话恢复。**必须去重**。
 *
 * `App.vue` 的 onLaunch 和欢迎页的 onMounted 都会调它，冷启动时两个 refresh 并发跑；
 * 而 refresh token 是一次性的（轮换），第二个拿的是刚被消费掉的，必然 401。
 * 现象是"冷启动恢复不了登录态"，两个请求各自看却都没错。
 * 共享同一个 promise，第二个调用者等第一个的结果。
 */
let restoring: Promise<void> | null = null

/**
 * @returns 正在跑（或已跑完）的那次会话恢复；多个调用方共享同一个 promise，
 *   避免一次性 refresh token 被并发消费。调用方不该 await 它来渲染首屏
 */
export function restoreSessionOnLaunch(): Promise<void> {
  if (restoring !== null) return restoring
  restoring = doRestoreSession()
  // ⚠️ 跑完要清掉，不然"登录 → 刷新页面 → 又调一次"会拿到上次的旧结果
  void restoring.finally(() => {
    restoring = null
  })
  return restoring
}

async function doRestoreSession(): Promise<void> {
  if (!HAS_BACKEND) {
    // 演示模式：什么都不做，store 里的本机数据照常显示
    sessionState.value = 'anonymous'
    await bootstrapFromBackend(null)
    return
  }

  // ⚠️ **先清空并显示"要登录"**（同步），别等网络 ——
  //    等的话，那几百毫秒里界面显示的是**演示数据**，
  //    用户会以为"我的数据还在"
  const pre = await bootstrapFromBackend(null)
  void pre

  const r = await refreshSession()
  if (!r.ok) {
    // ⚠️ **失败是正常的**：第一次用这台设备的人本来就没有 refresh cookie。
    //    所以这里**不报错**，只是置成匿名 —— 页面该显示"去登录"
    sessionState.value = 'anonymous'
    sessionState.lastError = r.message
    return
  }

  sessionState.value = 'authenticated'

  // ⚠️ 换到 token 之后**要拿 farmId** —— refresh 的响应里没有它。
  //    我第一版直接 `loadFromBackend('')` 想蒙一个，那是错的：
  //    空 farmId 拼出来的 scope 全是错的，界面会显示一条挂在不存在的园子上的记录。
  const meR = await me()
  if (!meR.ok) {
    // ⚠️ 拿不到就**如实报错**，不拿演示数据顶上
    sessionState.lastError = meR.message
    return
  }
  // ⚠️ farmId 可能是 null（园子没开好）—— 那也要走
  //    `bootstrapFromBackend(null)` 的"清空 + 提示"那条路，
  //    **不是**显示一份假台账
  await bootstrapFromBackend(meR.data.farmId)
}

/**
 * 恢复会话失败时的退路：**让用户重新登录**。
 * ⚠️ 不是"清空本地数据"—— 账本在服务端，登录回来还在。
 */
export function forgetSession(): void {
  sessionState.value = 'anonymous'
}

/**
 * 重新拉一次数据（**不重新登录**）。
 *
 * 「重试」= 刚才那次请求失败了（网络抖动、后端重启），登录态还在；
 * 「重新登录」= refresh 也失效了。混成一个的话，用户点重试会被踢回登录页。
 * 做法：先问 `/me` —— 成功就重新加载，401 才回登录页，连不上只报错。
 */
/**
 * 重新拉一次数据（**不重新登录**）：先问 /me，401 才回登录页，连不上只报错。
 *
 * @returns { ok:true } 成功；{ ok:false, message } 失败原因，页面拿去提示
 * @sideEffect 可能把 sessionState 置成 anonymous，并重新灌 store
 */
export async function refreshAndReload(): Promise<{ ok: true } | { ok: false; message: string }> {
  const meR = await me()
  if (!meR.ok) {
    if (meR.code === 'UNAUTHENTICATED') {
      sessionState.value = 'anonymous'
      return { ok: false, message: '登录已过期，请重新登录' }
    }
    // ⚠️ **网络类错误不踢人** —— 后端重启一下就把用户登出，体验很差
    return { ok: false, message: meR.message }
  }
  sessionState.value = 'authenticated'
  const st = await bootstrapFromBackend(meR.data.farmId)
  if (st.kind === 'error') return { ok: false, message: st.message }

  return { ok: true }
}
