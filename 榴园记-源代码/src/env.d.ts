/**
 * Vite 的环境变量类型声明。
 *
 * ⚠️ 不加这个文件，`import.meta.env` 会报 `Property 'env' does not exist`
 *    （项目没装 `vite/client` 的类型）。
 *
 * ⚠️ **只有 `VITE_` 开头的变量会被打进前端产物** —— 所以别把服务端密钥
 *    写成这个名字，那等于公开。
 */
// 读这些变量的地方：`services/config.ts`（高德两把 key）、`services/backend/config.ts`（VITE_API_BASE）、
// `vision/local.ts`（BASE_URL）。改名前先搜这几处。
interface ImportMetaEnv {
  /**
   * 构建产物的部署根路径（Vite 自带，默认 `/`）。
   * ⚠️ 静态资源路径**必须**基于它拼：后台走 `/admin/`，写死 `/` 会 404。
   */
  readonly BASE_URL: string

  /** 高德地图 key。见 `.env.example` */
  readonly VITE_AMAP_KEY?: string
  /** 高德 JS API 2.0 的安全密钥 */
  readonly VITE_AMAP_SECURITY?: string
  /**
   * 台账后端地址（`http://127.0.0.1:18090`）。
   *
   * ⚠️ **没配就是"没接后端"**，不是"用默认地址" ——
   *    写死默认地址的话，打包成 App 之后指向的是构建那台机器的
   *    `127.0.0.1`，手机上永远连不上，而报错是"网络异常"，很难查。
   */
  readonly VITE_API_BASE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
