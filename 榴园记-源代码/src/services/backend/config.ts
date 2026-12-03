/**
 * 后端地址。**只此一处**。
 *
 * 不写死的原因：打包成 App 后 `127.0.0.1` 指的是手机自己，症状是"网络异常"，很难查。
 * 没配就是空串（= 没接后端），调用方据此走离线路径，不去连一个不存在的地址。
 * ⚠️ 跟 `services/config.ts` 的 `API_BASE`（8787，老的天气/知识库服务）不是同一个后端。
 */
const raw: string = (import.meta.env?.VITE_API_BASE as string | undefined) ?? ''

/** 后端端口。⚠️ 跟 H5 的 4399 不是一个 */
const API_PORT = '18090'

/**
 * **同源部署**的标记值。
 *
 * ⚠️ 前后端放同一个域时（nginx 把 `/api` 反代到后端），前端应当发**相对路径**，
 *    而不是 `http://<host>:18090` —— 后者在有反向代理时是错的：
 *    对外只开了一个口（比如 80），18090 根本没暴露。
 *    同源还顺带消掉 CORS 和跨域 cookie 那一堆坑。
 *
 * ⚠️ 不能简单地把 `VITE_API_BASE` 配成空串来表达这件事 ——
 *    那个值现在是"**没接后端**"的意思（调用方据此走离线/演示路径）。
 *    两件事得分开，所以用一个显式标记。
 */
const SAME_ORIGIN = 'same-origin'

/** 同源部署：请求走相对路径，`BACKEND_BASE` 是空串但**确实有后端** */
const isSameOrigin = raw.trim() === SAME_ORIGIN

/**
 * 推导后端地址。
 *
 * 优先级反直觉，**H5 下"推出来的"压过"配出来的"**：页面是从
 * `http://<电脑IP>:4399` 加载的，后端必然同 host；拿构建期写死的地址覆盖这个事实
 * 只会出错（`.env` 里写 `127.0.0.1` 时，手机上就是连自己）。
 * App / `file://` 推不出来，只能用显式配置。
 *
 * ⚠️ 协议固定 http，不跟页面走 https：后端不做 TLS，跟成 https 会打到一个
 *    不存在的 TLS 端口，症状是"连不上服务器"。
 * ⚠️ `VITE_API_BASE` 只对 **App** 生效（App 里没有 `location`，推不出来）。
 *    H5 一律按页面地址推导 —— 换网段/换机器都不用重新打包。
 */
function deriveBackendBase(): string {
  // 同源部署：返回空串 → 请求拼成 `/api/v1/...`（相对路径，由反代接管）
  if (isSameOrigin) return ''

  const explicit = raw.replace(/\/+$/, '')

  if (typeof location !== 'undefined') {
    const host = location.hostname
    if (host !== '') {
      /**
       * ⚠️ **H5 一律按"页面从哪台机器打开的"推导接口地址**，不用构建期写死的。
       *    理由：现场是"一台电脑跑服务，另一台电脑用浏览器打开"，IP 由路由器/热点
       *    临时分配 —— 今天 `192.168.43.19`、连上热点就变 `192.168.137.243`。
       *    写死的地址在对方机器上必然打不中，症状是"页面能开、数据全空"。
       *    ⚠️ 前后端**不同机**要分开部署的话，用 `same-origin` + 反向代理，
       *    不要靠这里写死 —— 那样换个网段就废。
       */
      return `http://${host}:${API_PORT}`
    }
  }

  return explicit
}

/** 去掉尾部斜杠，拼路径时少一个 `//` 能省一次重定向 */
export const BACKEND_BASE: string = deriveBackendBase()

/**
 * 有没有后端。界面据此决定显示"离线"还是"连不上"。
 * ⚠️ 不能写成 `BACKEND_BASE.length > 0` —— 同源部署下 base 就是空串，
 *    那样会被判成"没接后端"，界面全走演示路径（这正是要避免的）。
 */
export const HAS_BACKEND: boolean = isSameOrigin || BACKEND_BASE.length > 0

/** 地址是推出来的、配出来的、还是同源。⚠️ 现场连不上时先看这一行 */
export const BACKEND_DERIVED: boolean = !isSameOrigin && raw.trim() === '' && BACKEND_BASE !== ''

/** 后端接口前缀。**唯一出处** —— 别处不许再拼 `/api/v1` */
// 消费方：services/backend/client.ts（拼请求地址）、services/kb.ts（拉知识库包）。
// 别处不许再手写 /api/v1
export const API_PREFIX = '/api/v1'
